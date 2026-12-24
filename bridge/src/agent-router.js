import http from "node:http"
import { allowedOrigin, applyCorsHeaders, matchesCredentials, guardRequestHandler, writeJSON } from "./http-policy.js"
import { AGENT_EVENT_MULTIPLEX_PATH, parseRequestedAgents, serveAgentEventMultiplex } from "./agent-event-multiplex.js"
import { ManagedEventFanout } from "./managed-event-fanout.js"
import { inspectGitProjectIdentity } from "./project-identity.js"
import { inspectGitProjectOutcome } from "./project-outcome.js"
import { normalizeTaskModel } from "./task-model.js"

const AGENT_ROUTE = /^\/v1\/agents\/([^/]+)(\/.*)?$/
const TASK_WORKTREE_ROUTE = /^\/v1\/tasks\/([^/]+)\/worktree$/
const MACHINE_ROUTES = new Set(["/v1/machine", "/global/machine", "/v1/projects", "/v1/project-identity", "/v1/project-outcome", "/v1/tasks", "/v1/diagnostics"])
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade"
])
const STREAMING_PATHS = new Set(["/global/event", "/v1/events"])
// This is an inactivity watchdog for managed HTTP requests, not a model-turn wall clock. The old
// 15s value expired before Android's own 30s transport window and manufactured daemon-side 502s.
const DEFAULT_PROXY_TIMEOUT_MS = 30_000

function proxyHeaders(headers, authorization) {
  const result = {}
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase()
    if (
      value === undefined ||
      HOP_BY_HOP.has(lower) ||
      lower === "host" ||
      lower === "authorization" ||
      lower === "origin" ||
      lower.startsWith("access-control-request-")
    ) continue
    result[name] = value
  }
  if (authorization) result.Authorization = authorization
  return result
}

function forwardResponseHeaders(upstream, response) {
  for (const [name, value] of Object.entries(upstream.headers)) {
    const lower = name.toLowerCase()
    if (value === undefined || HOP_BY_HOP.has(lower) || lower.startsWith("access-control-")) continue
    response.setHeader(name, value)
  }
}

function internalAuthorization(host) {
  if (!host.username && !host.password) return undefined
  return `Basic ${Buffer.from(`${host.username ?? ""}:${host.password ?? ""}`).toString("base64")}`
}

async function readJSONBody(request) {
  request.setEncoding("utf8")
  let body = ""
  for await (const chunk of request) {
    body += chunk
    if (body.length > 1_000_000) throw new Error("Request body is too large")
  }
  return body ? JSON.parse(body) : {}
}

function authenticateMachineRequest(request, response, config) {
  applyCorsHeaders(request, response, config)
  if (request.method === "OPTIONS") {
    response.writeHead(allowedOrigin(request, config) ? 204 : 403)
    response.end()
    return false
  }
  if (!matchesCredentials(request, config)) {
    response.writeHead(401, { "WWW-Authenticate": 'Basic realm="Harness Remote Daemon"' })
    response.end()
    return false
  }
  return true
}

export function agentScopedRequest(request) {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`)
  const match = AGENT_ROUTE.exec(url.pathname)
  if (!match) return undefined
  return {
    agentID: decodeURIComponent(match[1]),
    path: match[2] || "/",
    search: url.search
  }
}

function routedAgentForBackend(daemon, route, requestedBackend) {
  if (!requestedBackend) return route
  const routedHost = daemon.registry.host(route.agentID)
  if (routedHost?.backend === requestedBackend) return route
  const matching = daemon.snapshot().agents.find((agent) => agent.backend === requestedBackend)
  return matching ? { ...route, agentID: matching.id } : route
}

/**
 * The universal workspace reads a common detail shape for every native session. ACP profiles
 * deliberately advertise questions/permissions as unsupported, and the ACP bridge has no VCS
 * endpoint. Do not forward those known-unsupported optional reads just to manufacture a 404 every
 * poll. Empty data means "nothing exposed by this harness" while preserving real 404s for unknown
 * agents and for paths we have not explicitly normalized here.
 */
function unsupportedOptionalRead(daemon, route, method) {
  if (method !== "GET") return undefined
  const host = daemon.registry.host(route.agentID)
  if (!host) return undefined
  if (route.path === "/question" && host.capabilities?.questions === false) return []
  if (route.path === "/permission" && host.capabilities?.permissions === false) return []
  if (route.path === "/vcs" && daemon.hostEntry(route.agentID)?.kind === "acp") return {}
  return undefined
}

export function proxyManagedHttpRequest({
  request,
  response,
  route,
  host,
  requestImpl = http.request,
  timeoutMs = DEFAULT_PROXY_TIMEOUT_MS
}) {
  return new Promise((resolve, reject) => {
    let upstreamResponse
    let settled = false
    const streaming = STREAMING_PATHS.has(route.path)

    const finish = (error) => {
      if (settled) return
      settled = true
      cleanup()
      if (error) reject(error)
      else resolve()
    }

    const upstream = requestImpl({
      host: host.readinessHost ?? host.host ?? "127.0.0.1",
      port: host.port,
      method: request.method,
      path: `${route.path}${route.search}`,
      headers: proxyHeaders(request.headers, internalAuthorization(host))
    }, (incoming) => {
      upstreamResponse = incoming
      forwardResponseHeaders(incoming, response)
      response.writeHead(incoming.statusCode ?? 502)
      incoming.pipe(response)
      incoming.once("end", () => finish())
      incoming.once("error", (error) => {
        upstream.destroy()
        finish(error)
      })
      incoming.once("aborted", () => {
        upstream.destroy()
        finish(new Error("Managed agent response was aborted"))
      })
    })

    const onClientClose = () => {
      upstreamResponse?.destroy()
      upstream.destroy()
      finish()
    }
    const cleanup = () => {
      request.off("aborted", onClientClose)
      response.off("close", onClientClose)
    }

    request.once("aborted", onClientClose)
    response.once("close", onClientClose)
    upstream.once("error", (error) => finish(error))
    if (!streaming && timeoutMs > 0) {
      upstream.setTimeout?.(timeoutMs, () => {
        upstream.destroy(new Error(`Managed agent request timed out after ${timeoutMs}ms`))
      })
    }
    request.pipe(upstream)
  })
}

async function ensureManagedHttpAvailable(daemon, entry, agentID) {
  const state = daemon.registry.host(agentID)?.state
  if (state === "available") return { ok: true }
  // A failed lazy start is recoverable. `unavailable` must not become a permanent circuit breaker:
  // the next authenticated request is allowed to retry the idempotent managed-host start path.
  if (state !== "configured" && state !== "unavailable") return { ok: false }
  try {
    await entry.host.start?.()
  } catch (error) {
    return { ok: false, error }
  }
  return daemon.registry.host(agentID)?.state === "available"
    ? { ok: true }
    : { ok: false }
}

export function createAgentRoutingServer({
  daemon,
  config,
  primaryAgentID,
  bridgeServer,
  acpBridgeServer,
  taskStore,
  projectCatalog,
  projectIdentity = inspectGitProjectIdentity,
  projectOutcome = inspectGitProjectOutcome,
  worktreeManager,
  diagnostics,
  createServer = http.createServer,
  proxyRequest = proxyManagedHttpRequest,
  eventFanoutIdleCloseMs
}) {
  const activeRequests = new Map()
  const eventFanouts = new Map()
  let nextRequestID = 1

  const routerDiagnostics = () => ({
    inFlightRequests: [...activeRequests.values()].map((entry) => ({
      ...entry,
      durationMs: Math.max(0, Date.now() - entry.startedAtEpoch)
    })).map(({ startedAtEpoch, ...entry }) => entry),
    eventStreams: Object.fromEntries([...eventFanouts.entries()].map(([key, fanout]) => [key, fanout.diagnostics()]))
  })

  const server = createServer(guardRequestHandler(async (request, response) => {
    const requestURL = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`)
    let trackedRequestID
    if (requestURL.pathname !== "/v1/diagnostics") {
      trackedRequestID = nextRequestID++
      activeRequests.set(trackedRequestID, {
        id: trackedRequestID,
        method: request.method ?? "GET",
        path: requestURL.pathname,
        startedAt: new Date().toISOString(),
        startedAtEpoch: Date.now()
      })
      let finished = false
      const finishTracking = () => {
        if (finished) return
        finished = true
        activeRequests.delete(trackedRequestID)
        response.off("finish", finishTracking)
        response.off("close", finishTracking)
      }
      response.once("finish", finishTracking)
      response.once("close", finishTracking)
    }

    if (requestURL.pathname === AGENT_EVENT_MULTIPLEX_PATH) {
      if (!authenticateMachineRequest(request, response, config)) return
      if (request.method !== "GET") {
        response.writeHead(405, { Allow: "GET, OPTIONS" })
        response.end()
        return
      }
      const agentIDs = parseRequestedAgents(requestURL.searchParams, daemon.snapshot().agents.map((agent) => agent.id))
      if (agentIDs.length === 0) {
        writeJSON(response, 400, { error: "At least one known agent id is required" })
        return
      }
      // Each harness stream is read through this daemon's own routes, so it keeps every routing and
      // fan-out rule a direct client gets. The caller's credentials were just verified above.
      // The daemon wraps this router in outer servers and only the outermost one listens, so connect
      // back to the local end of the socket this request arrived on.
      serveAgentEventMultiplex({
        request,
        response,
        agentIDs,
        upstream: {
          host: request.socket.localAddress,
          port: request.socket.localPort,
          authorization: typeof request.headers.authorization === "string" ? request.headers.authorization : undefined
        }
      })
      return
    }

    const worktreeMatch = TASK_WORKTREE_ROUTE.exec(requestURL.pathname)
    if (MACHINE_ROUTES.has(requestURL.pathname) || worktreeMatch) {
      if (!authenticateMachineRequest(request, response, config)) return
      try {
        if (request.method === "GET" && (requestURL.pathname === "/v1/machine" || requestURL.pathname === "/global/machine")) {
          writeJSON(response, 200, daemon.snapshot())
          return
        }
        if (request.method === "GET" && requestURL.pathname === "/v1/diagnostics") {
          writeJSON(response, 200, {
            ...(typeof diagnostics === "function" ? diagnostics() : {}),
            router: routerDiagnostics()
          })
          return
        }
        if (request.method === "GET" && requestURL.pathname === "/v1/projects") {
          const projects = await projectCatalog()
          writeJSON(response, 200, { projects })
          return
        }
        if (request.method === "GET" && requestURL.pathname === "/v1/project-identity") {
          const projectId = requestURL.searchParams.get("projectId")?.trim() || ""
          if (!projectId) {
            writeJSON(response, 400, { error: "A projectId is required" })
            return
          }
          const projects = await projectCatalog()
          const project = projects.find((candidate) => candidate.id === projectId)
          if (!project) {
            writeJSON(response, 404, { error: `Unknown project: ${projectId}` })
            return
          }
          // Never accept a caller-supplied path here. Identity inspection is limited to a path that
          // the daemon itself already admitted into the canonical Project catalog.
          const identity = project.kind === "git" ? await projectIdentity(project.path) : null
          writeJSON(response, 200, { projectId: project.id, identity })
          return
        }
        if (request.method === "GET" && requestURL.pathname === "/v1/project-outcome") {
          const projectId = requestURL.searchParams.get("projectId")?.trim() || ""
          if (!projectId) {
            writeJSON(response, 400, { error: "A projectId is required" })
            return
          }
          const projects = await projectCatalog()
          const project = projects.find((candidate) => candidate.id === projectId)
          if (!project) {
            writeJSON(response, 404, { error: `Unknown project: ${projectId}` })
            return
          }
          // Outcome inspection has the same Project-scoped boundary as identity inspection: a caller
          // chooses only a catalog id, never a filesystem path. Returned file names stay repo-relative.
          const outcome = project.kind === "git" ? await projectOutcome(project.path) : null
          writeJSON(response, 200, { projectId: project.id, outcome })
          return
        }
        if (request.method === "GET" && requestURL.pathname === "/v1/tasks") {
          writeJSON(response, 200, { tasks: await taskStore.list() })
          return
        }
        if (request.method === "POST" && requestURL.pathname === "/v1/tasks") {
          const body = await readJSONBody(request)
          const projects = await projectCatalog()
          const project = projects.find((candidate) => candidate.id === body.projectId)
          if (!project) {
            writeJSON(response, 404, { error: `Unknown project: ${body.projectId ?? "missing"}` })
            return
          }
          const agentID = typeof body.agentId === "string" ? body.agentId : ""
          if (!agentID || !daemon.registry.host(agentID)) {
            writeJSON(response, 404, { error: `Unknown agent: ${agentID || "missing"}` })
            return
          }
          const prompt = typeof body.prompt === "string" ? body.prompt.trim() : ""
          if (!prompt) {
            writeJSON(response, 400, { error: "A task prompt is required" })
            return
          }
          const model = normalizeTaskModel(body.model)
          writeJSON(response, 201, await taskStore.create({ project, agentId: agentID, prompt, model }))
          return
        }
        if (request.method === "POST" && worktreeMatch) {
          const taskID = decodeURIComponent(worktreeMatch[1])
          const task = await taskStore.get(taskID)
          if (!task) {
            writeJSON(response, 404, { error: `Unknown task: ${taskID}` })
            return
          }
          const workspace = await worktreeManager.prepare(task)
          try {
            const updated = await taskStore.setWorkspace(taskID, workspace)
            writeJSON(response, 200, updated)
          } catch (error) {
            await worktreeManager.rollback(workspace)
            throw error
          }
          return
        }
        const allow = worktreeMatch ? "POST, OPTIONS" : requestURL.pathname === "/v1/tasks" ? "GET, POST, OPTIONS" : "GET, OPTIONS"
        response.writeHead(405, { Allow: allow })
        response.end()
      } catch (error) {
        writeJSON(response, 500, { error: error instanceof Error ? error.message : String(error) })
      }
      return
    }

    const requestedBackend = typeof request.headers["x-harness-backend"] === "string"
      ? request.headers["x-harness-backend"].trim()
      : ""
    let route = agentScopedRequest(request)
    if (!route) {
      const matching = requestedBackend && daemon.snapshot().agents.find((agent) => agent.backend === requestedBackend)
      if (matching && matching.id !== primaryAgentID) {
        route = { agentID: matching.id, path: requestURL.pathname, search: requestURL.search }
      } else {
        bridgeServer.emit("request", request, response)
        return
      }
    }
    route = routedAgentForBackend(daemon, route, requestedBackend)

    const optionalPayload = unsupportedOptionalRead(daemon, route, request.method)
    if (optionalPayload !== undefined) {
      if (!authenticateMachineRequest(request, response, config)) return
      writeJSON(response, 200, optionalPayload)
      return
    }

    if (route.agentID === primaryAgentID) {
      request.url = `${route.path}${route.search}`
      bridgeServer.emit("request", request, response)
      return
    }

    applyCorsHeaders(request, response, config)
    if (request.method === "OPTIONS") {
      response.writeHead(allowedOrigin(request, config) ? 204 : 403)
      response.end()
      return
    }
    if (!matchesCredentials(request, config)) {
      response.writeHead(401, { "WWW-Authenticate": 'Basic realm="Harness Remote Daemon"' })
      response.end()
      return
    }

    const entry = daemon.hostEntry(route.agentID)
    if (!entry) {
      writeJSON(response, 404, { error: `Unknown agent: ${route.agentID}` })
      return
    }
    if (entry.kind === "http") {
      const readiness = await ensureManagedHttpAvailable(daemon, entry, route.agentID)
      if (!readiness.ok) {
        const detail = readiness.error instanceof Error ? `: ${readiness.error.message}` : ""
        writeJSON(response, 503, { error: `Agent ${route.agentID} is unavailable${detail}` })
        return
      }
    }

    if (entry.kind === "acp") {
      const scopedServer = acpBridgeServer?.(route.agentID)
      if (!scopedServer) {
        writeJSON(response, 409, { error: `Agent ${route.agentID} is not routable through the machine daemon` })
        return
      }
      request.url = `${route.path}${route.search}`
      scopedServer.emit("request", request, response)
      return
    }

    // Phone notifications need every directory; OpenCode answers for one per call.
    const everyDirectory = request.method === "GET" && new URLSearchParams(route.search).get("all") === "1"
    if (everyDirectory && (route.path === "/permission" || route.path === "/question") && entry.host.pendingRequests) {
      try {
        writeJSON(response, 200, await entry.host.pendingRequests(route.path.slice(1)))
      } catch (error) {
        writeJSON(response, 502, { error: error instanceof Error ? error.message : String(error) })
      }
      return
    }
    // Without a live event stream this falls through to OpenCode's own single-directory map.
    const statuses = everyDirectory && route.path === "/session/status" ? entry.host.sessionStatuses?.() : undefined
    if (statuses) {
      writeJSON(response, 200, statuses)
      return
    }

    if (request.method === "GET" && STREAMING_PATHS.has(route.path)) {
      const key = `${route.agentID}:${route.path}${route.search}`
      let fanout = eventFanouts.get(key)
      if (!fanout || fanout.closed) {
        const created = new ManagedEventFanout({
          host: entry.host,
          path: `${route.path}${route.search}`,
          ensureAvailable: () => ensureManagedHttpAvailable(daemon, entry, route.agentID),
          idleCloseMs: eventFanoutIdleCloseMs,
          onIdleClose: () => {
            if (eventFanouts.get(key) === created) eventFanouts.delete(key)
          }
        })
        fanout = created
        eventFanouts.set(key, fanout)
      }
      fanout.subscribe(request, response)
      return
    }

    try {
      await proxyRequest({ request, response, route, host: entry.host })
    } catch (error) {
      if (!response.headersSent) writeJSON(response, 502, { error: error instanceof Error ? error.message : String(error) })
      else response.destroy(error instanceof Error ? error : undefined)
    }
  }))

  server.on("close", () => {
    for (const fanout of eventFanouts.values()) fanout.close()
    eventFanouts.clear()
  })
  return server
}
