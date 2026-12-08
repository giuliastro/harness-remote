import http from "node:http"
import { writeSSEChunk } from "./http-policy.js"

const DEFAULT_RECONNECT_MIN_MS = 500
const DEFAULT_RECONNECT_MAX_MS = 10_000
const DEFAULT_HEARTBEAT_MS = 10_000
const DEFAULT_IDLE_CLOSE_MS = 5_000

function internalAuthorization(host) {
  if (!host.username && !host.password) return undefined
  return `Basic ${Buffer.from(`${host.username ?? ""}:${host.password ?? ""}`).toString("base64")}`
}

/**
 * Fan one long-lived managed-agent SSE connection out to any number of app clients.
 *
 * OpenCode attaches one GlobalBus listener per `/global/event` subscriber. Android background /
 * foreground transitions and short network losses used to tear down and recreate the upstream
 * subscription for every phone reconnect. Keeping the upstream connection daemon-owned means a
 * client reconnect changes only the downstream set; it cannot multiply OpenCode listeners. When
 * the last client leaves, the fanout stays open for a short grace period so a brief reconnect
 * reuses the same upstream, then it closes itself (releasing the upstream connection, heartbeat
 * and reconnect timers) instead of living until daemon shutdown.
 */
export class ManagedEventFanout {
  constructor({
    host,
    path,
    ensureAvailable,
    requestImpl = http.request,
    reconnectMinMs = DEFAULT_RECONNECT_MIN_MS,
    reconnectMaxMs = DEFAULT_RECONNECT_MAX_MS,
    heartbeatMs = DEFAULT_HEARTBEAT_MS,
    idleCloseMs = DEFAULT_IDLE_CLOSE_MS,
    onIdleClose
  }) {
    this.host = host
    this.path = path
    this.ensureAvailable = ensureAvailable
    this.requestImpl = requestImpl
    this.reconnectMinMs = reconnectMinMs
    this.reconnectMaxMs = reconnectMaxMs
    this.heartbeatMs = heartbeatMs
    this.idleCloseMs = idleCloseMs
    this.onIdleClose = onIdleClose
    this.clients = new Set()
    this.upstreamRequest = undefined
    this.upstreamResponse = undefined
    this.reconnectTimer = undefined
    this.idleCloseTimer = undefined
    this.connecting = false
    this.closed = false
    this.everStarted = false
    this.reconnectAttempt = 0
    this.reconnects = 0
    this.lastConnectedAt = null
    this.lastDisconnectedAt = null
    this.lastError = null
    this.heartbeat = setInterval(() => this.#broadcast(": daemon ping\n\n"), heartbeatMs)
    this.heartbeat.unref?.()
  }

  subscribe(request, response) {
    if (this.closed) throw new Error("Managed event fanout is closed")
    clearTimeout(this.idleCloseTimer)
    this.idleCloseTimer = undefined
    try {
      response.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive"
      })
    } catch (error) {
      // The idle timer was just cleared; without rescheduling, a fanout whose only subscribe
      // failed here would leak (heartbeat + router map entry) with no client and no way out.
      this.#scheduleIdleClose()
      throw error
    }
    writeSSEChunk(response, ": connected through Harness daemon\n\n")
    const client = { request, response }
    this.clients.add(client)
    this.everStarted = true

    let removed = false
    const remove = () => {
      if (removed) return
      removed = true
      this.#detachClient(client)
      request.off("aborted", remove)
      response.off("close", remove)
    }
    // IncomingMessage `close` can describe completion of the request body rather than the lifetime
    // of the streaming response. The downstream SSE is owned until the client aborts or the response
    // itself closes.
    request.once("aborted", remove)
    response.once("close", remove)

    // The router awaits readiness before subscribing, so a client that went away during that
    // await has already emitted its close before these listeners existed. Detach instead of
    // starting an upstream nobody is listening to; remove() schedules the idle close.
    if (response.destroyed || response.writableEnded) {
      remove()
      return remove
    }
    this.#ensureUpstream()
    return remove
  }

  diagnostics() {
    return {
      path: this.path,
      downstreamClients: this.clients.size,
      upstreamStreams: this.upstreamRequest ? 1 : 0,
      connecting: this.connecting,
      closed: this.closed,
      idleCloseScheduled: Boolean(this.idleCloseTimer),
      reconnectScheduled: Boolean(this.reconnectTimer),
      reconnects: this.reconnects,
      lastConnectedAt: this.lastConnectedAt,
      lastDisconnectedAt: this.lastDisconnectedAt,
      lastError: this.lastError
    }
  }

  close() {
    if (this.closed) return
    this.closed = true
    clearInterval(this.heartbeat)
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = undefined
    clearTimeout(this.idleCloseTimer)
    this.idleCloseTimer = undefined
    this.upstreamResponse?.destroy()
    this.upstreamRequest?.destroy()
    this.upstreamResponse = undefined
    this.upstreamRequest = undefined
    for (const client of this.clients) client.response.destroy()
    this.clients.clear()
  }

  #broadcast(chunk) {
    for (const client of [...this.clients]) {
      if (client.response.destroyed || client.response.writableEnded) {
        this.#detachClient(client)
        continue
      }
      // A client that stops draining is destroyed inside writeSSEChunk; detach it here as well
      // because the close event may not arrive (or may arrive after later broadcasts).
      if (!writeSSEChunk(client.response, chunk)) this.#detachClient(client)
    }
  }

  #detachClient(client) {
    if (!this.clients.delete(client)) return
    if (this.clients.size === 0) this.#scheduleIdleClose()
  }

  #scheduleIdleClose() {
    if (this.closed || this.idleCloseTimer || this.clients.size > 0) return
    this.idleCloseTimer = setTimeout(() => {
      this.idleCloseTimer = undefined
      if (this.closed || this.clients.size > 0) return
      // Drop the owner's map entry first; close() must run even if that callback throws.
      try {
        this.onIdleClose?.()
      } finally {
        this.close()
      }
    }, this.idleCloseMs)
    this.idleCloseTimer.unref?.()
  }

  async #ensureUpstream() {
    if (this.closed || this.connecting || this.upstreamRequest || this.reconnectTimer || !this.everStarted || this.clients.size === 0) return
    this.connecting = true
    try {
      const availability = await this.ensureAvailable?.()
      if (availability && availability.ok === false) {
        throw availability.error ?? new Error("Managed agent is unavailable")
      }
      if (this.closed || this.clients.size === 0) return
      this.#openUpstream()
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error)
      this.#scheduleReconnect()
    } finally {
      this.connecting = false
    }
  }

  #openUpstream() {
    const authorization = internalAuthorization(this.host)
    const upstream = this.requestImpl({
      host: this.host.readinessHost ?? this.host.host ?? "127.0.0.1",
      port: this.host.port,
      method: "GET",
      path: this.path,
      headers: {
        Accept: "text/event-stream",
        ...(authorization ? { Authorization: authorization } : {})
      }
    }, (incoming) => {
      if (incoming.statusCode !== 200) {
        incoming.resume?.()
        this.#upstreamEnded(new Error(`Managed event stream returned HTTP ${incoming.statusCode ?? "unknown"}`))
        return
      }
      this.upstreamResponse = incoming
      this.reconnectAttempt = 0
      this.lastError = null
      this.lastConnectedAt = new Date().toISOString()
      incoming.on("data", (chunk) => this.#broadcast(chunk))
      incoming.once("end", () => this.#upstreamEnded(new Error("Managed event stream ended")))
      incoming.once("aborted", () => this.#upstreamEnded(new Error("Managed event stream was aborted")))
      incoming.once("error", (error) => this.#upstreamEnded(error))
    })
    this.upstreamRequest = upstream
    upstream.once("error", (error) => this.#upstreamEnded(error))
    upstream.end()
  }

  #upstreamEnded(error) {
    if (this.closed) return
    const hadConnection = Boolean(this.upstreamRequest || this.upstreamResponse)
    this.upstreamResponse?.destroy()
    this.upstreamRequest?.destroy()
    this.upstreamResponse = undefined
    this.upstreamRequest = undefined
    this.lastDisconnectedAt = new Date().toISOString()
    this.lastError = error instanceof Error ? error.message : String(error)
    if (hadConnection) this.reconnects += 1
    this.#scheduleReconnect()
  }

  #scheduleReconnect() {
    if (this.closed || this.reconnectTimer || !this.everStarted || this.clients.size === 0) return
    const delay = Math.min(this.reconnectMaxMs, this.reconnectMinMs * 2 ** this.reconnectAttempt)
    this.reconnectAttempt += 1
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      this.#ensureUpstream()
    }, delay)
    this.reconnectTimer.unref?.()
  }
}