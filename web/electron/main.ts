import { app, BrowserWindow, clipboard, dialog, Menu, Notification, nativeImage, powerSaveBlocker, safeStorage, screen, session, shell, Tray, ipcMain, type IpcMainInvokeEvent } from "electron"
import { readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { desktopTranslator, networkPairingDialogs, projectFolderDialogs } from "./desktop-locale.js"
import { executeConfigurationProbe } from "./configuration-probe.js"
import { buildApplicationMenu } from "./app-menu.js"
import { buildTrayMenu, shouldHideWindowOnClose } from "./desktop-tray.js"
import { buildContextMenu } from "./context-menu.js"
import { EmbeddedDaemonRuntime, EMBEDDED_DAEMON_HOST, EMBEDDED_DAEMON_LAN_HOST, EMBEDDED_DAEMON_PROFILE_ID, embeddedDaemonEntry, type EmbeddedDaemonExit } from "./embedded-daemon.js"
import { ActiveTurnSleepBlocker, readActiveAcpTurns } from "./active-turn-sleep-blocker.js"
import { loadOrCreateEmbeddedDaemonAuth, type EmbeddedDaemonAuth } from "./embedded-daemon-auth.js"
import { DesktopEventTransport } from "./event-transport.js"
import { externalLinkUrl } from "./external-link.js"
import { IPC_CHANNELS, parseDesktopAttentionNotification, parseDesktopMenuTemplate, type DesktopNetworkSettingsState, type DesktopProjectRootsState } from "./ipc-contract.js"
import { NetworkSettingsStore } from "./network-settings.js"
import { DesktopProfileError, ProfileRegistry, type SecretCodec } from "./profile-registry.js"
import { effectiveProjectRoots, ProjectRootsError, ProjectRootsStore, validateProjectRoots } from "./project-roots.js"
import { executeDesktopRequest } from "./request-transport.js"
import { resolveDesktopRuntimeEnvironment } from "./shell-path.js"
import { checkForUpdate, type UpdateStatus } from "./update-check.js"
import type { DesktopAttentionNotification, DesktopCompletionNotification, DesktopEventSubscriptionOptions, DesktopLocalRuntimeState, DesktopMenuCommand, DesktopRequest } from "./ipc-contract.js"
import { MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH, restoredBounds as calculateRestoredBounds } from "./window-state.js"
const __dirname = dirname(fileURLToPath(import.meta.url))
const isDevelopment = !app.isPackaged
// The main process is the one place the three desktops genuinely differ: the taskbar overlay is
// Windows-only, and the menu and quit-on-last-window conventions are macOS's own.
const isWindows = process.platform === "win32"
const isMac = process.platform === "darwin"
const rendererEntry = join(__dirname, "../../dist/index.html")
const profileFile = () => join(app.getPath("userData"), "desktop-profiles.json")
const embeddedDaemonAuthFile = () => join(app.getPath("userData"), "embedded-daemon-auth.json")
const projectRootsFile = () => join(app.getPath("userData"), "desktop-project-roots.json")
const networkSettingsFile = () => join(app.getPath("userData"), "desktop-network-settings.json")
type SavedWindowState = {
  x?: number
  y?: number
  width?: number
  height?: number
  maximized?: boolean
}
function windowStateFile(): string {
  return join(app.getPath("userData"), "window-state.json")
}

function readWindowState(): SavedWindowState {
  try {
    const parsed = JSON.parse(readFileSync(windowStateFile(), "utf8")) as SavedWindowState
    return parsed && typeof parsed === "object" ? parsed : {}
  } catch {
    return {}
  }
}

function restoredBounds(state: SavedWindowState) {
  return calculateRestoredBounds(state, screen.getAllDisplays())
}

let mainWindow: BrowserWindow | undefined
let tray: Tray | undefined
let registry: ProfileRegistry

// Linux without a keyring falls back to a fixed key ("basic_text"), which is obfuscation, not protection.
function secureStorageAvailable(): boolean {
  return safeStorage.isEncryptionAvailable()
    && !(process.platform === "linux" && safeStorage.getSelectedStorageBackend() === "basic_text")
}
const profileCodec: SecretCodec = {
  encrypt: (text) => secureStorageAvailable() ? safeStorage.encryptString(text).toString("base64") : null,
  decrypt: (text) => safeStorage.decryptString(Buffer.from(text, "base64"))
}
let projectRoots: ProjectRootsStore
let networkSettings: NetworkSettingsStore
let eventTransport: DesktopEventTransport
let embeddedDaemon: EmbeddedDaemonRuntime | undefined
let activeTurnSleepBlocker: ActiveTurnSleepBlocker | undefined
let localRuntimeState: DesktopLocalRuntimeState = { status: "starting" }
let localRuntimeStart: Promise<DesktopLocalRuntimeState> | undefined
let runtimeRestarting = false
let quitting = false
let updateCheck: Promise<UpdateStatus> | undefined

function latestUpdate(force = false): Promise<UpdateStatus> {
  if (force || !updateCheck) updateCheck = checkForUpdate(app.getVersion())
  return updateCheck
}

function log(message: string): void {
  console.error(`[electron] ${message}`)
}
function trustedSender(event: IpcMainInvokeEvent): boolean {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return false
  if (event.senderFrame !== mainWindow.webContents.mainFrame) return false
  try {
    const expected = new URL(pathToFileURL(rendererEntry).toString())
    const actual = new URL(event.senderFrame.url)
    return actual.protocol === expected.protocol
      && actual.hostname === expected.hostname
      && actual.pathname === expected.pathname
  } catch {
    return false
  }
}

function ensureTrustedSender(event: IpcMainInvokeEvent): void {
  if (!trustedSender(event)) throw new Error("Untrusted IPC sender")
}

function notificationText(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength && !/[\u0000-\u001f\u007f]/.test(value)
}

function localRuntimeError(error: unknown): string {
  const message = error instanceof Error ? error.message : "Local desktop runtime failed"
  return message.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 1_000) || "Local desktop runtime failed"
}

function clearLocalRuntimeProfile(): void {
  if (!registry) return
  const change = registry.clearRuntimeProfile(EMBEDDED_DAEMON_PROFILE_ID)
  eventTransport?.applyRegistryChange(change)
}

function embeddedDaemonExited(details: EmbeddedDaemonExit): void {
  activeTurnSleepBlocker?.stop()
  activeTurnSleepBlocker = undefined
  clearLocalRuntimeProfile()
  const suffix = details.signal ? ` (${details.signal})` : details.code === null ? "" : ` (exit ${details.code})`
  localRuntimeState = { status: "unavailable", error: `Local desktop runtime stopped unexpectedly${suffix}.` }
  log(localRuntimeState.error)
}

function ensureLocalRuntime(): Promise<DesktopLocalRuntimeState> {
  if (localRuntimeState.status === "ready" && embeddedDaemon?.isRunning) return Promise.resolve(localRuntimeState)
  if (localRuntimeStart) return localRuntimeStart
  if (!embeddedDaemon) {
    localRuntimeState = { status: "unavailable", error: "Local desktop runtime is not initialized." }
    return Promise.resolve(localRuntimeState)
  }
  clearLocalRuntimeProfile()
  localRuntimeState = { status: "starting" }
  localRuntimeStart = embeddedDaemon.start().then((ready) => {
    activeTurnSleepBlocker?.stop()
    activeTurnSleepBlocker = new ActiveTurnSleepBlocker(
      () => readActiveAcpTurns(ready.endpoint),
      () => powerSaveBlocker.start("prevent-app-suspension"),
      (id) => { powerSaveBlocker.stop(id) }
    )
    activeTurnSleepBlocker.start()
    const endpoint = ready.endpoint
    const change = registry.setRuntimeProfile({
      id: endpoint.id,
      backend: "opencode",
      host: endpoint.host,
      port: endpoint.port,
      username: endpoint.username,
      password: endpoint.password
    })
    eventTransport.applyRegistryChange(change)
    localRuntimeState = {
      status: "ready",
      machine: {
        profileId: endpoint.id,
        host: endpoint.host,
        port: endpoint.port,
        pid: ready.pid
      }
    }
    return localRuntimeState
  }).catch((error: unknown) => {
    clearLocalRuntimeProfile()
    localRuntimeState = { status: "unavailable", error: localRuntimeError(error) }
    log(`local runtime unavailable: ${localRuntimeState.error}`)
    return localRuntimeState
  }).finally(() => {
    localRuntimeStart = undefined
  })
  return localRuntimeStart
}

function projectRootsState(): DesktopProjectRootsState {
  const override = process.env.HARNESS_REMOTE_ROOT || null
  return { roots: effectiveProjectRoots(projectRoots.get(), override ?? undefined, homedir()), environmentOverride: override }
}

function networkSettingsState(): DesktopNetworkSettingsState {
  return { ...networkSettings.get() }
}

/**
 * Only macOS gets a platform menu. Its menu bar lives outside the window, so the app has to put
 * something there — and if it does not, Electron leaves its own untranslated default sitting next to
 * the app's own menu bar. Windows and Linux would draw a second menu bar inside the window frame,
 * directly beneath the one the renderer already draws, which is why they keep the in-window one
 * alone. The renderer is told which of the two it is dealing with through `platform.usesNativeMenu`.
 */
function applyApplicationMenu(template: unknown): boolean {
  if (!isMac) return false
  const parsed = parseDesktopMenuTemplate(template)
  if (!parsed) return false
  const sendCommand = (command: DesktopMenuCommand) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(IPC_CHANNELS.menuCommand, command)
  }
  try {
    Menu.setApplicationMenu(Menu.buildFromTemplate(buildApplicationMenu(parsed, {
      appName: app.getName(),
      isMac,
      onCommand: sendCommand
    })))
    return true
  } catch {
    // A template Electron refuses is not worth taking the window down for: keep whatever menu is
    // already installed and carry on.
    log("application menu could not be built")
    return false
  }
}

function notifyCompletion(notification: DesktopCompletionNotification): void {
  if (!mainWindow || mainWindow.isDestroyed() || (mainWindow.isFocused() && !mainWindow.isMinimized())) return
  if (!Notification.isSupported()) return
  new Notification({ title: notification.title, body: notification.body }).show()
  if (!isWindows) return
  // A PNG, because nativeImage cannot decode SVG: the icon came back empty and the taskbar badge
  // silently never appeared. Resized down because an overlay is drawn at 16x16.
  const icon = nativeImage.createFromPath(join(app.getAppPath(), "dist/app-icon.png")).resize({ width: 16, height: 16 })
  if (!icon.isEmpty()) mainWindow.setOverlayIcon(icon, notification.overlayDescription)
}

function activateAttention(notification: DesktopAttentionNotification): void {
  const window = mainWindow
  if (!window || window.isDestroyed()) return
  if (window.isMinimized()) window.restore()
  if (!window.isVisible()) window.show()
  window.focus()
  window.webContents.send(IPC_CHANNELS.attentionActivated, notification.target)
}

function notifyAttention(notification: DesktopAttentionNotification): void {
  const window = mainWindow
  if (!window || window.isDestroyed() || (window.isFocused() && !window.isMinimized())) return
  if (!Notification.isSupported()) return
  const nativeNotification = new Notification({ title: notification.title, body: notification.body })
  nativeNotification.on("click", () => activateAttention(notification))
  nativeNotification.show()
  if (!isWindows) return
  const icon = nativeImage.createFromPath(join(app.getAppPath(), "dist/app-icon.png")).resize({ width: 16, height: 16 })
  if (!icon.isEmpty()) window.setOverlayIcon(icon, notification.overlayDescription)
}

function createWindow(): BrowserWindow {
  const savedState = readWindowState()
  const window = new BrowserWindow({
    ...restoredBounds(savedState),
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    show: false,
    backgroundColor: "#101318",
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
      // The window lives on in the tray. Chromium otherwise slows a hidden page's timers down to
      // once a minute, which would delay "Session ready" by up to that long.
      backgroundThrottling: false
    }
  })
  // Held separately because `closed` fires after the native window is gone, and reading
  // window.webContents at that point throws "Object has been destroyed".
  const contents = window.webContents
  let stateTimer: NodeJS.Timeout | undefined
  const cancelWindowStateSave = () => {
    clearTimeout(stateTimer)
    stateTimer = undefined
  }
  const saveWindowState = () => {
    if (window.isDestroyed()) return
    const bounds = window.getNormalBounds()
    const state: SavedWindowState = { ...bounds, maximized: window.isMaximized() }
    try {
      writeFileSync(windowStateFile(), JSON.stringify(state), { encoding: "utf8", mode: 0o600 })
    } catch {
      log("window state could not be saved")
    }
  }
  const scheduleWindowStateSave = () => {
    cancelWindowStateSave()
    stateTimer = setTimeout(() => {
      stateTimer = undefined
      saveWindowState()
    }, 250)
  }
  window.on("resize", scheduleWindowStateSave)
  window.on("move", scheduleWindowStateSave)
  window.on("maximize", scheduleWindowStateSave)
  window.on("unmaximize", scheduleWindowStateSave)
  window.on("close", (event) => {
    saveWindowState()
    cancelWindowStateSave()
    if (shouldHideWindowOnClose(quitting, tray !== undefined)) {
      event.preventDefault()
      window.hide()
    }
  })
  window.on("focus", () => {
    // Guarded rather than left to fail quietly: setOverlayIcon is absent on macOS and Linux, not
    // inert, so calling it there throws out of the focus handler.
    if (isWindows) window.setOverlayIcon(null, "")
  })

  window.once("ready-to-show", () => {
    if (savedState.maximized === true) window.maximize()
    window.show()
  })
  contents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) eventTransport.closeForOwner(contents)
  })
  contents.on("did-fail-load", (_event, errorCode, errorDescription) => {
    log(`local renderer load failed (${errorCode}): ${errorDescription}`)
  })
  contents.on("render-process-gone", (_event, details) => {
    log(`renderer exited (${details.reason})`)
    eventTransport.closeForOwner(contents)
  })
  const openExternalLink = (url: string) => {
    const external = externalLinkUrl(url)
    if (external) void shell.openExternal(external).catch(() => undefined)
  }
  contents.setWindowOpenHandler(({ url }) => {
    openExternalLink(url)
    return { action: "deny" }
  })
  contents.on("will-navigate", (event, url) => {
    if (url !== pathToFileURL(rendererEntry).toString()) {
      event.preventDefault()
      openExternalLink(url)
    }
  })
  contents.session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false))
  contents.session.on("will-download", (event) => event.preventDefault())
  contents.on("context-menu", (_event, params) => {
    // The renderer owns the language preference and mirrors it onto <html lang>, so the menu reads
    // it from there at the moment it opens instead of keeping a second copy in sync.
    void contents.executeJavaScript("document.documentElement.lang", true)
      .catch(() => app.getLocale())
      .then((language: unknown) => {
        if (window.isDestroyed()) return
        const template = buildContextMenu(params, desktopTranslator(language, app.getLocale()), {
          copyLink: (url) => clipboard.writeText(url),
          inspect: isDevelopment ? () => contents.inspectElement(params.x, params.y) : undefined
        })
        Menu.buildFromTemplate(template).popup({ window })
      })
  })
  window.on("closed", () => {
    cancelWindowStateSave()
    eventTransport.closeForOwner(contents)
    if (mainWindow === window) mainWindow = undefined
  })
  void window.loadFile(rendererEntry).catch((error: unknown) => log(`renderer load rejected: ${error instanceof Error ? error.message : "unknown error"}`))
  return window
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createWindow()
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  if (!mainWindow.isVisible()) mainWindow.show()
  mainWindow.focus()
}

function createTray(): void {
  // The disposable manual-test profile should exit with its window. A tray icon left behind after
  // the test looks like a second copy of the app and keeps harness children alive.
  if (process.env.HARNESS_REMOTE_TEST_QUIT_ON_CLOSE === "1") {
    tray = undefined
    return
  }
  try {
    const image = nativeImage.createFromPath(join(app.getAppPath(), "dist/app-icon.png"))
    if (image.isEmpty()) {
      log("tray icon is unavailable")
      return
    }
    const icon = image.resize({ width: isMac ? 18 : 16, height: isMac ? 18 : 16 })
    if (isMac) icon.setTemplateImage(true)
    const t = desktopTranslator(app.getLocale())
    tray = new Tray(icon)
    tray.setToolTip(t("tray.tooltip"))
    tray.setContextMenu(Menu.buildFromTemplate(buildTrayMenu(
      { open: t("tray.open"), quit: t("tray.quit"), tooltip: t("tray.tooltip") },
      { open: showMainWindow, quit: () => app.quit() }
    )))
    tray.on("click", showMainWindow)
  } catch (error) {
    tray = undefined
    log(`tray could not be created: ${error instanceof Error ? error.message : "unknown error"}`)
  }
}

function installIPC(): void {
  ipcMain.handle(IPC_CHANNELS.checkForUpdate, (event, force: unknown) => {
    ensureTrustedSender(event)
    if (force !== undefined && typeof force !== "boolean") throw new Error("Invalid update check request")
    return latestUpdate(force === true)
  })
  ipcMain.handle(IPC_CHANNELS.openUpdate, async (event) => {
    ensureTrustedSender(event)
    const update = await latestUpdate()
    if (update.status !== "available") return false
    await shell.openExternal(update.releaseUrl)
    return true
  })
  ipcMain.handle(IPC_CHANNELS.probeMachineConfiguration, async (event, profile: unknown, path: unknown, language: unknown) => {
    ensureTrustedSender(event)
    return executeConfigurationProbe(registry.withSavedPassword(profile), path, typeof language === "string" ? language : app.getLocale())
  })
  ipcMain.handle(IPC_CHANNELS.getProjectRoots, (event) => {
    ensureTrustedSender(event)
    return projectRootsState()
  })
  ipcMain.handle(IPC_CHANNELS.chooseProjectFolder, async (event, language: unknown) => {
    ensureTrustedSender(event)
    const options = projectFolderDialogs(language, app.getLocale()).picker
    try {
      const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options)
      return { path: result.canceled ? null : result.filePaths[0] ?? null }
    } catch {
      return { path: null, error: desktopTranslator(language, app.getLocale())("machine.folderPickerError") }
    }
  })
  ipcMain.handle(IPC_CHANNELS.setProjectRoots, async (event, value: unknown, language: unknown) => {
    ensureTrustedSender(event)
    const t = desktopTranslator(language, app.getLocale())
    const failure = (key: string) => ({ ...projectRootsState(), cancelled: false, error: t(key) })
    if (process.env.HARNESS_REMOTE_ROOT) return failure("machine.foldersControlled")
    if (runtimeRestarting) return failure("machine.foldersBusy")
    runtimeRestarting = true
    try {
      const roots = await validateProjectRoots(value)
      if (JSON.stringify(roots) === JSON.stringify(projectRoots.get())) return { ...projectRootsState(), cancelled: false }
      const confirmationOptions = projectFolderDialogs(language, app.getLocale()).confirmation
      const confirmation = mainWindow
        ? await dialog.showMessageBox(mainWindow, confirmationOptions)
        : await dialog.showMessageBox(confirmationOptions)
      if (confirmation.response !== 0) return { ...projectRootsState(), cancelled: true }
      if (localRuntimeStart) await localRuntimeStart
      await projectRoots.replace(roots)
      clearLocalRuntimeProfile()
      await embeddedDaemon?.stop()
      localRuntimeState = { status: "starting" }
      await ensureLocalRuntime()
      return { ...projectRootsState(), cancelled: false }
    } catch (error) {
      return failure(error instanceof ProjectRootsError ? error.message : "settings.projectFoldersError")
    } finally {
      runtimeRestarting = false
    }
  })
  ipcMain.handle(IPC_CHANNELS.getNetworkSettings, (event) => {
    ensureTrustedSender(event)
    return networkSettingsState()
  })
  ipcMain.handle(IPC_CHANNELS.setNetworkSettings, async (event, value: unknown, language: unknown) => {
    ensureTrustedSender(event)
    const t = desktopTranslator(language, app.getLocale())
    const failure = (key: string) => ({ ...networkSettingsState(), cancelled: false, error: t(key) })
    if (typeof value !== "boolean") return failure("machine.networkPairingError")
    if (value === networkSettings.get().lanPairing) return { ...networkSettingsState(), cancelled: false }
    if (runtimeRestarting) return failure("machine.runtimeBusy")
    runtimeRestarting = true
    try {
      const confirmationOptions = networkPairingDialogs(language, app.getLocale(), value).confirmation
      const confirmation = mainWindow
        ? await dialog.showMessageBox(mainWindow, confirmationOptions)
        : await dialog.showMessageBox(confirmationOptions)
      if (confirmation.response !== 0) return { ...networkSettingsState(), cancelled: true }
      if (localRuntimeStart) await localRuntimeStart
      await networkSettings.replace({ lanPairing: value })
      // The bind address is fixed at launch, so the only way to apply it is the same restart the
      // project-root change performs: drop the volatile endpoint and start a fresh runtime.
      clearLocalRuntimeProfile()
      await embeddedDaemon?.stop()
      localRuntimeState = { status: "starting" }
      await ensureLocalRuntime()
      return { ...networkSettingsState(), cancelled: false }
    } catch {
      return failure("machine.networkPairingError")
    } finally {
      runtimeRestarting = false
    }
  })
  ipcMain.handle(IPC_CHANNELS.replaceProfiles, async (event, profiles: unknown, revision: unknown) => {
    ensureTrustedSender(event)
    if (!Number.isSafeInteger(revision) || (revision as number) < 1) throw new Error("Profile revision is invalid")
    const change = await registry.replace(profiles, revision as number)
    eventTransport.applyRegistryChange(change)
    return change
  })
  ipcMain.handle(IPC_CHANNELS.request, async (event, profileId: unknown, request: unknown) => {
    ensureTrustedSender(event)
    if (typeof profileId !== "string" || !request || typeof request !== "object") {
      return { ok: false, error: { code: "invalid-payload", message: "Request payload is invalid" } }
    }
    let profile
    try {
      profile = registry.get(profileId)
    } catch (error) {
      if (error instanceof DesktopProfileError) return { ok: false, error: { code: "unknown-profile", message: "Unknown server profile" } }
      return { ok: false, error: { code: "internal", message: "Desktop request failed" } }
    }
    try {
      return await executeDesktopRequest(profile, request as DesktopRequest)
    } catch {
      return { ok: false, error: { code: "internal", message: "Desktop request failed" } }
    }
  })
  ipcMain.handle(IPC_CHANNELS.getLocalRuntime, async (event) => {
    ensureTrustedSender(event)
    if (localRuntimeState.status === "ready" && !embeddedDaemon?.isRunning) embeddedDaemonExited({ code: null, signal: null })
    return localRuntimeState
  })
  ipcMain.handle(IPC_CHANNELS.retryLocalRuntime, async (event) => {
    ensureTrustedSender(event)
    if (runtimeRestarting) return localRuntimeState
    return ensureLocalRuntime()
  })
  ipcMain.handle(IPC_CHANNELS.subscribeEvents, async (event, profileId: unknown, options: unknown) => {
    ensureTrustedSender(event)
    if (typeof profileId !== "string" || !options || typeof options !== "object") throw new Error("Event payload is invalid")
    return eventTransport.subscribe(event.sender, profileId, options as DesktopEventSubscriptionOptions)
  })
  ipcMain.handle(IPC_CHANNELS.unsubscribeEvents, async (event, subscriptionId: unknown) => {
    ensureTrustedSender(event)
    if (typeof subscriptionId !== "string") throw new Error("Subscription ID is invalid")
    eventTransport.unsubscribe(event.sender, subscriptionId)
  })
  ipcMain.handle(IPC_CHANNELS.setMenu, async (event, template: unknown) => {
    ensureTrustedSender(event)
    return applyApplicationMenu(template)
  })
  ipcMain.handle(IPC_CHANNELS.notifyCompletion, async (event, notification: unknown) => {
    ensureTrustedSender(event)
    if (!notification || typeof notification !== "object") throw new Error("Notification payload is invalid")
    const candidate = notification as Partial<DesktopCompletionNotification>
    if (!notificationText(candidate.title, 120) || !notificationText(candidate.body, 1000) || !notificationText(candidate.overlayDescription, 240)) {
      throw new Error("Notification payload is invalid")
    }
    notifyCompletion(candidate as DesktopCompletionNotification)
  })
  ipcMain.handle(IPC_CHANNELS.notifyAttention, async (event, notification: unknown) => {
    ensureTrustedSender(event)
    const parsed = parseDesktopAttentionNotification(notification)
    if (!parsed) throw new Error("Attention notification payload is invalid")
    notifyAttention(parsed)
  })
}

async function start(): Promise<void> {
  app.setAppUserModelId("com.harnessremote.desktop")
  app.setName("Harness Remote")
  registry = new ProfileRegistry(profileFile(), profileCodec, log)
  if (!secureStorageAvailable()) log("secure storage unavailable: saved machine passwords stay in plaintext in desktop-profiles.json")
  await registry.load()
  projectRoots = new ProjectRootsStore(projectRootsFile())
  await projectRoots.load()
  networkSettings = new NetworkSettingsStore(networkSettingsFile())
  await networkSettings.load()
  let embeddedDaemonAuth: EmbeddedDaemonAuth | undefined
  try {
    embeddedDaemonAuth = await loadOrCreateEmbeddedDaemonAuth(embeddedDaemonAuthFile())
  } catch (error) {
    // Keep the app and its local runtime usable even if the secret cannot be read. The next launch
    // retries; a fresh per-process credential only costs one phone re-pair.
    log(`embedded daemon credential unavailable: ${error instanceof Error ? error.message : "unknown error"}`)
  }
  eventTransport = new DesktopEventTransport(registry, IPC_CHANNELS)
  embeddedDaemon = new EmbeddedDaemonRuntime({
    entryPath: embeddedDaemonEntry({
      isPackaged: app.isPackaged,
      appPath: app.getAppPath(),
      resourcesPath: process.resourcesPath
    }),
    // Resolve PATH lazily on every start/retry. GUI-launched macOS/Linux apps frequently do not
    // inherit the user's shell PATH, which is where Codex/Claude/OpenCode/OMP/PI are commonly
    // installed. The resolver imports PATH only and falls back to process.env on any shell failure.
    environment: () => resolveDesktopRuntimeEnvironment(),
    stateDirectory: join(app.getPath("userData"), "embedded-daemon"),
    roots: () => effectiveProjectRoots(projectRoots.get(), process.env.HARNESS_REMOTE_ROOT, homedir()),
    // A phone pairs with these credentials and stores them. Keeping them across launches is what
    // prevents a 401 after the desktop app or its embedded daemon restarts.
    auth: embeddedDaemonAuth,
    bindHost: () => networkSettings.get().lanPairing ? EMBEDDED_DAEMON_LAN_HOST : EMBEDDED_DAEMON_HOST,
    onExit: embeddedDaemonExited
  })
  installIPC()
  // Starting the local runtime is intentionally non-fatal. A machine may have no supported harness
  // installed yet; the desktop app must still open so remote machines remain usable and the local
  // runtime can be retried later without an application restart.
  void ensureLocalRuntime()
  // macOS keeps its menu: the app menu is where Cmd+Q lives and the Edit menu is what binds
  // Cmd+C/V/X, so stripping it there costs the user the shortcuts they expect rather than just
  // hiding chrome. The renderer replaces Electron's untranslated default with the real one as soon
  // as it mounts. Windows and Linux draw an in-window menu bar underneath the app's own, which is
  // one menu bar too many.
  if (!isDevelopment && !isMac) Menu.setApplicationMenu(null)
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false))
  mainWindow = createWindow()
  createTray()
  if (app.isPackaged) {
    void latestUpdate().then((update) => {
      if (update.status !== "available" || !Notification.isSupported()) return
      const t = desktopTranslator(app.getLocale())
      const notification = new Notification({
        title: "Harness Remote",
        body: t("settings.updateAvailable", { version: update.latestVersion })
      })
      notification.on("click", () => { void shell.openExternal(update.releaseUrl).catch(() => undefined) })
      notification.show()
    })
  }
}

// Closing the window now only hides it in the tray, so launching the app again must reopen that
// window instead of starting a second process with its own embedded daemon and tray icon.
if (!app.requestSingleInstanceLock()) {
  quitting = true
  // The second launch is the one that knows why it is leaving; the first one only gets the
  // "second-instance" event. Log it and exit non-zero so a dev launcher can say so out loud.
  log("Harness Remote is already running; quit it from the tray (closing the window only hides it)")
  app.exit(1)
} else {
  app.on("second-instance", () => {
    if (app.isReady()) showMainWindow()
  })
  app.whenReady().then(() => start()).catch((error: unknown) => {
    log(`startup failed: ${error instanceof Error ? error.message : "unknown error"}`)
    app.quit()
  })
}

app.on("before-quit", (event) => {
  activeTurnSleepBlocker?.stop()
  eventTransport?.closeAll()
  if (quitting) return
  event.preventDefault()
  quitting = true
  void (embeddedDaemon?.stop() ?? Promise.resolve()).finally(() => app.quit())
})
// Closing the last window ends the app everywhere except macOS, where an app with no windows is
// still running and is expected to reopen one from the dock — which is what "activate" below does.
app.on("window-all-closed", () => {
  if (process.env.HARNESS_REMOTE_TEST_QUIT_ON_CLOSE === "1") {
    app.quit()
    return
  }
  if (isMac || quitting) return
  if (!tray) app.quit()
})
app.on("activate", () => {
  showMainWindow()
})
