import { Capacitor, CapacitorHttp } from "@capacitor/core"
import { cancelCompletionAudio } from "./completion-audio"
import { desktopRequestResult, isDesktopPlatform } from "./desktopBridge"
import type { NativeSessionSurfaceTarget } from "./native-session-discovery"
import { authHeader, baseUrl, hasCredentials, routingHeaders } from "./serverConfig"

export type NativeSessionStopStatus = "accepted" | "pending" | "uncertain"

function requestID(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID()
  return `stop-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

function parseStatus(data: unknown, httpStatus: number): NativeSessionStopStatus {
  if (data && typeof data === "object" && "status" in data) {
    const value = data.status
    if (value === "accepted" || value === "pending" || value === "uncertain") return value
  }
  // The daemon sends 202 only for an unconfirmed Stop, so losing its body must not read as accepted.
  return httpStatus === 202 ? "uncertain" : "accepted"
}

function errorDetail(body: unknown, status: number): string {
  if (typeof body === "string") {
    try { return errorDetail(JSON.parse(body), status) }
    catch { return body || `HTTP ${status}` }
  }
  if (body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string") {
    return (body as { error: string }).error
  }
  return `HTTP ${status}`
}

/**
 * Request cancellation of the current turn in the exact native Session.
 *
 * Every call carries a new client request id: the daemon answers a repeated id from its ledger
 * without calling the agent, and Stop is safe to repeat. `operationToken` identifies the user turn
 * being stopped. Accepted means the native cancellation primitive accepted the request; the UI still
 * reconciles the real Session status instead of inventing a terminal state.
 */
export async function stopNativeSession(
  target: NativeSessionSurfaceTarget,
  operationToken: string
): Promise<{ status: NativeSessionStopStatus; clientRequestId: string }> {
  const token = operationToken.trim()
  if (!token) throw new Error("Cannot stop this Session without an active turn identity")
  // Before the request: a status read can see the turn idle while the Stop is still in flight.
  cancelCompletionAudio(target.sessionID)

  const clientRequestId = requestID()
  const path = `/session/${encodeURIComponent(target.sessionID)}/stop`
  const body = {
    clientRequestId,
    directory: target.directory,
    operationToken: token
  }

  let status: NativeSessionStopStatus
  if (isDesktopPlatform()) {
    const result = await desktopRequestResult(target.config, { path, method: "POST", body })
    if (!result.ok) throw new Error(result.error.message)
    status = parseStatus(result.response.data, result.response.status)
  } else {
    const headers: Record<string, string> = {
      Accept: "application/json",
      "Content-Type": "application/json",
      ...routingHeaders(target.config, { preflight: !Capacitor.isNativePlatform() })
    }
    if (hasCredentials(target.config)) headers.Authorization = authHeader(target.config)
    const url = `${baseUrl(target.config)}${path}`

    if (Capacitor.isNativePlatform()) {
      let response
      try {
        response = await CapacitorHttp.request({
          url,
          method: "POST",
          headers,
          data: body,
          connectTimeout: 12_000,
          readTimeout: 30_000
        })
      } catch {
        throw new Error(`Cannot reach ${target.config.host}:${target.config.port}. Stop delivery status is unknown; tap Stop again if the agent is still running.`)
      }
      if (response.status >= 400) throw new Error(errorDetail(response.data, response.status))
      status = parseStatus(response.data, response.status)
    } else {
      let response: Response
      try {
        response = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) })
      } catch {
        throw new Error(`Cannot reach ${target.config.host}:${target.config.port}. Stop delivery status is unknown; tap Stop again if the agent is still running.`)
      }
      let data: unknown = undefined
      try {
        const raw = await response.text()
        data = raw ? JSON.parse(raw) : undefined
      } catch {}
      if (!response.ok) throw new Error(errorDetail(data, response.status))
      status = parseStatus(data, response.status)
    }
  }

  return { status, clientRequestId }
}
