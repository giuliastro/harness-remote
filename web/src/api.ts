import { Capacitor, CapacitorHttp } from "@capacitor/core"
import { desktopRequest, isDesktopPlatform } from "./desktopBridge"
import { normalizeNativeResponseData } from "./nativeResponse"
import { MachineHttpError } from "./machine-request-error"
import { streamURL } from "./opencode-events"
import { authHeader, baseUrl, hasCredentials, isValidServerConfig, routingHeaders } from "./serverConfig"
import type { AttachmentPart } from "./attachments"
import type {
  AgentOption,
  CommandInfo,
  DiffFile,
  FileStatusEntry,
  FileEntry,
  HealthResponse,
  HarnessCapabilities,
  HarnessAction,
  HarnessActionResult,
  MessageEnvelope,
  ModelOption,
  ModelSelection,
  ProjectCurrent,
  PathInfo,
  QuestionRequest,
  PermissionRequest,
  ServerConfig,
  Session,
  SessionModeState,
  SessionStatus,
  TodoItem,
  VcsStatus
} from "./types"

export { baseUrl, isValidServerConfig }

// A 401 says the server wants credentials, not that the ones given are wrong, and the app can tell
// the two apart because it knows whether it sent any. The connection test enables itself without a
// password, so the common case is a server with Basic Auth and an empty password field, which read
// as "wrong password" and sent people back to re-check credentials that were correct.
function unauthorizedDetail(config: ServerConfig): string {
  return hasCredentials(config)
    ? "HTTP 401: the server rejected these credentials."
    : "HTTP 401: this server requires a username and password, and none were sent."
}

function withDirectory(path: string, directory?: string): string {
  if (!directory) return path
  const joiner = path.includes("?") ? "&" : "?"
  return `${path}${joiner}directory=${encodeURIComponent(directory)}`
}

/**
 * A cold DeepSeek adapter installs and unpacks its bundled runtime before it answers, which can take
 * minutes. Session-scoped reads that may start it need the same envelope as its model catalog and
 * Session creation: the browser default 30s cut off a healthy adapter and surfaced as an ACP timeout.
 */
function longStartReadOptions(config: ServerConfig): RequestOptions {
  return config.backend === "deepseek" ? { readTimeout: 300_000 } : {}
}

type RequestOptions = {
  method?: "GET" | "POST" | "PATCH" | "DELETE"
  body?: unknown
  readTimeout?: number
}

type ResponseWithHeaders<T> = {
  data: T
  headers: Record<string, string>
}

export type MessagePage = {
  messages: MessageEnvelope[]
  before?: string
  hasMore: boolean
  model?: ModelSelection
}

export type SessionPage = {
  sessions: Session[]
  nextCursor?: string
}

export type NativeSessionIdentityPayload = {
  machineID: string
  agentID: string
  sessionID: string
  directory: string
}

export type NativeSessionLinkRecord = {
  type: "handoff"
  source: NativeSessionIdentityPayload
  target: NativeSessionIdentityPayload
  createdAt: string
  transferredContext?: string
}

export type NativeSessionHandoffMutationResponse = {
  status: "accepted" | "pending" | "uncertain"
  duplicate?: boolean
  result?: {
    target: NativeSessionIdentityPayload
    link?: NativeSessionLinkRecord
  }
}

function sessionModelHeader(value: string | undefined): ModelSelection | undefined {
  if (!value) return undefined
  try {
    const parsed = JSON.parse(decodeURIComponent(value)) as Partial<ModelSelection>
    if (typeof parsed.providerID !== "string" || !parsed.providerID || typeof parsed.modelID !== "string" || !parsed.modelID) return undefined
    return { providerID: parsed.providerID, modelID: parsed.modelID, ...(typeof parsed.variant === "string" && parsed.variant ? { variant: parsed.variant } : {}) }
  } catch {
    return undefined
  }
}

function responseDetail(body: unknown): string | null {
  if (!body) return null
  if (typeof body === "string") {
    try {
      return responseDetail(JSON.parse(body)) ?? body
    } catch {
      return body
    }
  }
  if (typeof body === "object") {
    const value = body as { data?: { message?: string }, message?: string, error?: string }
    const detail = value.data?.message ?? value.message ?? (typeof value.error === "string" ? value.error : undefined)
    return detail ?? JSON.stringify(body)
  }
  return String(body)
}

function normalizeHeaders(headers: Record<string, unknown> | undefined): Record<string, string> {
  if (!headers) return {}
  return Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), Array.isArray(value) ? value.join(", ") : String(value)])
  )
}

type ConfigProvidersResponse = {
  providers: Array<{
    id: string
    name: string
    models: Record<string, {
      id?: string
      name?: string
      description?: string
      status?: string
      capabilities?: {
        attachment?: boolean
        toolcall?: boolean
        tools?: boolean
      }
      limit?: {
        context?: number
        output?: number
      }
      variants?: Record<string, unknown>
    }>
  }>
  default?: Record<string, string>
}

type AgentResponse = Array<{
  id?: string
  name?: string
  description?: string
  mode: "primary" | "subagent" | "all"
  hidden?: boolean
}>

async function requestWithHeaders<T>(config: ServerConfig, path: string, options: RequestOptions = {}): Promise<ResponseWithHeaders<T>> {
  const method = options.method ?? "GET"
  if (isDesktopPlatform()) {
    const response = await desktopRequest(config, {
      path,
      method,
      body: options.body,
      readTimeout: options.readTimeout
    })
    return { data: response.data as T, headers: response.headers }
  }

  const target = `${baseUrl(config)}${path}`
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...routingHeaders(config, { preflight: !Capacitor.isNativePlatform() })
  }
  if (hasCredentials(config)) headers.Authorization = authHeader(config)
  if (options.body !== undefined) headers["Content-Type"] = "application/json"

  if (Capacitor.isNativePlatform()) {
    let response
    try {
      response = await CapacitorHttp.request({
        url: target,
        method,
        headers,
        data: options.body,
        connectTimeout: 12_000,
        readTimeout: options.readTimeout ?? 30_000
      })
    } catch {
      throw new Error(`Cannot reach ${config.host}:${config.port}.`)
    }

    if (response.status >= 400) {
      if (response.status === 401) throw new MachineHttpError(responseDetail(response.data) || unauthorizedDetail(config), response.status)
      throw new MachineHttpError(responseDetail(response.data) || `HTTP ${response.status}`, response.status)
    }

    const responseHeaders = normalizeHeaders(response.headers)
    if (response.status === 204) return { data: true as T, headers: responseHeaders }
    return { data: normalizeNativeResponseData(response.data) as T, headers: responseHeaders }
  }

  const controller = new AbortController()
  const readTimeout = options.readTimeout ?? 30_000
  let timedOut = false
  const timer = globalThis.setTimeout(() => {
    timedOut = true
    controller.abort()
  }, readTimeout)
  const corsHint = hasCredentials(config)
    ? " In a browser, Basic Auth also needs the bridge started with --cors for this origin."
    : ""
  const timeoutError = () =>
    new Error(`Request to ${config.host}:${config.port} timed out after ${Math.ceil(readTimeout / 1000)}s.${corsHint}`)
  // The deadline covers the whole exchange, body included. It used to end when the headers arrived,
  // so a connection that stalled mid-body (sleep, lock screen, network change) left `response.json()`
  // pending forever, and every later transcript refresh queued behind it: an open Session stopped
  // updating until the user navigated away and back.
  try {
    let response: Response
    try {
      response = await fetch(target, {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: controller.signal
      })
    } catch {
      if (timedOut) throw timeoutError()
      throw new Error(`Cannot reach ${config.host}:${config.port}.${corsHint}`)
    }

    if (!response.ok) {
      let detail = response.status === 401 ? unauthorizedDetail(config) : `HTTP ${response.status}`
      try {
        const body = await response.text()
        detail = responseDetail(body) ?? detail
      } catch {}
      throw new MachineHttpError(detail, response.status)
    }

    const responseHeaders = normalizeHeaders(Object.fromEntries(response.headers.entries()))
    if (response.status === 204) return { data: true as T, headers: responseHeaders }
    try {
      return { data: (await response.json()) as T, headers: responseHeaders }
    } catch (error) {
      if (timedOut) throw timeoutError()
      throw error
    }
  } finally {
    globalThis.clearTimeout(timer)
  }
}

async function request<T>(config: ServerConfig, path: string, options: RequestOptions = {}): Promise<T> {
  return (await requestWithHeaders<T>(config, path, options)).data
}

function toAgentOption(agent: AgentResponse[number]): AgentOption {
  const id = agent.id || agent.name || ""
  return {
    id,
    name: agent.name || id,
    description: agent.description,
    mode: agent.mode,
    hidden: agent.hidden
  }
}

function toModelBody(model?: ModelSelection) {
  if (!model) return undefined
  return { providerID: model.providerID, modelID: model.modelID }
}

function toCreateSessionModel(model?: ModelSelection) {
  if (!model) return undefined
  return { providerID: model.providerID, id: model.modelID, variant: model.variant || undefined }
}

function modelWireName(model?: ModelSelection) {
  if (!model) return undefined
  return `${model.providerID}/${model.modelID}`
}

const sessionPageReads = new Map<string, ReturnType<typeof requestWithHeaders<Session[]>>>()
function sessionPageReadKey(config: ServerConfig, path: string): string {
  // Match the request's effective identity. This key stays in memory only until the read settles.
  const authorization = hasCredentials(config) ? authHeader(config) : ""
  const routing = routingHeaders(config, { preflight: !Capacitor.isNativePlatform() })
  return JSON.stringify([baseUrl(config), config.agentId?.trim() ?? "", path, authorization, config.backend, routing])
}

export const api = {
  eventStream(config: ServerConfig) {
    const headers: Record<string, string> = { ...routingHeaders(config) }
    if (hasCredentials(config)) headers.Authorization = authHeader(config)
    return { url: streamURL(baseUrl(config), "global"), headers }
  },

  health(config: ServerConfig) {
    return request<HealthResponse>(config, "/global/health")
  },

  capabilities(config: ServerConfig) {
    return request<HarnessCapabilities>(config, "/v1/capabilities")
  },

  listSessions(config: ServerConfig, directory?: string) {
    return request<Session[]>(config, withDirectory("/session", directory))
  },

  async listGlobalSessionPage(config: ServerConfig, cursor?: string): Promise<SessionPage> {
    const path = cursor ? `/experimental/session?cursor=${encodeURIComponent(cursor)}` : "/experimental/session"
    // A machine's state change re-reads every harness: share a page read still in flight instead of queueing another.
    const key = sessionPageReadKey(config, path)
    let reading = sessionPageReads.get(key)
    if (!reading) {
      reading = requestWithHeaders<Session[]>(config, path)
      sessionPageReads.set(key, reading)
      void reading.finally(() => sessionPageReads.delete(key)).catch(() => {})
    }
    const response = await reading
    return {
      sessions: response.data,
      ...(response.headers["x-next-cursor"] ? { nextCursor: response.headers["x-next-cursor"] } : {})
    }
  },

  async listGlobalSessions(config: ServerConfig) {
    const sessions: Session[] = []
    let cursor: string | undefined
    const seenCursors = new Set<string>()
    do {
      const page = await api.listGlobalSessionPage(config, cursor)
      sessions.push(...page.sessions)
      if (page.nextCursor && seenCursors.has(page.nextCursor)) {
        throw new Error("Session listing returned the same pagination cursor twice.")
      }
      if (page.nextCursor) seenCursors.add(page.nextCursor)
      cursor = page.nextCursor
    } while (cursor)
    return sessions
  },

  listStatuses(config: ServerConfig, directory?: string) {
    return request<Record<string, SessionStatus>>(config, withDirectory("/session/status", directory))
  },

  loadPath(config: ServerConfig, directory?: string) {
    return request<PathInfo>(config, withDirectory("/path", directory))
  },

  listFiles(config: ServerConfig, path: string, directory?: string) {
    return request<FileEntry[]>(config, withDirectory(`/file?path=${encodeURIComponent(path)}`, directory))
  },

  listCommands(config: ServerConfig, sessionID?: string) {
    const path = sessionID ? `/command?sessionID=${encodeURIComponent(sessionID)}` : "/command"
    return request<CommandInfo[]>(config, path, longStartReadOptions(config))
  },

  async listAgents(config: ServerConfig, directory?: string) {
    const agents = await request<AgentResponse>(config, withDirectory("/agent", directory))
    return agents.map(toAgentOption).filter((agent) => agent.id && !agent.hidden)
  },

  async listModels(config: ServerConfig, directory?: string, sessionID?: string) {
    const path = withDirectory("/config/providers", directory)
    const sessionPath = sessionID ? `${path}${path.includes("?") ? "&" : "?"}sessionID=${encodeURIComponent(sessionID)}` : path
    const response = await request<ConfigProvidersResponse>(config, sessionPath, longStartReadOptions(config))
    return response.providers.flatMap((provider) => {
      const defaultModel = response.default?.[provider.id]
      return Object.entries(provider.models).flatMap(([modelID, model]) => {
        const base: ModelOption = {
          providerID: provider.id,
          providerName: provider.name || provider.id,
          modelID: model.id || modelID,
          modelName: model.name || model.id || modelID,
          description: model.description,
          status: model.status,
          contextLimit: model.limit?.context,
          outputLimit: model.limit?.output,
          tools: Boolean(model.capabilities?.toolcall || model.capabilities?.tools),
          attachments: Boolean(model.capabilities?.attachment),
          isDefault: defaultModel === modelID
        }
        const variantIDs = Object.keys(model.variants ?? {})
        return [base, ...variantIDs.map((variant) => ({ ...base, variant, isDefault: false }))]
      })
    })
  },

  createSession(config: ServerConfig, title?: string, model?: ModelSelection, directory?: string) {
    return request<Session>(config, withDirectory("/session", directory), {
      method: "POST",
      body: { title, model: toCreateSessionModel(model) },
      // A fresh DeepSeek npx adapter can install and unpack its runtime during session creation.
      ...longStartReadOptions(config)
    })
  },

  async listNativeSessionLinks(config: ServerConfig, identity: NativeSessionIdentityPayload) {
    const params = new URLSearchParams({
      machineID: identity.machineID,
      agentID: identity.agentID,
      sessionID: identity.sessionID,
      directory: identity.directory
    })
    const response = await request<unknown>(config, `/v1/session-links?${params.toString()}`)
    // Rolling upgrades must never make opening an otherwise valid native Session fatal. Older
    // daemons may answer this unknown machine-level route with 204 (normalized to true on Android)
    // or with another legacy payload. Treat "no verified links array" as "no lineage support yet".
    if (!response || typeof response !== "object") return { links: [] as NativeSessionLinkRecord[] }
    const links = (response as { links?: unknown }).links
    return { links: Array.isArray(links) ? links as NativeSessionLinkRecord[] : [] }
  },

  registerNativeSessionLink(config: ServerConfig, link: NativeSessionLinkRecord) {
    return request<{ link: NativeSessionLinkRecord }>(config, "/v1/session-links", { method: "POST", body: { link } })
  },

  renameSession(config: ServerConfig, id: string, title: string, directory?: string) {
    return request<Session>(config, withDirectory(`/session/${id}`, directory), { method: "PATCH", body: { title } })
  },

  // The archive belongs to the machine, so an open Session's agent-scoped address is dropped.
  listArchivedSessions(config: ServerConfig) {
    return request<unknown>({ ...config, agentId: undefined }, "/v1/session-archive")
  },

  setSessionArchived(config: ServerConfig, change: { agentID: string; sessionID: string; archived: boolean }) {
    return request<unknown>({ ...config, agentId: undefined }, "/v1/session-archive", { method: "POST", body: change })
  },

  deleteSession(config: ServerConfig, id: string, directory?: string) {
    return request<boolean>(config, withDirectory(`/session/${id}`, directory), { method: "DELETE" })
  },

  /**
   * The Session's harness modes. Without `open` this never opens the Session on the bridge, so it is
   * cheap enough for every refresh; `open` is for the user opening the mode picker.
   */
  loadSessionModes(config: ServerConfig, id: string, directory?: string, open = false) {
    return request<SessionModeState>(config, withDirectory(`/session/${id}/mode${open ? "?load=1" : ""}`, directory), longStartReadOptions(config))
  },

  setSessionMode(config: ServerConfig, id: string, modeId: string, directory?: string) {
    return request<SessionModeState>(config, withDirectory(`/session/${id}/mode`, directory), { method: "POST", body: { modeId } })
  },

  /** Set the bridge-managed Ask/Auto policy for ACP tool permissions in one Session. */
  setSessionPermissionMode(config: ServerConfig, id: string, modeId: string, directory?: string) {
    return request<SessionModeState>(config, withDirectory(`/session/${id}/permission`, directory), { method: "POST", body: { modeId } })
  },

  /** Withdraw one prompt the daemon still holds behind the running turn; the turn keeps running. */
  cancelQueuedPrompt(config: ServerConfig, id: string, messageID: string, directory?: string) {
    return request<{ removed: boolean }>(config, withDirectory(`/session/${id}/queue/${encodeURIComponent(messageID)}`, directory), { method: "DELETE" })
  },

  async loadMessagePage(config: ServerConfig, sessionID: string, directory?: string, before?: string, limit = 100, refreshHistory = false): Promise<MessagePage> {
    const params = new URLSearchParams({ limit: String(Math.max(1, Math.min(500, Math.trunc(limit) || 100))) })
    if (before) params.set("before", before)
    if (refreshHistory) params.set("refresh", "1")
    const response = await requestWithHeaders<MessageEnvelope[]>(
      config,
      withDirectory(`/session/${sessionID}/message?${params.toString()}`, directory),
      longStartReadOptions(config)
    )
    return {
      messages: response.data,
      before: response.headers["x-next-cursor"] || undefined,
      hasMore: response.headers["x-has-more"] === "1",
      model: sessionModelHeader(response.headers["x-session-model"])
    }
  },

  async loadMessages(config: ServerConfig, sessionID: string, directory?: string, refreshHistory = false) {
    return (await this.loadMessagePage(config, sessionID, directory, undefined, 100, refreshHistory)).messages
  },

  loadLatestMessage(config: ServerConfig, sessionID: string, directory?: string) {
    return request<MessageEnvelope[]>(config, withDirectory(`/session/${sessionID}/message?limit=1`, directory))
  },

  loadTodo(config: ServerConfig, sessionID: string, directory?: string) {
    return request<TodoItem[]>(config, withDirectory(`/session/${sessionID}/todo`, directory))
  },

  loadDiff(config: ServerConfig, sessionID: string, directory?: string) {
    return request<DiffFile[]>(config, withDirectory(`/session/${sessionID}/diff`, directory))
  },

  loadMessageDiff(config: ServerConfig, sessionID: string, messageID: string, directory?: string) {
    return request<DiffFile[]>(config, withDirectory(`/session/${sessionID}/diff?messageID=${encodeURIComponent(messageID)}`, directory))
  },

  loadProjectCurrent(config: ServerConfig, directory?: string) {
    return request<ProjectCurrent>(config, withDirectory("/project/current", directory))
  },

  loadVcs(config: ServerConfig, directory?: string) {
    return request<VcsStatus>(config, withDirectory("/vcs", directory))
  },

  loadFileStatus(config: ServerConfig, directory?: string) {
    return request<FileStatusEntry[] | Record<string, FileStatusEntry>>(config, withDirectory("/file/status", directory))
  },

  listActions(config: ServerConfig, sessionID: string, directory?: string) {
    return request<HarnessAction[]>(config, withDirectory(`/session/${sessionID}/action`, directory))
  },

  invokeAction(config: ServerConfig, sessionID: string, actionID: string, directory?: string) {
    return request<HarnessActionResult>(config, withDirectory(`/session/${sessionID}/action/${encodeURIComponent(actionID)}`, directory), {
      method: "POST",
      body: {},
      readTimeout: 300_000
    })
  },

  sendPrompt(config: ServerConfig, sessionID: string, text: string, directory?: string, model?: ModelSelection, agentID?: string, attachments: AttachmentPart[] = []) {
    return request<boolean>(config, withDirectory(`/session/${sessionID}/prompt_async`, directory), {
      method: "POST",
      body: { parts: [{ type: "text", text }, ...attachments], model: toModelBody(model), agent: agentID, variant: model?.variant || undefined }
    })
  },

  sendCommand(config: ServerConfig, sessionID: string, command: string, argumentsText: string, directory?: string, model?: ModelSelection, agentID?: string) {
    return request<MessageEnvelope>(config, withDirectory(`/session/${sessionID}/command`, directory), {
      method: "POST",
      body: { command, arguments: argumentsText, agent: agentID, model: modelWireName(model), variant: model?.variant || undefined },
      readTimeout: 300_000
    })
  },

  revertMessage(config: ServerConfig, sessionID: string, messageID: string, directory?: string) {
    return request<Session>(config, withDirectory(`/session/${sessionID}/revert`, directory), {
      method: "POST",
      body: { messageID }
    })
  },

  unrevertSession(config: ServerConfig, sessionID: string, directory?: string) {
    return request<Session>(config, withDirectory(`/session/${sessionID}/unrevert`, directory), {
      method: "POST",
      body: {}
    })
  },

  abort(config: ServerConfig, sessionID: string, directory?: string) {
    return request<boolean>(config, withDirectory(`/session/${sessionID}/abort`, directory), {
      method: "POST",
      body: {}
    })
  },

  loadQuestions(config: ServerConfig, directory?: string) {
    return request<QuestionRequest[]>(config, withDirectory("/question", directory))
  },

  replyQuestion(config: ServerConfig, requestID: string, answers: string[][], directory?: string) {
    return request<boolean>(config, withDirectory(`/question/${requestID}/reply`, directory), {
      method: "POST",
      body: { answers }
    })
  },

  rejectQuestion(config: ServerConfig, requestID: string, directory?: string) {
    return request<boolean>(config, withDirectory(`/question/${requestID}/reject`, directory), {
      method: "POST",
      body: {}
    })
  },

  loadPermissions(config: ServerConfig, directory?: string) {
    return request<PermissionRequest[]>(config, withDirectory("/permission", directory))
  },

  replyPermission(config: ServerConfig, requestID: string, reply: "once" | "always" | "reject", directory?: string) {
    return request<boolean>(config, withDirectory(`/permission/${requestID}/reply`, directory), {
      method: "POST",
      body: { reply }
    })
  }
}
