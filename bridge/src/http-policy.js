import { timingSafeEqual } from "node:crypto"

/**
 * Browsers serialize an origin without a trailing slash, while copying an origin from the address
 * bar commonly leaves one behind. Keep CORS matching origin-based but forgive that harmless URL
 * spelling difference (and surrounding whitespace).
 */
export function normalizeCorsOrigin(value) {
  if (typeof value !== "string") return value
  const candidate = value.trim()
  if (!candidate) return candidate
  try {
    const url = new URL(candidate)
    if (url.protocol !== "http:" && url.protocol !== "https:") return candidate
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return candidate
    return url.origin
  } catch {
    return candidate
  }
}

/** Returns the request origin when it is explicitly allowed by --cors. */
export function allowedOrigin(request, config) {
  const origin = request.headers.origin
  if (!origin || !config.corsOrigins?.length) return undefined
  const normalizedOrigin = normalizeCorsOrigin(origin)
  return config.corsOrigins.some((candidate) => normalizeCorsOrigin(candidate) === normalizedOrigin) ? origin : undefined
}

/**
 * Credentialed CORS forbids a wildcard origin, so each allowed origin is echoed
 * back individually and responses are marked as origin-dependent for caches.
 */
export function applyCorsHeaders(request, response, config) {
  if (!config.corsOrigins?.length) return
  response.setHeader("Vary", "Origin")
  const origin = allowedOrigin(request, config)
  if (!origin) return
  response.setHeader("Access-Control-Allow-Origin", origin)
  response.setHeader("Access-Control-Allow-Credentials", "true")
  response.setHeader("Access-Control-Allow-Headers", "authorization, content-type, x-harness-backend")
  response.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS")
  response.setHeader("Access-Control-Expose-Headers", "x-next-cursor, x-has-more, x-session-model")
  // Chromium's Private Network Access preflight is sent when this public PWA
  // connects to a local daemon/bridge (for example github.io -> localhost).
  if (request.headers["access-control-request-private-network"] === "true") {
    response.setHeader("Access-Control-Allow-Private-Network", "true")
  }
}

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "::1", "localhost"])

function isLoopbackHostname(hostname) {
  return LOOPBACK_HOSTNAMES.has(hostname.replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "").toLowerCase())
}

function hasLoopbackHost(request) {
  const host = request.headers?.host
  if (typeof host !== "string" || !host || /[\s@/?#\\]/.test(host)) return false
  try {
    // URL parsing drops the port and canonicalizes the name (case, 127.1, 0x7f000001).
    return isLoopbackHostname(new URL(`http://${host}`).hostname)
  } catch {
    return false
  }
}

function hasLoopbackOrigin(request, config) {
  const origin = request.headers?.origin
  if (!origin) return true
  // An origin the operator explicitly trusted with --cors stays trusted; any other
  // cross-origin browser page (including a rebound one) is not loopback.
  if (allowedOrigin(request, config)) return true
  try {
    return isLoopbackHostname(new URL(origin).hostname)
  } catch {
    return false
  }
}

export function matchesCredentials(request, config) {
  // No-auth mode is only reachable on a loopback bind (parseConfig requires
  // credentials beyond loopback), so the caller itself must look local. A
  // DNS-rebinding page arrives same-origin with a non-loopback Host, and a
  // cross-origin page aiming at 127.0.0.1 carries its own Origin; browsers
  // cannot forge either header. Authenticated mode is left untouched, so the
  // launcher/daemon path (LAN binds, phone clients) is unaffected.
  if (!config.username) return hasLoopbackHost(request) && hasLoopbackOrigin(request, config)
  const header = request.headers.authorization
  if (!header?.startsWith("Basic ")) return false
  const expected = Buffer.from(`${config.username}:${config.password}`)
  const received = Buffer.from(header.slice("Basic ".length), "base64")
  return received.length === expected.length && timingSafeEqual(received, expected)
}

export function authenticateDaemonRequest(request, response, config) {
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

export function writeJSON(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" })
  response.end(JSON.stringify(body))
}

/**
 * An SSE client that fell asleep holds its socket open while the agent keeps streaming. Once the
 * kernel buffers fill, `response.write()` only queues in memory, so ignoring backpressure lets one
 * sleeping phone grow the daemon without bound for the rest of a turn. Such a client is destroyed
 * (its queued bytes are dropped, which `end()` would not do) and reconnects and resyncs from the
 * transcript. `writableLength` is absent on test doubles; treat that as fully drained.
 *
 * Bytes alone cannot tell "stopped draining" from "slower than loopback": the managed fanout and
 * the agent multiplex forward OpenCode's raw ~64KB chunks, so one multi-MB event (an image data
 * URL in `message.part.updated`) arrives as a burst that a phone on Wi-Fi drains over seconds.
 * So the soft bound only starts a clock: a client is destroyed when its backlog has stayed above
 * MAX_SSE_BUFFERED_BYTES without fully draining for SSE_STALL_MS, or at once when the backlog
 * passes MAX_SSE_HARD_BUFFERED_BYTES, the absolute memory ceiling per client.
 */
export const MAX_SSE_BUFFERED_BYTES = 1_048_576
export const MAX_SSE_HARD_BUFFERED_BYTES = 32 * 1_048_576
export const SSE_STALL_MS = 30_000

const sseBacklogState = new WeakMap()

function destroySSE(response) {
  try { response.destroy?.() } catch { /* already gone */ }
  return false
}

export function writeSSEChunk(response, chunk, { now = Date.now() } = {}) {
  if (response.destroyed || response.writableEnded) return false
  const backlog = response.writableLength ?? 0
  let state = sseBacklogState.get(response)
  if (backlog > MAX_SSE_BUFFERED_BYTES) {
    if (!state) {
      state = { stalledSince: undefined, listening: false }
      sseBacklogState.set(response, state)
    }
    state.stalledSince ??= now
    if (!state.listening && typeof response.once === "function") {
      // 'drain' means the backlog emptied: the client is alive, so its clock starts over.
      state.listening = true
      response.once("drain", () => {
        state.listening = false
        state.stalledSince = undefined
      })
    }
    if (backlog > MAX_SSE_HARD_BUFFERED_BYTES || now - state.stalledSince >= SSE_STALL_MS) return destroySSE(response)
  } else if (state) {
    state.stalledSince = undefined
  }
  try {
    response.write(chunk)
  } catch {
    return destroySSE(response)
  }
  return true
}

/**
 * Request handlers are async and `http.Server` ignores their promise, so any throw (a malformed
 * percent-escape in `decodeURIComponent`, an unparsable Host header, a store failure) would become an
 * unhandled rejection and terminate the daemon. Contain it to the one request instead.
 */
export function guardRequestHandler(handler) {
  return async (request, response) => {
    try {
      await handler(request, response)
    } catch (error) {
      if (response.headersSent || response.writableEnded) {
        response.destroy()
        return
      }
      if (error instanceof URIError || (error instanceof TypeError && error.code === "ERR_INVALID_URL")) {
        writeJSON(response, 400, { error: "Malformed request URL" })
        return
      }
      process.stderr.write(`[bridge] unhandled request error: ${error instanceof Error ? error.stack : String(error)}\n`)
      writeJSON(response, 500, { error: "Internal server error" })
    }
  }
}
