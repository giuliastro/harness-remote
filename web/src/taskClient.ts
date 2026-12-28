import { Capacitor, CapacitorHttp } from "@capacitor/core"
import { desktopRequestResult, isDesktopPlatform } from "./desktopBridge"
import { unwrapPayload } from "./machinePayload"
import { MachineHttpError } from "./machine-request-error"
import { authHeader, hasCredentials, machineBaseUrl } from "./serverConfig"
import { isBackendKind, type ModelOption, type ModelSelection, type ServerConfig } from "./types"

const BROWSER_MACHINE_REQUEST_TIMEOUT_MS = 12_000
const LIST_STALE_GRACE_MS = 45_000
const MODEL_CATALOG_POLL_MS = 750
const MODEL_CATALOG_LOAD_TIMEOUT_MS = 120_000

export type MachineProject = {
  id: string
  machineId: string
  name: string
  path: string
  kind: "git" | "directory" | string
  configured?: boolean
}

export type TaskWorkspace = {
  mode: "project" | "worktree" | string
  path: string
  branch?: string
  source?: string
}

export type MachineTaskRun = {
  id?: string
  sequence?: number
  agentId?: string
  model?: ModelSelection | null
  role?: string
  clientRequestId?: string
  sessionId?: string | null
  sessionID?: string | null
  status?: string
  transport?: string | null
  directory?: string
  prompt?: string
  outcome?: string
  contextRevision?: number
  handoffFromRunId?: string | null
  resumedFromRunId?: string | null
  handoffReason?: string
  workspaceRestoredAt?: string
  startedAt?: string
  finishedAt?: string
}

export type TaskCheckpoint = {
  id: string
  label: string
  kind: string
  runId?: string | null
  createdAt: string
  commit?: string
  baseHead?: string
  untrackedFiles?: string[]
  partial?: boolean
}

export type TaskContext = {
  version?: number
  revision?: number
  objective?: string
  currentState?: string
  latestOutcome?: { status?: string; agentId?: string; role?: string; text?: string; error?: string } | null
  runSummaries?: Array<Record<string, unknown>>
  changedFiles?: string[]
  workspace?: { dirty?: boolean; changeCount?: number; listedChangeCount?: number; truncated?: boolean }
  restore?: { at?: string; checkpointId?: string | null } | null
}

export type MachineTask = {
  id: string
  machineId: string
  projectId: string
  project: { name: string; path: string; kind: string }
  title?: string
  agentId: string
  prompt: string
  model?: ModelSelection | null
  status: string
  workspace: TaskWorkspace
  run: null | MachineTaskRun
  runs?: MachineTaskRun[]
  checkpoints?: TaskCheckpoint[]
  restoredCheckpointId?: string
  restoredAt?: string
  context?: TaskContext
  error?: { message?: string } | null
  finishedAt?: string | null
  createdAt: string
  updatedAt: string
}

export type AgentModelCatalog = {
  models: ModelOption[]
  stale: boolean
  refreshedAt: string | null
  error?: string
  loading?: boolean
  source?: string
  /** Which discovery phase the daemon reported while still loading, when it reports one. */
  phase?: string
}

export type AgentModelScope = {
  projectId?: string
  workThreadId?: string
}

type TaskRequestOptions = {
  method?: "GET" | "POST" | "PATCH"
  body?: unknown
}

type TimedCache<T> = { value: T; at: number }
const projectListCache = new Map<string, TimedCache<MachineProject[]>>()
const modelCatalogRequests = new Map<string, Promise<AgentModelCatalog>>()

function cacheKey(config: ServerConfig): string {
  return `${machineBaseUrl(config)}|${config.username || ""}`
}

function modelScopeKey(scope: AgentModelScope): string {
  if (scope.workThreadId) return `conversation:${scope.workThreadId}`
  if (scope.projectId) return `project:${scope.projectId}`
  return "default"
}

/**
 * Model membership belongs to the selected harness, not to the machine profile that happened to
 * open the workspace. Keep the agent path and desktop routing identity coherent at this shared
 * boundary so every picker call addresses the same harness on a multi-harness machine.
 */
export function modelCatalogConfig(config: ServerConfig, agentId: string): ServerConfig {
  // The daemon is the authority on which harnesses exist, so the selected agent's id is the
  // backend. A malformed id cannot name one and keeps the profile's own backend.
  const backend = isBackendKind(agentId) ? agentId : config.backend
  return { ...config, agentId, backend }
}

function modelCatalogPath(agentId: string, scope: AgentModelScope): string {
  const params = new URLSearchParams({ waitMs: "4000" })
  if (scope.workThreadId) params.set("workThreadId", scope.workThreadId)
  else if (scope.projectId) params.set("projectId", scope.projectId)
  return `/v1/agents/${encodeURIComponent(agentId)}/models?${params.toString()}`
}

function readRecent<T>(cache: Map<string, TimedCache<T>>, key: string): T | null {
  const cached = cache.get(key)
  if (!cached || Date.now() - cached.at > LIST_STALE_GRACE_MS) return null
  return cached.value
}

function remember<T>(cache: Map<string, TimedCache<T>>, key: string, value: T): T {
  cache.set(key, { value, at: Date.now() })
  return value
}

function requestHeaders(config: ServerConfig, body: boolean): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" }
  if (hasCredentials(config)) headers.Authorization = authHeader(config)
  if (body) headers["Content-Type"] = "application/json"
  return headers
}

function responseDetail(value: unknown, fallback: string): string {
  if (!value) return fallback
  if (typeof value === "string") {
    try { return responseDetail(JSON.parse(value), fallback) } catch { return value || fallback }
  }
  if (typeof value === "object") {
    const candidate = value as { error?: unknown; message?: unknown }
    if (typeof candidate.error === "string") return candidate.error
    if (typeof candidate.message === "string") return candidate.message
  }
  return fallback
}

export function parseTaskPayload<T>(value: unknown, label: string): T {
  const candidate = unwrapPayload(value)
  if (typeof candidate === "string") {
    throw new Error(`${label} returned an incompatible response. Make sure this profile can reach the Harness machine daemon.`)
  }
  return candidate as T
}

function unauthorizedDetail(config: ServerConfig): string {
  return hasCredentials(config)
    ? "HTTP 401: the server rejected these credentials."
    : "HTTP 401: this server requires a username and password, and none were sent."
}

async function machineRequest<T>(config: ServerConfig, path: string, options: TaskRequestOptions = {}): Promise<T> {
  const method = options.method ?? "GET"
  if (isDesktopPlatform()) {
    const result = await desktopRequestResult(config, { path, method, body: options.body })
    if (!result.ok) {
      if (result.error.code === "http") throw new MachineHttpError(result.error.status === 401 ? unauthorizedDetail(config) : result.error.message, result.error.status)
      throw new Error(result.error.message)
    }
    return parseTaskPayload<T>(result.response.data, path)
  }

  const target = `${machineBaseUrl(config)}${path}`
  const headers = requestHeaders(config, options.body !== undefined)
  if (Capacitor.isNativePlatform()) {
    let response
    try {
      response = await CapacitorHttp.request({
        url: target,
        method,
        headers,
        data: options.body,
        connectTimeout: 12_000,
        readTimeout: 30_000
      })
    } catch (error) {
      const detail = error instanceof Error && error.message ? ` ${error.message}` : ""
      throw new Error(`Cannot reach ${config.host}:${config.port}.${detail}`)
    }
    if (response.status === 401) throw new MachineHttpError(unauthorizedDetail(config), response.status)
    if (response.status >= 400) throw new MachineHttpError(responseDetail(response.data, `HTTP ${response.status}`), response.status)
    return parseTaskPayload<T>(response.data, path)
  }

  const controller = new AbortController()
  const timer = globalThis.setTimeout(() => controller.abort(), BROWSER_MACHINE_REQUEST_TIMEOUT_MS)
  let response: Response
  try {
    response = await fetch(target, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: controller.signal
    })
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(`${path} at ${config.host}:${config.port} timed out after ${BROWSER_MACHINE_REQUEST_TIMEOUT_MS / 1000}s.`)
    }
    throw new Error(`Cannot reach ${config.host}:${config.port}.`)
  } finally {
    globalThis.clearTimeout(timer)
  }
  if (response.status === 401) throw new MachineHttpError(unauthorizedDetail(config), response.status)
  if (!response.ok) {
    let detail = `HTTP ${response.status}`
    try { detail = responseDetail(await response.text(), detail) } catch { /* keep status */ }
    throw new MachineHttpError(detail, response.status)
  }
  return parseTaskPayload<T>(await response.text(), path)
}

function requireArray<T>(value: unknown, key: string, path: string): T[] {
  if (!value || typeof value !== "object" || !Array.isArray((value as Record<string, unknown>)[key])) {
    throw new Error(`${path} returned an incompatible response.`)
  }
  return (value as Record<string, unknown>)[key] as T[]
}

function requireModelCatalog(value: unknown, path: string): AgentModelCatalog {
  if (!value || typeof value !== "object" || !Array.isArray((value as AgentModelCatalog).models)) {
    throw new Error(`${path} returned an incompatible response.`)
  }
  const catalog = value as AgentModelCatalog & { lastError?: string }
  return {
    models: catalog.models,
    stale: Boolean(catalog.stale),
    refreshedAt: typeof catalog.refreshedAt === "string" ? catalog.refreshedAt : null,
    ...(catalog.loading === true ? { loading: true } : {}),
    ...(typeof catalog.source === "string" ? { source: catalog.source } : {}),
    ...(typeof catalog.phase === "string" ? { phase: catalog.phase } : {}),
    ...(typeof catalog.error === "string" ? { error: catalog.error } : typeof catalog.lastError === "string" ? { error: catalog.lastError } : {})
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => globalThis.setTimeout(resolve, ms))
}

async function loadAgentModelCatalog(config: ServerConfig, agentId: string, scope: AgentModelScope): Promise<AgentModelCatalog> {
  const path = modelCatalogPath(agentId, scope)
  const started = Date.now()
  while (true) {
    const catalog = requireModelCatalog(await machineRequest<unknown>(config, path), path)
    if (!catalog.loading) return catalog
    if (Date.now() - started >= MODEL_CATALOG_LOAD_TIMEOUT_MS) {
      // Name the phase and the last error the daemon reported. "Model catalog unavailable" on its own
      // gives no way to tell a harness that will not start from discovery that is merely slow.
      const detail = [
        catalog.phase ? `stuck in ${catalog.phase}` : null,
        catalog.source ? `source ${catalog.source}` : null,
        catalog.error ? `last error: ${catalog.error}` : null
      ].filter(Boolean).join("; ")
      throw new Error(`${agentId} model discovery is still starting after ${MODEL_CATALOG_LOAD_TIMEOUT_MS / 1000}s${detail ? ` (${detail})` : ""}.`)
    }
    await sleep(MODEL_CATALOG_POLL_MS)
  }
}

export const taskClient = {
  async listProjects(config: ServerConfig): Promise<MachineProject[]> {
    const key = cacheKey(config)
    try {
      const payload = await machineRequest<unknown>(config, "/v1/projects")
      return remember(projectListCache, key, requireArray<MachineProject>(payload, "projects", "/v1/projects"))
    } catch (error) {
      const cached = readRecent(projectListCache, key)
      if (cached) return cached
      throw error
    }
  },

  async listAgentModels(config: ServerConfig, agentId: string, scope: AgentModelScope = {}): Promise<AgentModelCatalog> {
    const selectedConfig = modelCatalogConfig(config, agentId)
    const key = `${cacheKey(selectedConfig)}|${agentId}|${modelScopeKey(scope)}`
    const existing = modelCatalogRequests.get(key)
    if (existing) return existing
    const operation = loadAgentModelCatalog(selectedConfig, agentId, scope)
    let wrapped: Promise<AgentModelCatalog>
    wrapped = operation.finally(() => {
      if (modelCatalogRequests.get(key) === wrapped) modelCatalogRequests.delete(key)
    })
    modelCatalogRequests.set(key, wrapped)
    return wrapped
  }
}
