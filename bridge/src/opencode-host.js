import { spawn, spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { EventEmitter } from "node:events"
import { isAbsolute } from "node:path"
import { withoutGatewayCredentials } from "./child-environment.js"
import { assertLegacyOpenCode } from "./opencode-discovery.js"
import { stopWindowsProcessTree } from "./managed-child-process.js"
import { windowsShimInvocation } from "./windows-command.js"

const DEFAULT_START_TIMEOUT_MS = 15_000

// npm installs the OpenCode launcher as `opencode.cmd` on Windows. `spawn("opencode")` does not
// resolve that command shim, even though it is correctly present on PATH, which made the daemon
// advertise a managed OpenCode host and then immediately report ENOENT. Go through cmd.exe for
// command shims (and bare commands resolved through PATHEXT); native executables remain direct.
function openCodeSpawnInvocation(command, args, platform, environment) {
  if (platform !== "win32" || /\.(?:exe|com)$/i.test(command)) return { command, args }
  return windowsShimInvocation(command, args, environment)
}

function posixProcessTree(processID, listProcesses = spawnSync) {
  const result = listProcesses("ps", ["-eo", "pid=,ppid="], {
    encoding: "utf8",
    windowsHide: true
  })
  if (result?.error || result?.status !== 0 || typeof result?.stdout !== "string") return [processID]

  const children = new Map()
  for (const line of result.stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line)
    if (!match) continue
    const pid = Number(match[1])
    const ppid = Number(match[2])
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue
    const current = children.get(ppid) ?? []
    current.push(pid)
    children.set(ppid, current)
  }

  // Return descendants before parents. OpenCode's npm/native serve chain has historically left the
  // innermost server alive when only its launcher receives SIGTERM; snapshotting the tree while the
  // launcher is still alive preserves those exact descendant PIDs before they can be re-parented.
  const ordered = []
  const visited = new Set()
  const visit = (pid) => {
    if (visited.has(pid)) return
    visited.add(pid)
    for (const child of children.get(pid) ?? []) visit(child)
    ordered.push(pid)
  }
  visit(processID)
  return ordered
}

export function stopPosixProcessTree(
  processID,
  _requestedSignal = "SIGTERM",
  { listProcesses = spawnSync, killProcess = (pid, signal) => process.kill(pid, signal) } = {}
) {
  // OpenCode `serve` has had multiple upstream lifecycle regressions where SIGTERM is consumed while
  // an internal server/child remains alive. Harness Remote owns only this exact process tree, so use
  // SIGKILL on the snapshotted PIDs rather than guessing by port or signalling unrelated processes.
  // This mirrors Windows' existing `taskkill /T /F` semantics and makes daemon restart deterministic.
  let signalled = false
  for (const pid of posixProcessTree(processID, listProcesses)) {
    try {
      killProcess(pid, "SIGKILL")
      signalled = true
    } catch (error) {
      if (error?.code !== "ESRCH") throw error
    }
  }
  return signalled
}

const READINESS_RETRY_MS = 100
const READINESS_ATTEMPT_MS = 1_000

class OpenCodeCredentialError extends Error {}

const MAX_SESSION_STATES = 500

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function httpHost(host) {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host
}

export async function waitForOpenCodeHealth({ host, port, username, password, timeoutMs = DEFAULT_START_TIMEOUT_MS, fetchImpl = fetch }) {
  const deadline = Date.now() + timeoutMs
  const authorization = Buffer.from(`${username}:${password}`).toString("base64")
  const url = `http://${httpHost(host)}:${port}/global/health`
  let lastError

  while (Date.now() < deadline) {
    const remaining = Math.max(1, deadline - Date.now())
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), Math.min(READINESS_ATTEMPT_MS, remaining))
    try {
      const response = await fetchImpl(url, {
        headers: { Authorization: `Basic ${authorization}` },
        signal: controller.signal
      })
      if (response.status === 200) return
      if (response.status === 401) {
        throw new OpenCodeCredentialError(`OpenCode health check rejected the generated credentials on ${host}:${port}`)
      }
      lastError = new Error(`OpenCode health check returned HTTP ${response.status}`)
    } catch (error) {
      if (error instanceof OpenCodeCredentialError) throw error
      lastError = error
    } finally {
      clearTimeout(timer)
    }

    if (Date.now() < deadline) await sleep(Math.min(READINESS_RETRY_MS, Math.max(1, deadline - Date.now())))
  }

  const detail = lastError instanceof Error ? `: ${lastError.message}` : ""
  throw new Error(`OpenCode did not become healthy on ${host}:${port} within ${timeoutMs}ms${detail}`)
}

function startTimeout(host, port, timeoutMs) {
  let timer
  const promise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(
      `OpenCode did not become ready on ${host}:${port} within ${timeoutMs}ms`
    )), timeoutMs)
  })
  return { promise, cancel: () => clearTimeout(timer) }
}

function forwardStderrLines(child, emitLine) {
  if (!child?.stderr?.on) return
  child.stderr.setEncoding?.("utf8")
  let buffer = ""
  child.stderr.on("data", (chunk) => {
    buffer += String(chunk)
    let newline = buffer.indexOf("\n")
    while (newline !== -1) {
      const line = buffer.slice(0, newline).replace(/\r$/, "")
      buffer = buffer.slice(newline + 1)
      if (line) emitLine(line)
      newline = buffer.indexOf("\n")
    }
  })
  child.stderr.on("end", () => {
    const line = buffer.replace(/\r$/, "")
    buffer = ""
    if (line) emitLine(line)
  })
}

/**
 * Credentials for an OpenCode server that only the daemon talks to. OpenCode hands its server
 * password to every tool command it runs (OPENCODE_SERVER_PASSWORD), so it must never be the
 * gateway's own password: an agent turn could otherwise authenticate against the gateway as a
 * paired client. Every daemon request to OpenCode reads them back from the host object.
 */
export function internalServerCredentials() {
  return { username: "harness-remote", password: randomBytes(32).toString("base64url") }
}

export class ManagedOpenCodeHost extends EventEmitter {
  constructor({
    command = "opencode",
    host = "127.0.0.1",
    port = 4096,
    username,
    password,
    environment = process.env,
    spawnProcess = spawn,
    platform = process.platform,
    stopProcessTree = stopWindowsProcessTree,
    stopPosixTree = stopPosixProcessTree,
    isolatePosixProcessTree = platform !== "win32" && spawnProcess === spawn,
    readinessHost,
    startTimeoutMs = DEFAULT_START_TIMEOUT_MS,
    waitUntilReady = waitForOpenCodeHealth,
    fetchImpl = fetch
  } = {}) {
    super()
    this.fetchImpl = fetchImpl
    this.requestDirectories = new Set()
    // Session ID -> { directory, type }, as the event stream last reported it.
    this.sessionStates = new Map()
    this.eventWatch = undefined
    this.eventsConnected = undefined
    this.eventsLive = false
    this.eventsComplete = false
    this.command = command
    this.host = host
    this.port = port
    this.username = username
    this.password = password
    this.environment = environment
    this.spawnProcess = spawnProcess
    this.platform = platform
    this.stopProcessTree = stopProcessTree
    this.stopPosixTree = stopPosixTree
    this.isolatePosixProcessTree = isolatePosixProcessTree
    this.readinessHost = readinessHost ?? (host === "0.0.0.0" ? "127.0.0.1" : host)
    this.startTimeoutMs = startTimeoutMs
    this.waitUntilReady = waitUntilReady
    this.child = undefined
    this.windowsShellChild = false
    this.posixManagedTree = false
    this.starting = undefined
    this.closed = false
  }

  get processID() {
    if (!this.child || this.child.exitCode != null || this.child.signalCode != null) return undefined
    return Number.isInteger(this.child.pid) ? this.child.pid : undefined
  }

  diagnostics() {
    const listenerCounts = Object.fromEntries(
      this.eventNames().map((eventName) => [String(eventName), this.listenerCount(eventName)])
    )
    return {
      state: this.closed ? "closed" : this.starting ? "starting" : this.processID ? "running" : "stopped",
      processID: this.processID,
      startInFlight: Boolean(this.starting),
      listenerCount: Object.values(listenerCounts).reduce((total, count) => total + count, 0),
      listenerCounts
    }
  }

  async start() {
    // `stop()` is the daemon-shutdown boundary. Browser/event traffic can still arrive while the
    // outer HTTP server drains, but it must never resurrect OpenCode after MachineDaemon.close()
    // already killed the managed process. A natural crash remains restartable because it never sets
    // this terminal lifecycle latch.
    if (this.closed) throw new Error("Managed OpenCode host is closed")
    if (this.child && this.child.exitCode == null && this.child.signalCode == null) return
    if (this.starting) return this.starting
    this.starting = this.#start()
    try {
      await this.starting
    } finally {
      this.starting = undefined
    }
  }

  async #start() {
    // The shared `opencode` command can now be v2. Never expose it through v1's HTTP contract.
    if (this.spawnProcess === spawn) assertLegacyOpenCode(this.command, { platform: this.platform, environment: this.environment })
    const invocation = openCodeSpawnInvocation(
      this.command,
      ["serve", "--hostname", this.host, "--port", String(this.port)],
      this.platform,
      this.environment
    )
    const child = this.spawnProcess(invocation.command, invocation.args, {
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      // Keep OpenCode stdout quiet so the daemon owns the startup summary. Pipe stderr instead of
      // inheriting it so every upstream warning can be identified as OpenCode by the parent CLI.
      // POSIX production isolates only this managed tree; shutdown snapshots and kills those exact
      // descendants, including internal OpenCode server children that may otherwise survive SIGTERM.
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
      detached: this.isolatePosixProcessTree,
      env: {
        ...withoutGatewayCredentials(this.environment),
        OPENCODE_SERVER_USERNAME: this.username,
        OPENCODE_SERVER_PASSWORD: this.password
      }
    })
    this.child = child
    forwardStderrLines(child, (line) => this.emit("stderr", line))
    this.windowsShellChild = this.platform === "win32" && this.spawnProcess === spawn && invocation.command !== this.command
    this.posixManagedTree = this.isolatePosixProcessTree && Number.isInteger(child.pid)

    const exited = new Promise((_, reject) => {
      child.once("error", (error) => reject(error))
      child.once("exit", (code, signal) => reject(new Error(
        `OpenCode exited before becoming ready (${code ?? "unknown"}${signal ? `, ${signal}` : ""})`
      )))
    })
    const timeout = startTimeout(this.readinessHost, this.port, this.startTimeoutMs)

    try {
      await Promise.race([
        this.waitUntilReady({
          host: this.readinessHost,
          port: this.port,
          username: this.username,
          password: this.password,
          timeoutMs: this.startTimeoutMs
        }),
        exited,
        timeout.promise
      ])
      timeout.cancel()
      this.emit("available", { pid: this.processID, host: this.host, port: this.port })
    } catch (error) {
      timeout.cancel()
      // A failed lazy startup is recoverable. Terminate this attempt without closing the host so a
      // later authenticated request can retry; only the public stop() method is a terminal shutdown.
      this.#terminate("SIGTERM")
      throw error
    }

    child.removeAllListeners("exit")
    child.removeAllListeners("error")
    child.once("error", (error) => this.#handleExit(error))
    child.once("exit", (code, signal) => this.#handleExit(new Error(
      `OpenCode exited (${code ?? "unknown"}${signal ? `, ${signal}` : ""})`
    )))
    this.#watchRequestDirectories()
  }

  #request(path, signal) {
    return this.fetchImpl(`http://${httpHost(this.readinessHost)}:${this.port}${path}`, {
      headers: { Authorization: `Basic ${Buffer.from(`${this.username}:${this.password}`).toString("base64")}` },
      signal
    })
  }

  // OpenCode answers for one directory at a time (pending permissions, questions and Session status),
  // and asking about a directory it has not loaded boots a whole instance. Its global event stream
  // covers every loaded one: it names them and reports what their Sessions are doing.
  #watchRequestDirectories() {
    this.#stopWatching()
    const watch = this.eventWatch = new AbortController()
    let connected
    this.eventsConnected = new Promise((resolve) => { connected = resolve })
    let missed = false
    void (async () => {
      while (!watch.signal.aborted) {
        try {
          const response = await this.#request("/global/event", watch.signal)
          if (!response.ok) throw new Error(`OpenCode returned HTTP ${response.status}`)
          this.eventsLive = true
          this.eventsComplete = !missed
          connected()
          let buffered = ""
          for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
            if (watch.signal.aborted) return
            buffered += chunk
            // A frame can hold megabytes of tool output: split only once a line is complete.
            if (!chunk.includes("\n")) continue
            const lines = buffered.split("\n")
            buffered = lines.pop()
            for (const line of lines) this.#noteEvent(line)
          }
        } catch {
          // The stream dropped or OpenCode is going away; reconnect unless the watch was stopped.
        }
        connected()
        if (watch.signal.aborted) return
        // Whatever happens until the next connection goes unseen.
        missed = true
        this.eventsLive = this.eventsComplete = false
        // A turn can start in the gap, so a remembered outcome would be reported for the wrong one.
        this.sessionStates.clear()
        await new Promise((resolve) => setTimeout(resolve, 1_000).unref())
      }
    })()
  }

  #noteEvent(line) {
    if (!line.startsWith("data:")) return
    try {
      // Read the directory off the front: parsing every large frame just for it would be waste.
      const front = /^data:\s*\{"directory":("(?:[^"\\]|\\.)*")/.exec(line)
      const directory = front ? JSON.parse(front[1]) : JSON.parse(line.slice(5)).directory
      // Global events are labelled "global": asked about as a folder, OpenCode would boot it.
      if (!directory || !isAbsolute(directory)) return
      if (line.includes('"server.instance.disposed"')
        && JSON.parse(line.slice(5)).payload?.type === "server.instance.disposed") {
        // It dropped its requests and turns; asking about its directory would boot it again.
        this.requestDirectories.delete(directory)
        this.#forgetRunning(directory)
        return
      }
      this.requestDirectories.add(directory)
      if (!line.includes('"session.status"') && !line.includes('"session.error"')) return
      const { type, properties } = JSON.parse(line.slice(5)).payload ?? {}
      const sessionID = properties?.sessionID
      const state = type === "session.status" ? properties?.status?.type : type === "session.error" ? "error" : undefined
      if (!sessionID || !state) return
      // A failed or aborted turn still reports idle afterwards; that must not read as success.
      if (state === "idle" && this.sessionStates.get(sessionID)?.type === "error") return
      this.sessionStates.delete(sessionID)
      this.sessionStates.set(sessionID, { directory, type: state })
      if (this.sessionStates.size > MAX_SESSION_STATES) this.sessionStates.delete(this.sessionStates.keys().next().value)
    } catch {
      // A malformed frame says nothing.
    }
  }

  /** Drop turns whose end can no longer be observed, rather than report them as working forever. */
  #forgetRunning(directory) {
    for (const [sessionID, state] of this.sessionStates) {
      if (state.directory === directory && state.type !== "idle" && state.type !== "error") {
        this.sessionStates.delete(sessionID)
      }
    }
  }

  #stopWatching() {
    this.eventWatch?.abort()
    this.eventWatch = undefined
    this.eventsLive = this.eventsComplete = false
    // A new process holds none of the old one's requests or Sessions in progress.
    this.requestDirectories.clear()
    this.sessionStates.clear()
  }

  /**
   * Session statuses across all directories, including the `idle` and `error` that OpenCode's own
   * per-directory map omits. Null while the event stream is down.
   */
  sessionStatuses() {
    if (!this.eventsLive) return null
    return Object.fromEntries([...this.sessionStates].map(([sessionID, { type }]) => [sessionID, { type }]))
  }

  /**
   * Every pending "permission" or "question" across loaded directories. `directories` names those
   * that answered, so a caller knows which of its own entries this list is authoritative for.
   * `complete` says nothing is pending anywhere else in this OpenCode process.
   */
  async pendingRequests(kind) {
    // Asked right after a (re)start, the event stream may not be up yet.
    await Promise.race([this.eventsConnected, new Promise((resolve) => setTimeout(resolve, 2_000).unref())])
    const directories = [...this.requestDirectories]
    const results = await Promise.allSettled(directories.map(async (directory) => {
      const response = await this.#request(`/${kind}?directory=${encodeURIComponent(directory)}`, AbortSignal.timeout(8_000))
      if (!response.ok) throw new Error(`OpenCode returned HTTP ${response.status}`)
      const list = await response.json()
      if (!Array.isArray(list)) throw new Error("OpenCode did not return a list")
      return list.map((item) => ({ ...item, directory }))
    }))
    const covered = directories.filter((_, index) => results[index].status === "fulfilled")
    if (directories.length && !covered.length) throw results[0].reason
    return {
      directories: covered,
      items: results.flatMap((result) => result.value ?? []),
      // Read after the queries, so a stream that dropped meanwhile withdraws the claim.
      ...(covered.length < directories.length ? { incomplete: true }
        : this.eventsComplete ? { complete: true } : {})
    }
  }

  #terminate(signal = "SIGTERM") {
    const child = this.child
    if (!child || child.exitCode != null || child.signalCode != null) return false
    if (this.windowsShellChild && Number.isInteger(child.pid)) {
      this.stopProcessTree(child.pid)
      return true
    }
    if (this.posixManagedTree && Number.isInteger(child.pid)) {
      try {
        return this.stopPosixTree(child.pid, signal) !== false
      } catch {
        // If process enumeration itself becomes unavailable, retain a precise launcher-only fallback.
        return child.kill(signal)
      }
    }
    return child.kill(signal)
  }

  stop(signal = "SIGTERM") {
    // MachineDaemon.close() calls this while its HTTP server can still have live EventSource/model
    // requests draining. Make that boundary terminal before killing the process so those requests
    // cannot race through ensureManagedHttpAvailable() and start a replacement OpenCode instance.
    this.closed = true
    this.#stopWatching()
    return this.#terminate(signal)
  }

  #handleExit(error) {
    if (!this.child) return
    this.#stopWatching()
    this.child = undefined
    this.windowsShellChild = false
    this.posixManagedTree = false
    this.emit("unavailable", error)
  }
}

export function trackManagedHostLifecycle(host, registry, hostID) {
  const start = host.start.bind(host)
  host.start = async (...args) => {
    try {
      const result = await start(...args)
      registry.updateHost(hostID, { state: "available", processID: host.processID })
      return result
    } catch (error) {
      registry.updateHost(hostID, { state: "unavailable", processID: undefined })
      throw error
    }
  }
  host.on("unavailable", () => registry.updateHost(hostID, { state: "unavailable", processID: undefined }))
  return host
}
