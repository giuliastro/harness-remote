import type { BackendKind } from "../src/types.js"

export const IPC_CHANNELS = Object.freeze({
  replaceProfiles: "desktop:profiles:replace",
  request: "desktop:request",
  subscribeEvents: "desktop:events:subscribe",
  unsubscribeEvents: "desktop:events:unsubscribe",
  getLocalRuntime: "desktop:runtime:local:get",
  retryLocalRuntime: "desktop:runtime:local:retry",
  probeMachineConfiguration: "desktop:machine-configuration:probe",
  getProjectRoots: "desktop:project-roots:get",
  chooseProjectFolder: "desktop:project-roots:choose",
  setProjectRoots: "desktop:project-roots:set",
  getNetworkSettings: "desktop:network:get",
  setNetworkSettings: "desktop:network:set",
  checkForUpdate: "desktop:update:check",
  openUpdate: "desktop:update:open",
  notifyAttention: "desktop:attention:notify",
  attentionActivated: "desktop:attention:activated",
  event: "desktop:events:event"
})

export type DesktopProfileSyncResult = {
  revision: number
  acceptedProfileIDs: string[]
  changedProfileIDs: string[]
  removedProfileIDs: string[]
  unchangedProfileIDs: string[]
}

export type DesktopLocalRuntimeMachine = {
  profileId: string
  host: string
  port: number
  pid: number | null
}

export type DesktopLocalRuntimeState =
  | { status: "starting" }
  | { status: "ready"; machine: DesktopLocalRuntimeMachine }
  | { status: "unavailable"; error: string }

export type DesktopProjectRootsState = { roots: string[]; environmentOverride: string | null }
export type DesktopProjectFolderChoice = { path: string | null; error?: string }
export type DesktopProjectRootsUpdate = DesktopProjectRootsState & { cancelled: boolean; error?: string }

export type DesktopNetworkSettingsState = { lanPairing: boolean }
export type DesktopNetworkSettingsUpdate = DesktopNetworkSettingsState & { cancelled: boolean; error?: string }
export type DesktopUpdateStatus =
  | { status: "current"; currentVersion: string }
  | { status: "available"; currentVersion: string; latestVersion: string; releaseUrl: string }
  | { status: "error"; currentVersion: string }

export type DesktopAttentionTarget = {
  machineID: string
  agentID: string
  sessionID: string
}

export type DesktopAttentionNotification = {
  title: string
  body: string
  overlayDescription: string
  target: DesktopAttentionTarget
}

function boundedText(value: unknown, maxLength: number): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= maxLength
    && !/[\u0000-\u001f\u007f]/.test(value)
}

function boundedNotificationBody(value: unknown, maxLength: number): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= maxLength
    && !/[\u0000-\u0009\u000b-\u001f\u007f]/.test(value)
}

/** Attention notifications cross the renderer/main-process boundary and their target is later echoed
 * back on click, so validate both presentation text and Native Session identity before displaying.
 * The body alone may contain line feeds because its product copy is intentionally multi-line. */
export function parseDesktopAttentionNotification(value: unknown): DesktopAttentionNotification | null {
  if (!value || typeof value !== "object") return null
  const candidate = value as Partial<DesktopAttentionNotification>
  if (!boundedText(candidate.title, 120)
    || !boundedNotificationBody(candidate.body, 1000)
    || !boundedText(candidate.overlayDescription, 240)
    || !candidate.target
    || typeof candidate.target !== "object") return null
  const target = candidate.target as Partial<DesktopAttentionTarget>
  if (!boundedText(target.machineID, 240)
    || !boundedText(target.agentID, 240)
    || !boundedText(target.sessionID, 512)) return null
  return {
    title: candidate.title,
    body: candidate.body,
    overlayDescription: candidate.overlayDescription,
    target: {
      machineID: target.machineID,
      agentID: target.agentID,
      sessionID: target.sessionID
    }
  }
}

export type DesktopProfile = {
  id: string
  backend: BackendKind
  host: string
  port: number
  username: string
  password: string
  agentId?: string
}

/** What the renderer sends. It never holds a saved password, so `password` is present only when the
 *  user just typed one; main fills the rest from the saved profile for the same endpoint. */
export type DesktopProfileInput = Omit<DesktopProfile, "password"> & { password?: string }

export type DesktopRequestMethod = "GET" | "POST" | "PATCH" | "DELETE"

export type DesktopRequestRoute = {
  backend: BackendKind
  agentId?: string
}

export type DesktopRequest = {
  path: string
  method?: DesktopRequestMethod
  body?: unknown
  readTimeout?: number
  /** Harness routing within an already-approved machine endpoint. */
  route?: DesktopRequestRoute
}

export type DesktopResponse = {
  status: number
  data: unknown
  headers: Record<string, string>
}

export type DesktopTransportError = {
  code:
    | "invalid-payload"
    | "unknown-profile"
    | "invalid-path"
    | "invalid-profile"
    | "timeout"
    | "connection"
    | "redirect"
    | "response-too-large"
    | "http"
    | "internal"
  message: string
  status?: number
}

export type DesktopRequestResult =
  | { ok: true; response: DesktopResponse }
  | { ok: false; error: DesktopTransportError }

export type DesktopEventSubscriptionOptions = {
  scope: "global" | "project"
  directory?: string
  /** Optional TaskDesk route within the already approved machine profile. */
  backend?: BackendKind
  agentId?: string
}

export type DesktopEvent = {
  name: string
  raw: string
  data: unknown
}

export type DesktopEventStatus =
  | { type: "connected" }
  | { type: "reconnecting"; delayMs: number }
  | { type: "connection-error"; error: string }
  | { type: "parse-error"; data: string }
  | { type: "closed" }

export type DesktopEventMessage =
  | { subscriptionId: string; kind: "event"; event: DesktopEvent }
  | { subscriptionId: string; kind: "status"; status: DesktopEventStatus }

export type DesktopSubscribeResult = { subscriptionId: string }
