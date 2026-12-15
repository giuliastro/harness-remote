import type {
  DesktopAttentionNotification,
  DesktopAttentionTarget,
  DesktopCompletionNotification,
  DesktopEvent,
  DesktopEventStatus,
  DesktopEventSubscriptionOptions,
  DesktopLocalRuntimeState,
  DesktopMenuCommand,
  DesktopMenuTemplate,
  DesktopNetworkSettingsState,
  DesktopNetworkSettingsUpdate,
  DesktopProfileInput,
  DesktopProfileSyncResult,
  DesktopProjectFolderChoice,
  DesktopProjectRootsState,
  DesktopProjectRootsUpdate,
  DesktopRequest,
  DesktopRequestResult,
  DesktopResponse,
  DesktopUpdateStatus
} from "../electron/ipc-contract"
import { loadLanguage } from "./appPreferences"
import { createTranslator } from "./i18n"
import { normalizeServerConfig } from "./serverConfig"
import { MachineHttpError } from "./machine-request-error"
import type { ServerConfig } from "./types"
import { isSavedPasswordMarker } from "./workspaceMachines"

export type DesktopPlatform = { isDesktop: true; os: string; usesNativeMenu?: boolean }
export type DesktopBridgeAPI = {
  readonly platform: Readonly<{ readonly isDesktop: true; readonly os: string; readonly usesNativeMenu?: boolean }>
  replaceProfiles(profiles: DesktopProfileInput[], revision: number): Promise<DesktopProfileSyncResult>
  request(profileId: string, request: DesktopRequest): Promise<DesktopRequestResult>
  getLocalRuntimeState(): Promise<DesktopLocalRuntimeState>
  retryLocalRuntime(): Promise<DesktopLocalRuntimeState>
  probeMachineConfiguration(profile: DesktopProfileInput, path: "/v1/machine" | "/v1/projects", language?: string): Promise<DesktopRequestResult>
  getProjectRoots(): Promise<DesktopProjectRootsState>
  chooseProjectFolder(language?: string): Promise<DesktopProjectFolderChoice>
  setProjectRoots(roots: string[], language?: string): Promise<DesktopProjectRootsUpdate>
  getNetworkSettings(): Promise<DesktopNetworkSettingsState>
  setNetworkSettings(lanPairing: boolean, language?: string): Promise<DesktopNetworkSettingsUpdate>
  checkForUpdate(force?: boolean): Promise<DesktopUpdateStatus>
  openUpdate(): Promise<boolean>
  subscribeEvents(
    profileId: string,
    options: DesktopEventSubscriptionOptions,
    onEvent: (event: DesktopEvent) => void,
    onStatus?: (status: DesktopEventStatus) => void
  ): Promise<string>
  unsubscribeEvents(subscriptionId: string): Promise<void>
  notifyCompletion(notification: DesktopCompletionNotification): Promise<void>
  notifyAttention(notification: DesktopAttentionNotification): Promise<void>
  onAttentionActivated(callback: (target: DesktopAttentionTarget) => void): () => void
  onMenuCommand(callback: (command: DesktopMenuCommand) => void): () => void
  setApplicationMenu(template: DesktopMenuTemplate): Promise<boolean>
}
declare global {
  interface Window {
    readonly harnessDesktop?: DesktopBridgeAPI
  }
}

// Acknowledged entries never carry a password: the renderer must not keep one after main has it.
const acknowledgedProfiles: DesktopProfileInput[] = []
let acknowledgedRevision = 0
let pendingProfiles: DesktopProfileInput[] | undefined
let synchronization: Promise<DesktopProfileSyncResult> | undefined
let synchronizationError: Error | undefined
let nextRevision = 0
let hasSynchronized = false
let localRuntime: DesktopLocalRuntimeState | null = null

export type DesktopSubscription = { close(): void }

function bridge(): Window["harnessDesktop"] | undefined {
  return typeof window !== "undefined" ? window.harnessDesktop : undefined
}

function emptySyncResult(): DesktopProfileSyncResult {
  return {
    revision: acknowledgedRevision,
    acceptedProfileIDs: acknowledgedProfiles.map((profile) => profile.id),
    changedProfileIDs: [],
    removedProfileIDs: [],
    unchangedProfileIDs: acknowledgedProfiles.map((profile) => profile.id)
  }
}

function sameProfile(left: DesktopProfileInput, right: DesktopProfileInput): boolean {
  return left.id === right.id
    && left.backend === right.backend
    && left.host === right.host
    && left.port === right.port
    && left.username === right.username
    && left.password === right.password
    && left.agentId === right.agentId
}

function sameSnapshot(left: DesktopProfileInput[], right: DesktopProfileInput[]): boolean {
  return left.length === right.length && left.every((profile, index) => sameProfile(profile, right[index]))
}

function sameLocalRuntimeState(left: DesktopLocalRuntimeState | null, right: DesktopLocalRuntimeState): boolean {
  if (!left || left.status !== right.status) return false
  if (left.status === "starting" && right.status === "starting") return true
  if (left.status === "unavailable" && right.status === "unavailable") return left.error === right.error
  if (left.status !== "ready" || right.status !== "ready") return false
  return left.machine.profileId === right.machine.profileId
    && left.machine.host === right.machine.host
    && left.machine.port === right.machine.port
    && left.machine.pid === right.machine.pid
}

function rememberLocalRuntimeState(next: DesktopLocalRuntimeState): DesktopLocalRuntimeState {
  if (sameLocalRuntimeState(localRuntime, next)) return localRuntime!
  localRuntime = next
  return next
}

export type DesktopProfileSource = {
  id: string
  config: ServerConfig
}

/**
 * Electron authorizes machine endpoints, not individual harness routes. Keep one stable registry
 * entry per persistent WorkspaceMachine and pass backend/agentId separately with each request.
 * The desktop-owned local runtime never enters this payload: main owns that volatile profile.
 * A saved password is omitted (main already holds it); only one the user just typed is sent.
 */
export function toDesktopProfiles(profiles: readonly DesktopProfileSource[]): DesktopProfileInput[] {
  return profiles.flatMap((profile) => {
    if (localRuntime?.status === "ready" && profile.id === localRuntime.machine.profileId) return []
    const normalized = normalizeServerConfig({ ...profile.config, backend: "opencode", agentId: undefined })
    if (!normalized) return []
    return [{
      id: profile.id,
      backend: "opencode",
      host: normalized.host,
      port: normalized.port,
      username: normalized.username,
      ...(normalized.password && !isSavedPasswordMarker(normalized.password) ? { password: normalized.password } : {})
    }]
  })
}

export function desktopProfileSyncRevision(): number {
  return acknowledgedRevision
}

export function desktopProfileSyncError(): Error | undefined {
  return synchronizationError
}

export async function awaitDesktopProfileSync(): Promise<DesktopProfileSyncResult> {
  return synchronization ?? emptySyncResult()
}

async function drainSynchronization(): Promise<DesktopProfileSyncResult> {
  const api = bridge()
  if (!api) return emptySyncResult()
  let result = emptySyncResult()
  while (pendingProfiles !== undefined) {
    const payload = pendingProfiles
    pendingProfiles = undefined
    if (hasSynchronized && sameSnapshot(payload, acknowledgedProfiles)) {
      result = emptySyncResult()
      continue
    }
    const revision = ++nextRevision
    result = await api.replaceProfiles(payload, revision)
    acknowledgedProfiles.length = 0
    acknowledgedProfiles.push(...payload.map(({ password: _sent, ...profile }) => profile))
    acknowledgedRevision = result.revision
    hasSynchronized = true
    synchronizationError = undefined
  }
  return result
}

export function syncDesktopProfiles(profiles: readonly DesktopProfileSource[]): Promise<DesktopProfileSyncResult> {
  const api = bridge()
  if (!api) return Promise.resolve(emptySyncResult())
  const payload = toDesktopProfiles(profiles)
  if (hasSynchronized && sameSnapshot(payload, acknowledgedProfiles) && !synchronization) return Promise.resolve(emptySyncResult())
  pendingProfiles = payload
  if (!synchronization) {
    synchronization = drainSynchronization().catch((error: unknown) => {
      synchronizationError = error instanceof Error ? error : new Error("Desktop profile synchronization failed")
      throw synchronizationError
    }).finally(() => {
      synchronization = undefined
    })
  }
  return synchronization
}

/** True inside the Electron app, whatever the operating system. */
export function isDesktopShell(): boolean {
  return desktopPlatform() !== null
}

export function desktopPlatform(): DesktopPlatform | null {
  const value = bridge()?.platform
  return value?.isDesktop ? value : null
}

export function isDesktopPlatform(): boolean {
  return desktopPlatform() !== null
}

export function isAndroidPlatform(platform: string): boolean {
  return platform === "android"
}

export async function desktopLocalRuntimeState(): Promise<DesktopLocalRuntimeState | null> {
  const api = bridge()
  if (!api) return null
  return rememberLocalRuntimeState(await api.getLocalRuntimeState())
}

export async function retryDesktopLocalRuntime(): Promise<DesktopLocalRuntimeState | null> {
  const api = bridge()
  if (!api) return null
  return rememberLocalRuntimeState(await api.retryLocalRuntime())
}

/** `machineID` names the saved machine being edited, so main fills that machine's own saved password. */
export async function desktopConfigurationProbe(config: ServerConfig, path: "/v1/machine" | "/v1/projects", machineID?: string): Promise<DesktopRequestResult> {
  const api = bridge()
  if (!api) return { ok: false, error: { code: "connection", message: createTranslator(loadLanguage())("machine.connectionCheckFailed") } }
  const connection = normalizeServerConfig({ ...config, backend: "opencode", agentId: undefined })
  if (!connection) return { ok: false, error: { code: "invalid-profile", message: createTranslator(loadLanguage())("machine.connectionInvalid") } }
  // A saved password is not ours to send: omitted, main fills it for the same endpoint.
  const { password, ...endpoint } = connection
  return api.probeMachineConfiguration({
    ...endpoint,
    id: machineID ?? "desktop-configuration-probe",
    backend: "opencode",
    ...(password && !isSavedPasswordMarker(password) ? { password } : {})
  }, path, loadLanguage())
}

export async function desktopProjectRoots(): Promise<DesktopProjectRootsState | null> {
  return bridge()?.getProjectRoots() ?? null
}

export async function chooseDesktopProjectFolder(): Promise<string | null> {
  const api = bridge()
  if (!api) return null
  const t = createTranslator(loadLanguage())
  let result: DesktopProjectFolderChoice
  try { result = await api.chooseProjectFolder(loadLanguage()) }
  catch { throw new Error(t("machine.folderPickerError")) }
  if (result.error) throw new Error(result.error)
  return result.path
}

export async function setDesktopProjectRoots(roots: string[]): Promise<DesktopProjectRootsUpdate | null> {
  const api = bridge()
  if (!api) return null
  let result: DesktopProjectRootsUpdate
  try { result = await api.setProjectRoots(roots, loadLanguage()) }
  catch { throw new Error(createTranslator(loadLanguage())("settings.projectFoldersError")) }
  if (result.error) throw new Error(result.error)
  return result
}

export async function desktopNetworkSettings(): Promise<DesktopNetworkSettingsState | null> {
  return bridge()?.getNetworkSettings() ?? null
}

export async function desktopUpdateStatus(force = false): Promise<DesktopUpdateStatus | null> {
  return bridge()?.checkForUpdate(force) ?? null
}

export async function openDesktopUpdate(): Promise<boolean> {
  return bridge()?.openUpdate() ?? false
}

export async function setDesktopNetworkSettings(lanPairing: boolean): Promise<DesktopNetworkSettingsUpdate | null> {
  const api = bridge()
  if (!api) return null
  let result: DesktopNetworkSettingsUpdate
  try { result = await api.setNetworkSettings(lanPairing, loadLanguage()) }
  catch { throw new Error(createTranslator(loadLanguage())("machine.networkPairingError")) }
  if (result.error) throw new Error(result.error)
  return result
}

// The password is not part of the identity: the renderer holds none for saved machines, and the same
// host, port and username is the same server whatever credential a request carries.
function desktopMachineIdentity(config: Omit<ServerConfig, "password">): string | null {
  const normalized = normalizeServerConfig({ ...config, password: "", backend: "opencode", agentId: undefined })
  if (!normalized) return null
  return JSON.stringify([
    normalized.host,
    normalized.port,
    normalized.username
  ])
}

function localRuntimeProfileID(config: ServerConfig): string | null {
  if (localRuntime?.status !== "ready") return null
  const normalized = normalizeServerConfig({ ...config, backend: "opencode", agentId: undefined })
  if (!normalized) return null
  const machine = localRuntime.machine
  return normalized.host === machine.host && normalized.port === machine.port ? machine.profileId : null
}

/** Main routes by host, port and username alone, so two saved machines that share them are one profile. */
export function sameDesktopEndpoint(left: ServerConfig, right: ServerConfig): boolean {
  const identity = desktopMachineIdentity(left)
  return identity !== null && identity === desktopMachineIdentity(right)
}

export function desktopProfileID(config: ServerConfig): string | null {
  const runtimeID = localRuntimeProfileID(config)
  if (runtimeID) return runtimeID
  const identity = desktopMachineIdentity(config)
  if (!identity) return null
  return acknowledgedProfiles.find((candidate) => desktopMachineIdentity(candidate) === identity)?.id ?? null
}

export function notifyDesktopCompletion(notification: DesktopCompletionNotification): void {
  void bridge()?.notifyCompletion(notification).catch(() => undefined)
}

export function notifyDesktopAttention(notification: DesktopAttentionNotification): void {
  void bridge()?.notifyAttention(notification).catch(() => undefined)
}

export function subscribeDesktopAttentionActivation(callback: (target: DesktopAttentionTarget) => void): () => void {
  return bridge()?.onAttentionActivated(callback) ?? (() => undefined)
}

export function subscribeDesktopMenuCommands(callback: (command: DesktopMenuCommand) => void): () => void {
  return bridge()?.onMenuCommand(callback) ?? (() => undefined)
}

/** True only where the platform draws the menu itself, which today means macOS. Everywhere else,
 *  the browser, Windows and Linux, the app draws its own menu bar and binds its own accelerators. */
export function desktopUsesNativeMenu(): boolean {
  return desktopPlatform()?.usesNativeMenu === true
}

export function setDesktopApplicationMenu(template: DesktopMenuTemplate): void {
  void bridge()?.setApplicationMenu(template).catch(() => undefined)
}

export async function desktopRequestResult(config: ServerConfig, request: DesktopRequest): Promise<DesktopRequestResult> {
  const api = bridge()
  if (!api) return { ok: false, error: { code: "connection", message: "Desktop transport is unavailable" } }
  try {
    await awaitDesktopProfileSync()
  } catch {
    return { ok: false, error: { code: "internal", message: "Desktop profile synchronization failed" } }
  }
  const profileId = desktopProfileID(config)
  if (!profileId) return { ok: false, error: { code: "unknown-profile", message: "Unknown desktop server profile" } }
  return await api.request(profileId, {
    ...request,
    route: {
      backend: config.backend,
      ...(config.agentId?.trim() ? { agentId: config.agentId.trim() } : {})
    }
  })
}

export async function desktopRequest(config: ServerConfig, request: DesktopRequest): Promise<DesktopResponse> {
  const result = await desktopRequestResult(config, request)
  if (!result.ok) {
    if (result.error.code === "http") throw new MachineHttpError(result.error.message, result.error.status)
    throw new Error(result.error.message)
  }
  return result.response
}

export function createDesktopOpenCodeEventSubscription(options: {
  config: ServerConfig
  scope: "global" | "project"
  directory?: string
  onEvent: (event: DesktopEvent) => void
  onStatus?: (status: DesktopEventStatus) => void
}): DesktopSubscription {
  const api = bridge()
  let closed = false
  let subscriptionID: string | undefined
  void (async () => {
    if (!api) {
      options.onStatus?.({ type: "connection-error", error: "Desktop transport is unavailable" })
      return
    }
    try {
      await awaitDesktopProfileSync()
      const profileId = desktopProfileID(options.config)
      if (!profileId) throw new Error("Unknown desktop server profile")
      const id = await api.subscribeEvents(
        profileId,
        {
          scope: options.scope,
          directory: options.directory,
          backend: options.config.backend,
          agentId: options.config.agentId
        },
        options.onEvent,
        options.onStatus
      )
      if (closed) await api.unsubscribeEvents(id)
      else subscriptionID = id
    } catch (error) {
      if (!closed) options.onStatus?.({ type: "connection-error", error: error instanceof Error ? error.message : "Event stream failed" })
    }
  })()
  return {
    close() {
      if (closed) return
      closed = true
      if (subscriptionID) void api?.unsubscribeEvents(subscriptionID).catch(() => undefined)
    }
  }
}
