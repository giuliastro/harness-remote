import { spawn } from "node:child_process"
import { EventEmitter } from "node:events"
import { stat } from "node:fs/promises"
import path from "node:path"
import { withoutGatewayCredentials } from "./child-environment.js"
import { ConsoleOutputDecoder } from "./console-output-decoder.js"
import { closeOwnedChildProcess, ownChildProcess } from "./managed-child-process.js"
import { resolveWindowsCommand, windowsShimInvocation } from "./windows-command.js"

// An adapter launched through `npx` downloads itself on first use, which takes far longer
// than a warm start. Ten seconds failed on a cold PI adapter while npm was still fetching.
const START_TIMEOUT_MS = 90_000
const REQUEST_TIMEOUT_MS = 30_000
// A tool can legitimately wait for external work long after the prompt's ordinary idle window.
// Keep a bounded watchdog so an adapter that never answers can still release the turn.
const ACTIVE_TOOL_TIMEOUT_MS = 2 * 60 * 60_000
/** Kept so a failed handshake can report why the adapter died instead of just its exit code. */
const STDERR_KEPT_CHARS = 600
/**
 * One ACP message rides on one stdout line, and a legitimate line can be several MB: a replayed
 * 5MB image attachment is ~6.7MB of base64 on a single line, so the Copilot client's 4MB cap
 * would kill adapters on ordinary traffic. Past this much on one line the adapter is runaway,
 * not chatty, so #consume kills it instead of buffering a newline-less line for the daemon's
 * whole life. Same mechanism as the Copilot client's bounded buffer, sized for ACP traffic.
 */
export const MAX_MESSAGE_CHARS = 8 * 1024 * 1024
/**
 * How long one Session page may be reused. Background clients poll the Session status every
 * 4-5 seconds, and with the per-turn poll inside that window a 5s cache collapses several
 * `session/list` RPCs per agent into at most one per window. Membership, titles and cwd can
 * lag the adapter by at most this long after an outside change; busy/idle status is not read
 * from the page at all, so outcome edges are still computed live on every request.
 */
const SESSION_LIST_TTL_MS = 5_000
/**
 * A missing credential does not fix itself between two Session polls, yet every failed poll used
 * to launch a new adapter: DeepSeek cycled `npm exec dsh-acp` about every five seconds until the
 * user signed in. After an authentication failure, automatic starts wait this long, doubling up
 * to the cap. An explicit action (opening or creating a Session, sending a prompt) still starts
 * the adapter at once, so a user who has just signed in recovers immediately.
 */
const AUTH_RETRY_INITIAL_MS = 15_000
const AUTH_RETRY_MAX_MS = 120_000

/**
 * Antigravity lists a Windows Session's cwd as a URI path (`/C:/work`). Windows resolves that to
 * `C:\C:\work`, so it never matched the directory the Session was created in: its pending
 * permission was filtered out of the open conversation, and its project looked missing.
 */
export function nativeSessionCwd(cwd, platform = process.platform) {
  if (platform !== "win32" || typeof cwd !== "string" || !/^\/[A-Za-z]:(?:[\\/]|$)/.test(cwd)) return cwd
  const drive = cwd[1].toUpperCase()
  return path.win32.normalize(`${drive}:${cwd.slice(3) || "\\"}`)
}

/** True for an adapter's "sign in first" answer, as opposed to a transient launch failure. */
export function isAcpAuthenticationRequired(error) {
  const message = error instanceof Error ? error.message : String(error ?? "")
  return /\bauthentication required\b|\bauth_required\b|\bno credentials? found\b/i.test(message)
}

/**
 * JSON-RPC only promises a human-readable `message`, and adapters sometimes spend it on a bare
 * "Internal error", putting the actionable detail in `data.details` or `data.message`.
 */
function acpErrorMessage(error) {
  const message = error?.message ?? "ACP adapter request failed"
  const details = [error?.data?.details, error?.data?.message].find(
    (value) => typeof value === "string" && value
  )
  return details && !message.includes(details) ? `${message}: ${details}` : message
}

export class AcpClient extends EventEmitter {
  #command
  #args
  #spawn
  #permissionMode
  #sessionPermissionModes = new Map()
  #preferredAuthMethod
  #authenticate
  #environment
  #cwd
  #child
  #buffer = ""
  #nextID = 1
  #pending = new Map()
  // Requests this client gave up on: the agent may still answer them, and that answer is the only
  // sign of when it really finished one (a timed-out session/prompt is still a turn in the agent).
  #abandoned = new Map()
  #pendingPermissions = new Map()
  #processGeneration = 0
  #starting
  #authBackoff
  #closingPromise
  #agentInfo
  #promptCapabilities = {}
  #sessionCapabilities = {}
  #loadedTurnQuery = false
  #stderr = ""
  #stderrPartial = ""
  #sessionPages = new Map()

  constructor({ command = "omp", args = ["acp"], permissionMode: _permissionMode, preferredAuthMethod, authenticate = true, environment = {}, cwd, spawnProcess = spawn } = {}) {
    super()
    this.#command = command
    this.#args = args
    this.#permissionMode = _permissionMode === "allow" ? "allow" : "prompt"
    this.#preferredAuthMethod = preferredAuthMethod
    this.#authenticate = authenticate !== false
    this.#environment = environment && typeof environment === "object" ? { ...environment } : {}
    this.#cwd = typeof cwd === "string" && cwd ? cwd : undefined
    this.#spawn = spawnProcess
  }

  /** Override the ACP permission policy for one Session without changing other Sessions. */
  setPermissionMode(sessionID, mode) {
    if (typeof sessionID !== "string" || !sessionID) throw new Error("A session id is required")
    if (mode !== "allow" && mode !== "prompt") throw new Error("Permission mode must be allow or prompt")
    this.#sessionPermissionModes.set(sessionID, mode)
  }

  get agentInfo() {
    return this.#agentInfo
  }

  /**
   * What the agent says it accepts in a prompt. The bridge refuses an attachment the
   * agent never advertised rather than sending a block it would reject mid-turn.
   */
  get promptCapabilities() {
    return this.#promptCapabilities
  }

  /**
   * Which session operations the agent advertised in `initialize`.
   *
   * ACP lets an agent offer `session/resume` next to `session/load`, and the two are not
   * interchangeable: an agent that advertises `resume` opens a stored Session without replaying it.
   * The bridge only ever sends a method the running adapter said it has, so an older build of the
   * same harness keeps working on the method it does advertise.
   */
  get sessionCapabilities() {
    return this.#sessionCapabilities
  }

  /** PID identifies extension runtime state published by this exact ACP process. */
  get processID() {
    return Number.isInteger(this.#child?.pid) ? this.#child.pid : undefined
  }

  diagnostics() {
    const now = Date.now()
    const pendingRequests = [...this.#pending.values()].map((pending) => ({
      method: pending.method,
      ...(pending.sessionID ? { sessionID: pending.sessionID } : {}),
      ...(pending.configID ? { configID: pending.configID } : {}),
      ageMs: Math.max(0, now - pending.startedAt),
      idleMs: Math.max(0, now - pending.lastActivityAt),
      timeoutMs: pending.timeoutMs,
      watchdogMs: pending.watchdogMs,
      activeToolCalls: pending.toolCalls.size
    }))
    const listenerCounts = Object.fromEntries(
      this.eventNames().map((eventName) => [String(eventName), this.listenerCount(eventName)])
    )
    return {
      state: this.#starting ? "starting" : this.processID ? "running" : "stopped",
      ...(this.#authBackoff && this.#authBackoff.until > now
        ? { authenticationRequired: { retryAfterMs: this.#authBackoff.until - now } }
        : {}),
      processID: this.processID,
      startInFlight: Boolean(this.#starting),
      pendingRequestCount: pendingRequests.length,
      oldestPendingMs: pendingRequests.length ? Math.max(...pendingRequests.map((request) => request.ageMs)) : 0,
      pendingRequests,
      listenerCount: Object.values(listenerCounts).reduce((total, count) => total + count, 0),
      listenerCounts
    }
  }

  /**
   * `automatic` marks a start no user asked for, such as a Session list poll. Those wait out the
   * authentication backoff instead of launching an adapter that will only fail the same way.
   */
  async start(timeoutMs = START_TIMEOUT_MS, { automatic = false } = {}) {
    if (this.#closingPromise) await this.#closingPromise
    if (this.#starting) return this.#starting
    if (this.#child) return
    if (automatic && this.#authBackoff && this.#authBackoff.until > Date.now()) throw this.#authBackoffError()
    const starting = this.#start(timeoutMs).then(() => {
      this.#authBackoff = undefined
    }, (error) => {
      this.#noteAuthenticationFailure(error)
      throw error
    })
    this.#starting = starting
    try {
      await starting
    } finally {
      if (this.#starting === starting) this.#starting = undefined
    }
  }

  #noteAuthenticationFailure(error) {
    if (!isAcpAuthenticationRequired(error)) return
    const delayMs = this.#authBackoff
      ? Math.min(this.#authBackoff.delayMs * 2, AUTH_RETRY_MAX_MS)
      : AUTH_RETRY_INITIAL_MS
    this.#authBackoff = { message: error.message, delayMs, until: Date.now() + delayMs }
  }

  #authBackoffError() {
    const retryAfterMs = Math.max(0, this.#authBackoff.until - Date.now())
    const error = new Error(`${this.#authBackoff.message.replace(/[.\s]+$/, "")}. Sign in to this harness, `
      + `then open or create a Session to retry now; automatic discovery retries in ${Math.ceil(retryAfterMs / 1000)}s.`)
    error.authenticationRequired = true
    error.retryAfterMs = retryAfterMs
    return error
  }

  async #start(timeoutMs) {
    if (this.#cwd && this.#spawn === spawn) {
      let directory
      try {
        directory = await stat(this.#cwd)
      } catch (error) {
        const detail = error?.code === "ENOENT" || error?.code === "ENOTDIR"
          ? "does not exist"
          : "cannot be accessed"
        throw new Error(`Session project directory ${detail}: ${this.#cwd}. Restore the project directory before reopening this Session.`, { cause: error })
      }
      if (!directory.isDirectory()) {
        throw new Error(`Session project path is not a directory: ${this.#cwd}`)
      }
    }
    const deadline = Date.now() + Math.max(1, timeoutMs)
    const remaining = (phase) => {
      const value = deadline - Date.now()
      if (value <= 0) throw new Error(`ACP adapter startup timed out during ${phase}`)
      return value
    }
    const environment = withoutGatewayCredentials({ ...process.env, ...this.#environment })
    const onWindows = process.platform === "win32" && this.#spawn === spawn
    const command = onWindows ? resolveWindowsCommand(this.#command, environment) : this.#command
    const throughShell = onWindows && /\.(cmd|bat)$/i.test(command)
    const launch = throughShell
      ? windowsShimInvocation(command, this.#args, environment)
      : { command, args: this.#args }
    const child = this.#spawn(launch.command, launch.args, {
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: environment,
      ...(this.#cwd ? { cwd: this.#cwd } : {})
    })
    ownChildProcess(child, { processTree: throughShell })
    this.#child = child
    this.#processGeneration += 1
    // Each attempt reports its own stderr. Carrying the buffer across restarts made every exit
    // message repeat the previous ones, so a single "pi-acp: not found" arrived three times over.
    this.#stderr = ""
    this.#stderrPartial = ""
    // A partial line belongs to the previous process's stream; carrying it over would prefix
    // (and corrupt) this process's first message. #handleExit clears it on exit, but close()
    // is another way a process ends, so each start resets it here as the single choke point.
    this.#buffer = ""
    child.stdout.setEncoding("utf8")
    const receiveStderr = (chunk) => {
      if (!chunk) return
      this.#stderr = `${this.#stderr}${chunk}`.slice(-STDERR_KEPT_CHARS)
      // Emit whole lines. A chunk boundary falls wherever the pipe happens to flush, so a listener
      // that prefixes what it receives would otherwise print `[pi] sh: 1: [pi] pi-acp: not found`.
      const pending = `${this.#stderrPartial}${chunk}`.split(/\r?\n/)
      this.#stderrPartial = pending.pop() ?? ""
      for (const line of pending) this.emit("stderr", line)
    }
    // cmd.exe reports a missing command in the console OEM code page, not UTF-8, so its
    // "non è riconosciuto" would reach the user as "non � riconosciuto".
    const stderrDecoder = throughShell ? new ConsoleOutputDecoder() : undefined
    if (stderrDecoder) {
      child.stderr.on("data", (chunk) => receiveStderr(stderrDecoder.write(chunk)))
    } else {
      child.stderr.setEncoding("utf8")
      child.stderr.on("data", receiveStderr)
    }
    child.stdout.on("data", (chunk) => this.#consume(chunk, child))
    // Writing to an adapter that has already exited (a CLI that is not installed exits at once)
    // fails with EPIPE on its stdin. The write callback rejects that request and the exit handler
    // reports the adapter; without a listener the stream error would crash the whole daemon.
    child.stdin?.on?.("error", () => {})
    child.on("error", (error) => this.#handleExit(error, child))
    child.on("exit", (code, signal) => {
      if (this.#child !== child) return
      if (stderrDecoder) receiveStderr(stderrDecoder.end())
      if (this.#stderrPartial) {
        this.emit("stderr", this.#stderrPartial)
        this.#stderrPartial = ""
      }
      const reason = this.#stderrSummary()
      this.#handleExit(new Error(
        `ACP adapter exited (${code ?? "unknown"}${signal ? `, ${signal}` : ""})${reason ? `: ${reason}` : ""}`
      ), child)
    })

    try {
      const initialized = await this.request("initialize", {
        protocolVersion: 1,
        // Without this, adapters write their own warnings and hook reports into the agent's reply.
        clientCapabilities: { session: { notices: {} } },
        clientInfo: { name: "harness-remote-bridge", version: "0.1.7" }
      }, remaining("initialize"))
      this.#agentInfo = initialized.agentInfo
      this.#promptCapabilities = initialized.agentCapabilities?.promptCapabilities ?? {}
      this.#sessionCapabilities = initialized.agentCapabilities?.sessionCapabilities ?? {}
      this.#loadedTurnQuery = initialized.agentInfo?.name === "@automatalabs/pi-acp"
        && initialized._meta?.loadedTurn?.supported === true
      // The bridge always runs beside a harness the user already configured, so prefer a method
      // that uses those credentials. PI's adapter offers `anthropic-api-key` first and
      // `pi-stored-credentials` last: picking the first would claim an API key from an
      // environment variable that is usually unset, and fail later at inference rather than here.
      // Codex's adapter lists `api-key` first too, but its ChatGPT login method is what reads a
      // `codex login` from disk, so a profile may name the method its harness expects.
      if (this.#authenticate) {
        const authMethods = Array.isArray(initialized.authMethods) ? initialized.authMethods : []
        let authMethod = this.#preferredAuthMethod
          ? authMethods.find((method) => method?.id === this.#preferredAuthMethod)
          : undefined
        authMethod ??= authMethods.find((method) => method?.id === "agent")
          ?? authMethods.find((method) => method?.id && method.type !== "env_var")
          ?? authMethods.find((method) => method?.id)
        if (authMethod) await this.request("authenticate", { methodId: authMethod.id }, remaining("authenticate"))
      }
    } catch (error) {
      // A concurrent close may already have released this child and allowed a later start. Never
      // let an earlier handshake's rejection close that newer process.
      if (this.#child === child) await this.close()
      throw error
    }
  }

  request(method, params, timeoutMs = REQUEST_TIMEOUT_MS) {
    if (!this.#child || this.#child.killed || !this.#child.stdin.writable) {
      return Promise.reject(new Error("ACP adapter is not running"))
    }
    const id = this.#nextID++
    const message = JSON.stringify({ jsonrpc: "2.0", id, method, params })
    const promise = new Promise((resolve, reject) => {
      const startedAt = Date.now()
      const pending = {
        resolve,
        reject,
        timer: undefined,
        method,
        // Every session-scoped RPC reports which Session it is waiting on, not just prompts. A stuck
        // `session/load` or `session/set_config_option` was previously indistinguishable from any
        // other pending request, which is what made a wedged model change impossible to attribute.
        sessionID: typeof params?.sessionId === "string" ? params.sessionId : undefined,
        configID: typeof params?.configId === "string" ? params.configId : undefined,
        startedAt,
        lastActivityAt: startedAt,
        timeoutMs,
        watchdogMs: timeoutMs,
        toolCalls: new Set(),
        permissionRequests: new Set(),
        resetTimeout: undefined
      }
      const expire = () => {
        this.#pending.delete(id)
        const error = new Error(`ACP adapter request timed out: ${method}`)
        // Resolves when the agent answers after all, or its process goes away.
        error.lateResponse = new Promise((resolveLate) => {
          this.#abandoned.set(id, resolveLate)
          if (this.#abandoned.size > 64) {
            const [oldest, resolveOldest] = this.#abandoned.entries().next().value
            this.#abandoned.delete(oldest)
            resolveOldest()
          }
        })
        reject(error)
      }
      const onInactivity = async () => {
        // PI does not emit ACP progress while compacting or retrying inference. Ask the adapter
        // whether it still owns the turn before sending a cancellation for a quiet prompt.
        if (method === "session/prompt" && this.#loadedTurnQuery && pending.sessionID
          && Date.now() - pending.startedAt < 30 * 60_000) {
          const timer = pending.timer
          const status = await this.request("_session/loaded_turn/query", { sessionId: pending.sessionID }, 5_000)
            .catch(() => undefined)
          if (this.#pending.get(id) !== pending || pending.timer !== timer) return
          if (status?.status === "running") {
            pending.timer = setTimeout(onInactivity, pending.watchdogMs)
            return
          }
        }
        expire()
      }
      pending.resetTimeout = () => {
        pending.lastActivityAt = Date.now()
        clearTimeout(pending.timer)
        pending.timer = undefined
        if (pending.permissionRequests.size) return
        pending.watchdogMs = pending.toolCalls.size ? Math.max(timeoutMs, ACTIVE_TOOL_TIMEOUT_MS) : timeoutMs
        pending.timer = setTimeout(onInactivity, pending.watchdogMs)
      }
      pending.resetTimeout()
      this.#pending.set(id, pending)
      this.#child.stdin.write(`${message}\n`, (error) => {
        if (error) {
          clearTimeout(pending.timer)
          this.#pending.delete(id)
          reject(error)
        }
      })
    })
    // A completed non-list RPC can change what `session/list` reports (a new or first-prompted
    // Session appears, a rename lands, a Session closes), so no cached page may outlive it.
    // Clearing on settle also catches a prompt that took minutes: listings during it expire on
    // TTL, and the first listing after it is fresh. The handshake is exempt: exit/close already
    // cleared the cache for a restart, and a listing that triggered this start inserted its
    // entry before the handshake settled, so clearing here would only discard that fresh page.
    if (method !== "session/list" && method !== "initialize" && method !== "authenticate") {
      const clear = () => { this.#sessionPages.clear() }
      void promise.then(clear, clear)
    }
    return promise
  }

  notify(method, params) {
    if (!this.#child || this.#child.killed || !this.#child.stdin.writable) {
      throw new Error("ACP adapter is not running")
    }
    this.#child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`)
  }

  async listSessionPage(cursor) {
    const key = cursor || ""
    const cached = this.#sessionPages.get(key)
    if (cached && cached.expiresAt > Date.now()) return cached.promise
    const promise = (async () => {
      await this.start(undefined, { automatic: true })
      const result = await this.request("session/list", cursor ? { cursor } : {})
      return {
        sessions: (result.sessions ?? []).map((session) => {
          const cwd = nativeSessionCwd(session?.cwd)
          return cwd === session?.cwd ? session : { ...session, cwd }
        }),
        ...(typeof result.nextCursor === "string" && result.nextCursor ? { nextCursor: result.nextCursor } : {})
      }
    })()
    const item = { promise, expiresAt: Date.now() + SESSION_LIST_TTL_MS }
    this.#sessionPages.set(key, item)
    if (this.#sessionPages.size > 32) this.#sessionPages.delete(this.#sessionPages.keys().next().value)
    // A failed listing is never cached: the next poll retries the adapter instead of
    // repeating the failure for the rest of the window.
    void promise.catch(() => { if (this.#sessionPages.get(key) === item) this.#sessionPages.delete(key) })
    return promise
  }

  async listSessions() {
    return (await this.listSessionPage()).sessions
  }

  /** Drop every cached page. For mutations that never reach this adapter (a journal rename). */
  invalidateSessionList() {
    this.#sessionPages.clear()
  }

  close() {
    const child = this.#child
    this.#child = undefined
    this.#sessionPages.clear()
    this.#pendingPermissions.clear()
    this.#rejectPending(new Error("ACP adapter closed"))
    this.#starting = undefined
    if (!child) return this.#closingPromise || Promise.resolve()
    const closing = closeOwnedChildProcess(child)
    this.#closingPromise = closing
    void closing.finally(() => {
      if (this.#closingPromise === closing) this.#closingPromise = undefined
    }).catch(() => {})
    return closing
  }

  #consume(chunk, child) {
    if (this.#child !== child) return
    this.#buffer += chunk
    let boundary = this.#buffer.indexOf("\n")
    while (boundary !== -1) {
      if (boundary > MAX_MESSAGE_CHARS) {
        this.#handleOversizedMessage(child)
        return
      }
      const line = this.#buffer.slice(0, boundary).trim()
      this.#buffer = this.#buffer.slice(boundary + 1)
      if (line) {
        // A listener throwing here would escape the stdout handler and crash the whole bridge.
        try {
          this.#consumeMessage(line)
        } catch (error) {
          this.emit("protocol-error", new Error(`ACP adapter message handling failed: ${error?.message ?? error}`, { cause: error }))
        }
      }
      boundary = this.#buffer.indexOf("\n")
    }
    // Whatever is left has no newline yet. Complete lines drained above never count against
    // the cap, however many arrive in one chunk; only this unterminated remainder can grow
    // without bound across chunks.
    if (this.#buffer.length > MAX_MESSAGE_CHARS) this.#handleOversizedMessage(child)
  }

  #consumeMessage(line) {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      this.emit("protocol-error", new Error("ACP adapter emitted invalid JSON"))
      return
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      this.emit("protocol-error", new Error("ACP adapter emitted a non-object JSON-RPC message"))
      return
    }

    // A long ACP prompt is alive as long as that same Session keeps producing protocol traffic.
    // Treat its timeout as an inactivity watchdog, not a wall-clock cap on legitimate long turns.
    if (typeof message.params?.sessionId === "string") this.#touchSessionActivity(message.params.sessionId, message.params.update)

    // A JSON-RPC message carrying both an id and a method is an agent-initiated
    // request. Permission requests stay pending until the user chooses explicitly.
    if (message.id !== undefined && message.method) {
      if (message.method === "session/request_permission") {
        if (this.#holdPermissionRequest(message.id, message.params)) {
          const options = Array.isArray(message.params?.options) ? message.params.options : []
          // Auto approve is a bridge policy that can switch back to Ask. An adapter may cache
          // "always" internally and stop asking the bridge even after that switch.
          const canAllowOnce = options.some((option) => option?.kind === "allow_once"
            && ["string", "number"].includes(typeof option.optionId))
          if ((this.#sessionPermissionModes.get(message.params?.sessionId) ?? this.#permissionMode) === "allow" && canAllowOnce) {
            this.replyPermission(message.id, "once")
          } else {
            this.emit("permission-request", { id: message.id, params: message.params })
          }
        }
      } else {
        this.#respondUnsupported(message.id, message.method)
      }
      this.emit("agent-request", message)
      return
    }
    if (message.id !== undefined) {
      const pending = this.#pending.get(message.id)
      if (!pending) {
        const late = this.#abandoned.get(message.id)
        this.#abandoned.delete(message.id)
        late?.()
        return
      }
      clearTimeout(pending.timer)
      this.#pending.delete(message.id)
      if (message.error) pending.reject(new Error(acpErrorMessage(message.error)))
      else pending.resolve(message.result)
      return
    }
    if (message.method) this.emit("notification", message)
  }

  #touchSessionActivity(sessionID, update) {
    for (const pending of this.#pending.values()) {
      if (pending.method !== "session/prompt" || pending.sessionID !== sessionID) continue
      if ((update?.sessionUpdate === "tool_call" || update?.sessionUpdate === "tool_call_update")
        && typeof update.toolCallId === "string") {
        if (["completed", "error", "failed", "cancelled"].includes(update.status)) pending.toolCalls.delete(update.toolCallId)
        else pending.toolCalls.add(update.toolCallId)
      }
      pending.resetTimeout?.()
    }
  }

  #holdPermissionRequest(id, params) {
    if (!this.#child || !this.#child.stdin?.writable) return false
    if ((typeof id !== "string" && typeof id !== "number") || this.#pendingPermissions.has(id)) {
      this.emit("protocol-error", new Error("ACP adapter emitted an invalid or duplicate permission request id"))
      return false
    }
    this.#pendingPermissions.set(id, {
      child: this.#child,
      generation: this.#processGeneration,
      sessionID: params?.sessionId,
      options: Array.isArray(params?.options) ? params.options : []
    })
    this.#setPermissionWaiting(params?.sessionId, id, true)
    return true
  }

  #setPermissionWaiting(sessionID, id, waiting) {
    if (typeof sessionID !== "string") return
    for (const pending of this.#pending.values()) {
      if (pending.method !== "session/prompt" || pending.sessionID !== sessionID) continue
      if (waiting) pending.permissionRequests.add(id)
      else pending.permissionRequests.delete(id)
      pending.resetTimeout?.()
    }
  }

  /** Cancel every pending permission request owned by a stopped Session. */
  cancelPermissions(sessionID) {
    if (typeof sessionID !== "string") return
    for (const [id, pending] of this.#pendingPermissions) {
      if (pending.sessionID !== sessionID) continue
      // Remove before writing so a late UI reply cannot race the cancellation.
      this.#pendingPermissions.delete(id)
      this.#setPermissionWaiting(sessionID, id, false)
      if (pending.child === this.#child && pending.generation === this.#processGeneration && pending.child.stdin?.writable) {
        pending.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } })}\n`)
      }
    }
  }

  /** Resolve a pending permission request with an explicit user choice. */
  replyPermission(id, reply) {
    const pending = this.#pendingPermissions.get(id)
    if (!pending) throw new Error("ACP permission request is no longer pending")
    if (pending.child !== this.#child || pending.generation !== this.#processGeneration || !pending.child.stdin?.writable) {
      this.#pendingPermissions.delete(id)
      throw new Error("ACP permission request belongs to an inactive adapter process")
    }
    const kinds = { once: ["allow_once"], always: ["allow_always"], reject: ["reject_once", "reject_always"] }
    const allowedKinds = kinds[reply]
    if (!allowedKinds) throw new Error("Permission reply must be once, always, or reject")
    const option = pending.options.find((candidate) => allowedKinds.includes(candidate?.kind)
      && (typeof candidate.optionId === "string" || typeof candidate.optionId === "number"))
    if (!option && reply !== "reject") throw new Error(`ACP permission request does not offer ${reply}`)

    // Remove before writing so duplicate replies cannot ever reach the adapter.
    this.#pendingPermissions.delete(id)
    this.#setPermissionWaiting(pending.sessionID, id, false)
    const outcome = option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" }
    pending.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, result: { outcome } })}\n`)
    return true
  }

  #respondUnsupported(id, method) {
    if (!this.#child?.stdin.writable) return
    const error = { code: -32_601, message: `Harness Remote bridge does not implement ${method}` }
    this.#child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, error })}\n`)
  }

  /**
   * The adapter explains a missing prerequisite on stderr; without this the caller only sees an
   * exit code. Several lines are kept because a Windows shell error wraps the useful part:
   * "'bun' is not recognized..." arrives split from the sentence that follows it.
   */
  #stderrSummary() {
    const lines = this.#stderr.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    const missingModule = lines.findLast((line) => /^Error(?: \[ERR_MODULE_NOT_FOUND\])?: Cannot find (?:module|package) /i.test(line))
    return missingModule ?? lines.slice(-3).join(" ")
  }

  #handleOversizedMessage(child) {
    const error = new Error(`ACP adapter message exceeded the size limit (${MAX_MESSAGE_CHARS} characters)`)
    // A throwing listener must not spare the runaway adapter: killing it is the point of this
    // path, and #handleExit has already cleared the transport state before it emits "exit".
    try { this.emit("protocol-error", error) } catch { /* faulty listener */ }
    // #handleExit rejects pending requests with this error and emits "exit"; clearing #child
    // first makes the kill's own exit event a no-op in the start handler, as in Copilot's client.
    try { this.#handleExit(error, child) } catch { /* faulty exit listener; kill below must still run */ }
    void closeOwnedChildProcess(child)
  }

  #handleExit(error, child) {
    if (!child || this.#child !== child) return
    this.#child = undefined
    // A partial line belongs to the dead stream. Keeping it would prefix the next process's
    // first message with it (here, megabytes of the line that just killed this adapter).
    this.#buffer = ""
    // A restarted adapter may not describe the same Sessions as the process that just died.
    this.#sessionPages.clear()
    this.#pendingPermissions.clear()
    this.#rejectPending(error)
    this.emit("exit", error)
  }

  #rejectPending(error) {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.#pending.clear()
    // The process that held them is gone, and their work with it.
    for (const resolveLate of this.#abandoned.values()) resolveLate()
    this.#abandoned.clear()
  }
}
