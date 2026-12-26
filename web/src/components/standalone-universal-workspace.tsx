import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react"
import { createPortal } from "react-dom"
import { App as CapacitorApp } from "@capacitor/app"
import { api } from "../api"
import {
  FINISHED_ACTIVITY_MODES, LIVE_ACTIVITY_MODES, loadActivityPreferences, persistActivityPreferences, REASONING_MODES,
  type ActivityPreferences, type FinishedActivityMode, type LiveActivityMode, type ReasoningMode
} from "../activity-preferences"
import { Capacitor } from "@capacitor/core"
import {
  activeSkin,
  isSkinPreference,
  isThemePreference,
  loadLanguage,
  loadHideRules,
  loadRecentsEnabled,
  loadSkinPreference,
  loadThemePreference,
  persistLanguage,
  persistHideRules,
  persistRecentsEnabled,
  persistSkinPreference,
  persistThemePreference,
  type SkinPreference,
  type ThemePreference
} from "../appPreferences"
import { ChatIcon, LoadingIcon, PencilIcon, PhoneIcon, RefreshIcon, SearchIcon, ServerIcon, SettingsIcon, TrashIcon } from "../Icons"
import { restoreBackgroundAttentionNotification } from "../background-attention"
import { NotificationSettingsGroup } from "./notification-settings"
import { harnessIconUrl } from "../harness-icons"
import { createTranslator, languageOptions, type LanguageCode, type Translator } from "../i18n"
import { chooseDesktopProjectFolder, desktopNetworkSettings, desktopProjectRoots, desktopUpdateStatus, isDesktopPlatform, openDesktopUpdate, sameDesktopEndpoint, setDesktopNetworkSettings, setDesktopProjectRoots } from "../desktopBridge"
import type { DesktopUpdateStatus } from "../../electron/ipc-contract"
import {
  availableMachineAgentCount,
  checkingMachineHealth,
  offlineMachineHealth,
  onlineMachineHealth,
  type MachineManagerHealth
} from "../machine-manager-health"
import {
  createBurstLimiter,
  isStreamReconnecting,
  machinePollIntervalMs,
  MACHINE_LIVE_REFRESH_BURST_MS,
  MACHINE_RECONNECT_POLL_MS,
  recoveringStreamCount
} from "../machine-live-refresh"
import { discoverMachine, listMachineProjects, machineAgentStateLabel } from "../machineClient"
import {
  discoverAgentNativeSessions,
  nativeSessionSurfaceTarget,
  type NativeSessionLink,
  type NativeSessionRef,
  type NativeSessionSurfaceTarget
} from "../native-session-discovery"
import { migrateNativeSessionMachineStorage } from "../native-session-machine-id-migration"
import { nativeSessionTransferredContext } from "../native-session-prompt"
import type { NativeSessionRouteMachine } from "../native-session-routing"
import type { MachineSnapshot, Session } from "../types"
import { subscribeTaskDeskLiveEvents } from "../taskdesk-live-events"
import { clearSessionIndexLiveStatuses } from "../session-index-live-state"
import {
  createWorkspaceMachine,
  isDesktopLocalMachine,
  isSavedPasswordMarker,
  type WorkspaceMachine
} from "../workspaceMachines"
import { normalizeServerHost } from "../serverConfig"
import { sameMachineConnection } from "../machineConnection"
import { reuseList } from "../workspace-runtime-merge"
import { useDialogDismiss } from "../useDialogDismiss"
import { useTranslator } from "../useTranslator"
import { CommandPalette, type PaletteCommand } from "./shell"
import { MachinePairingDialog } from "./machine-pairing-dialog"
import { NativeSessionActions } from "./native-session-actions"
import { NativeSessionHome } from "./native-session-home"
import { NativeSessionTitle } from "./native-session-rename"
import { NativeSessionObserver, type NativeSessionVisualState } from "./native-session-observer"
import { PluginCenter, PluginQuickView } from "./plugin-center"
import { PluginHomeDashboard } from "./plugin-widgets"
import { usePluginSnapshot } from "../usePluginSnapshot"
import { activePlugins, preferredPluginMachine } from "../plugins"
import "../taskdesk-workthreads.css"
import "../taskdesk-mobile-navigation.css"
import "../taskdesk-focus-layout.css"
import "../conversation-control-plane.css"
import "../machine-manager-health.css"
import { AboutSection, SkinGalleryModal } from "./about-section"
import { SKINS } from "../skins"

/** The 2.x shell persisted its sidebar width and this one did not, so a large monitor got the same
 *  rail as a laptop. Its own key: the two shells have different rails and different defaults. */
const RAIL_WIDTH_STORAGE_KEY = "harness-remote.sessionRailWidth.v1"
const SESSION_FOCUS_STORAGE_KEY = "harness-remote.sessionFocusMode.v1"
const RAIL_WIDTH_MIN = 260
const RAIL_WIDTH_MAX = 620
/** One arrow press. Wide enough to be worth pressing, small enough to land on an exact width. */
const RAIL_WIDTH_STEP = 16
// Mobile WebViews and freshly-started harnesses can transiently miss one daemon probe while an
// operation is starting. Retry once inside the same refresh, then require repeated misses before a
// machine that was already confirmed online is demoted to offline.
const MACHINE_DISCOVERY_RETRY_MS = 350
const MACHINE_OFFLINE_FAILURE_THRESHOLD = 3

async function discoverMachineWithRetry(config: WorkspaceMachine["config"]): Promise<MachineSnapshot | null> {
  const fresh = () => discoverMachine(config, { allowCachedOnTransportFailure: false })
  try {
    return await fresh()
  } catch {
    await new Promise<void>((resolve) => setTimeout(resolve, MACHINE_DISCOVERY_RETRY_MS))
    return fresh()
  }
}

function clampRailWidth(value: number): number {
  return Math.min(RAIL_WIDTH_MAX, Math.max(RAIL_WIDTH_MIN, Math.round(value)))
}

function loadRailWidth(): number | null {
  try {
    const raw = Number(localStorage.getItem(RAIL_WIDTH_STORAGE_KEY))
    // No stored width means "use the stylesheet's responsive clamp", which is a better default than
    // any number this module could invent for a window it has not seen yet.
    return Number.isFinite(raw) && raw > 0 ? clampRailWidth(raw) : null
  } catch {
    return null
  }
}

function loadSessionFocusMode(): boolean {
  try {
    return localStorage.getItem(SESSION_FOCUS_STORAGE_KEY) === "true"
  } catch {
    return false
  }
}

type Props = {
  machines: WorkspaceMachine[]
  onPersistMachines: (machines: WorkspaceMachine[]) => void
  onScanMachinePairing?: () => Promise<void>
  machinePairingBusy?: boolean
  machinePairingSuccessRevision?: number
  machinePairingSuccessMachineName?: string | null
  // Desktop assembles its own local runtime asynchronously, so a momentarily empty `machines` is not
  // proof that the user has none. Until this is true the shell must not treat emptiness as "add a
  // machine", and must not auto-open the Machines manager over the Session list.
  machinesReady?: boolean
}
type NativeMachineRuntime = {
  machine: WorkspaceMachine
  snapshot: MachineSnapshot | null
  state: "loading" | "online" | "offline"
  error?: string
  consecutiveFailures?: number
}


function machineConnectionErrorText(error: unknown, t: Translator): string {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : ""
  const status = message.match(/\bHTTP (\d{3})\b/)
  return `${t("machine.connectionCheckFailed")}${status ? ` (HTTP ${status[1]})` : ""}`
}

type MachineFolders = {
  status: "loading" | "ready" | "unavailable"
  roots: string[]
  environmentOverride?: string | null
}

async function readMachineFolders(machine: WorkspaceMachine, configurationProbe = false): Promise<MachineFolders> {
  if (isDesktopLocalMachine(machine)) {
    const state = await desktopProjectRoots()
    return state ? { status: "ready", ...state } : { status: "unavailable", roots: [] }
  }
  const projects = await listMachineProjects(machine.config, { configurationProbe, machineID: machine.id })
  const roots = [...new Set(projects.filter((project) => project.configured === true).map((project) => project.path))]
  // Older daemons do not mark configured roots; inaccessible roots are omitted from the catalog.
  return { status: roots.length ? "ready" : "unavailable", roots }
}

function MachineFolderSummary({ folders }: { folders?: MachineFolders }) {
  const t = useTranslator()
  return (
    <div className="uw-machine-folder-summary" aria-busy={!folders || folders.status === "loading"}>
      <span className="uw-machine-section-label">{t("settings.projectFolders")}</span>
      {folders?.roots.length ? <ul>{folders.roots.map((root) => <li key={root}><code>{root}</code></li>)}</ul>
        : <small>{t(folders?.status === "unavailable" ? "machine.foldersUnavailable" : "settings.projectFoldersLoading")}</small>}
    </div>
  )
}

type MachineEditorProps = {
  machine: WorkspaceMachine
  /** Another saved machine this one cannot be saved beside, if any. */
  duplicateOf: (machine: WorkspaceMachine) => WorkspaceMachine | undefined
  onCancel: () => void
  onSave: (machine: WorkspaceMachine) => void
  onFoldersSaved: (machine: WorkspaceMachine, folders: MachineFolders) => void
  onBusyChange: (busy: boolean) => void
}

function MachineEditor({ machine, duplicateOf, onCancel, onSave, onFoldersSaved, onBusyChange }: MachineEditorProps) {
  const t = useTranslator()
  const runtimeOwned = isDesktopLocalMachine(machine)
  const [name, setName] = useState(machine.name)
  const [host, setHost] = useState(machine.config.host)
  const [port, setPort] = useState(String(machine.config.port))
  const [username, setUsername] = useState(machine.config.username)
  // Desktop keeps a saved password in Electron main; the field starts empty and blank means keep it.
  const savedPassword = isSavedPasswordMarker(machine.config.password)
  const [password, setPassword] = useState(savedPassword ? "" : machine.config.password)
  const [testing, setTesting] = useState(false)
  const [saving, setSaving] = useState(false)
  const [choosing, setChoosing] = useState(false)
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null)
  const [folders, setFolders] = useState<MachineFolders>({ status: "loading", roots: [] })
  const [draftRoots, setDraftRoots] = useState<string[]>([])
  const [foldersError, setFoldersError] = useState<string | null>(null)
  const formRef = useRef<HTMLFormElement>(null)
  const folderRequestID = useRef(0)
  const validPort = Number(port) >= 1 && Number(port) <= 65_535
  const valid = Boolean(host.trim() && validPort)
  const rootsChanged = JSON.stringify(draftRoots) !== JSON.stringify(folders.roots)
  const remoteConnectionChanged = host !== machine.config.host || Number(port) !== machine.config.port || username !== machine.config.username || (savedPassword ? password !== "" : password !== machine.config.password)
  const busy = saving || choosing
  // Main only lets a saved password follow the same host, port and username, so a moved endpoint drops it.
  const endpointChanged = (normalizeServerHost(host) ?? host.trim()) !== machine.config.host || Number(port) !== machine.config.port || username.trim() !== machine.config.username

  const nextMachine = (): WorkspaceMachine => ({
    ...machine,
    name: name.trim() || host.trim() || "Machine",
    config: {
      backend: "opencode",
      host: host.trim(),
      port: Number(port),
      username: username.trim(),
      password: savedPassword && !password && !endpointChanged ? machine.config.password : password
    }
  })

  useEffect(() => { formRef.current?.focus() }, [])
  useEffect(() => { onBusyChange(busy); return () => onBusyChange(false) }, [busy, onBusyChange])
  useEffect(() => {
    let cancelled = false
    const requestID = ++folderRequestID.current
    setFolders({ status: "loading", roots: [] })
    if (!runtimeOwned && (!valid || remoteConnectionChanged)) {
      setFolders({ status: "unavailable", roots: [] })
      return
    }
    // A remote path is resolved by that machine; never open this computer's native picker for it.
    const timer = window.setTimeout(() => {
      const target = runtimeOwned ? machine : nextMachine()
      void readMachineFolders(target).then((result) => {
        if (cancelled || requestID !== folderRequestID.current) return
        setFolders(result)
        setDraftRoots(result.roots)
      }).catch(() => {
        if (!cancelled && requestID === folderRequestID.current) setFolders({ status: "unavailable", roots: [] })
      })
    }, runtimeOwned ? 0 : 400)
    return () => { cancelled = true; folderRequestID.current += 1; window.clearTimeout(timer) }
    // Name changes do not change the remote filesystem; connection edits do.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [machine, runtimeOwned, host, port, username, password, valid, remoteConnectionChanged])

  async function testConnection() {
    if (!valid || testing || busy) return
    setTesting(true)
    setTestResult(null)
    const requestID = ++folderRequestID.current
    try {
      const target = nextMachine()
      const snapshot = await discoverMachine(target.config, { configurationProbe: true, machineID: target.id })
      if (folderRequestID.current !== requestID) return
      if (!snapshot) setTestResult({ ok: false, text: t("sf.notADaemon") })
      else {
        const count = snapshot.agents.length
        setTestResult({ ok: true, text: t("sf.connectedTo", { name: snapshot.machine.name, count }) })
        const result = await readMachineFolders(target, true).catch(() => ({ status: "unavailable" as const, roots: [] }))
        if (folderRequestID.current === requestID) setFolders(result)
      }
    } catch (error) {
      setTestResult({ ok: false, text: machineConnectionErrorText(error, t) })
    } finally { setTesting(false) }
  }

  async function addProjectFolder() {
    setChoosing(true)
    setFoldersError(null)
    try {
      const folder = await chooseDesktopProjectFolder()
      if (folder) setDraftRoots((current) => current.includes(folder) ? current : [...current, folder])
    } catch (error) { setFoldersError(error instanceof Error ? error.message : t("settings.projectFoldersError")) }
    finally { setChoosing(false) }
  }

  async function save() {
    if (busy || !valid) return
    if (!runtimeOwned) {
      const next = nextMachine()
      const duplicate = duplicateOf(next)
      if (duplicate) { setTestResult({ ok: false, text: t("machine.duplicateEndpoint", { name: duplicate.name }) }); return }
      onSave(next)
      return
    }
    if (!rootsChanged) { onCancel(); return }
    if (folders.status !== "ready" || folders.environmentOverride) return
    setSaving(true)
    setFoldersError(null)
    try {
      const result = await setDesktopProjectRoots(draftRoots)
      if (!result) throw new Error(t("settings.projectFoldersError"))
      if (result.cancelled) return
      onFoldersSaved(machine, { status: "ready", roots: result.roots, environmentOverride: result.environmentOverride })
    } catch (error) { setFoldersError(error instanceof Error ? error.message : t("settings.projectFoldersError")) }
    finally { setSaving(false) }
  }

  return (
    <form className={`uw-machine-editor${testResult ? testResult.ok ? " test-ok" : " test-fail" : ""}`} ref={formRef} tabIndex={-1} aria-label={t("machine.editorLabel")} aria-busy={busy} onSubmit={(event) => { event.preventDefault(); void save() }}>
      <div className="uw-machine-editor-grid">
        <label><span>{t("sf.fieldName")}</span><input value={runtimeOwned ? t("settings.thisComputer") : name} onChange={(event) => setName(event.target.value)} readOnly={runtimeOwned} disabled={busy} placeholder={t("sf.machineNamePlaceholder")} /></label>
        <label><span>{t("sf.fieldHost")}</span><input value={host} onChange={(event) => setHost(event.target.value)} readOnly={runtimeOwned} disabled={busy || testing} placeholder="192.168.1.20 or localhost" spellCheck={false} autoCapitalize="none" autoCorrect="off" /></label>
        <label><span>{t("sf.fieldPort")}</span><input value={port} onChange={(event) => setPort(event.target.value.replace(/\D/g, ""))} readOnly={runtimeOwned} disabled={busy || testing} inputMode="numeric" /></label>
        {!runtimeOwned ? <>
          <label><span>{t("sf.fieldUsername")}</span><input value={username} onChange={(event) => setUsername(event.target.value)} disabled={busy || testing} autoComplete="username" spellCheck={false} autoCapitalize="none" autoCorrect="off" /></label>
          <label className="uw-machine-editor-wide"><span>{t("sf.fieldPassword")}</span><input type="password" value={password} onChange={(event) => setPassword(event.target.value)} disabled={busy || testing} autoComplete="current-password" placeholder={savedPassword && !endpointChanged ? t("machine.passwordSaved") : undefined} /></label>
        </> : null}
      </div>
      {runtimeOwned ? <p className="uw-machine-project-roots-note">{t("machine.localConnectionHint")}</p> : null}
      <section className="hr-machine-project-roots" aria-busy={folders.status === "loading"}>
        <h3>{t("settings.projectFolders")}</h3>
        {runtimeOwned ? <>
          <p>{t("machine.foldersSaveHint")}</p>
          {folders.environmentOverride ? <p role="note">{t("settings.projectFoldersOverride", { root: folders.environmentOverride })}</p> : null}
          {folders.status !== "ready" ? <p role={folders.status === "unavailable" ? "alert" : "status"}>{t(folders.status === "loading" ? "settings.projectFoldersLoading" : "settings.projectFoldersError")}</p> : <>
            <ul className="hr-project-roots-list">
              {draftRoots.map((root) => <li key={root}><code className="hr-path-tail" title={root}><bdi>{root}</bdi></code><button type="button" className="uw-manager-button" disabled={busy || Boolean(folders.environmentOverride)} onClick={() => setDraftRoots((current) => current.filter((candidate) => candidate !== root))}>{t("settings.projectFoldersRemove")}</button></li>)}
            </ul>
            {!draftRoots.length ? <p>{t("settings.projectFoldersHint")}</p> : null}
            <div className="hr-project-roots-add">
              <button type="button" className="uw-manager-button" disabled={busy || Boolean(folders.environmentOverride)} onClick={() => void addProjectFolder()}>{t("settings.projectFoldersAdd")}</button>
            </div>
          </>}
        </> : <>
          {folders.status !== "ready" && remoteConnectionChanged ? <p>{t("machine.testFoldersHint")}</p> : <MachineFolderSummary folders={folders} />}
          <p className="uw-machine-project-roots-note">{t("settings.remoteProjectFoldersHint")}</p>
        </>}
        {foldersError ? <p role="alert">{foldersError}</p> : null}
      </section>
      {testResult ? <div className={`uw-machine-test-result ${testResult.ok ? "ok" : "error"}`} role="status">{testResult.text}</div> : null}
      <div className="uw-machine-editor-actions">
        <button type="button" className="uw-manager-button" disabled={busy} onClick={onCancel}>{t("sf.cancel")}</button>
        {!runtimeOwned ? <button type="button" className="uw-manager-button" data-machine-test disabled={!valid || testing || busy} onClick={() => void testConnection()}>{testing ? t("sf.testing") : testResult?.ok ? t("sf.connectedShort") : t("sf.testConnection")}</button> : null}
        <button type="submit" className="uw-manager-button primary" disabled={!valid || busy || (runtimeOwned && (folders.status !== "ready" || !rootsChanged || Boolean(folders.environmentOverride)))}>{saving ? t("machine.saving") : t("sf.saveMachine")}</button>
      </div>
    </form>
  )
}

function MachineManager({
  machines,
  onClose,
  onPersist,
  onScanPairing,
  onOpenSettings,
  pairingBusy = false,
  pairingSuccessRevision = 0,
  pairingSuccessMachineName = null
}: {
  machines: WorkspaceMachine[]
  onClose: () => void
  onPersist: (machines: WorkspaceMachine[]) => void
  onScanPairing?: () => Promise<void>
  onOpenSettings?: () => void
  pairingBusy?: boolean
  pairingSuccessRevision?: number
  pairingSuccessMachineName?: string | null
}) {
  const t = useTranslator()
  // Compact skin: the top bar's magnifier searches machines while this page is open.
  const [machineSearchOpen, setMachineSearchOpen] = useState(false)
  const [machineQuery, setMachineQuery] = useState("")
  const [topbarSlot, setTopbarSlot] = useState<HTMLElement | null>(null)
  useEffect(() => {
    setTopbarSlot(document.getElementById("hr-topbar-home-slot"))
  }, [])
  const machineNeedle = machineQuery.trim().toLowerCase()
  const visibleMachines = machineNeedle
    ? machines.filter((machine) => `${machine.name} ${machine.config.host}:${machine.config.port}`.toLowerCase().includes(machineNeedle))
    : machines
  // Opening Machines is for inspecting the machines you already have. Creating another one is an
  // explicit action, so an asynchronously discovered machine can never leave a stale blank editor
  // open (desktop local runtime, QR pairing, or any future machine source all follow the same rule).
  const [editingID, setEditingID] = useState<string | null>(null)
  const [editingMachine, setEditingMachine] = useState<WorkspaceMachine | null>(null)
  const [editorBusy, setEditorBusy] = useState(false)
  const [machineFolders, setMachineFolders] = useState<Record<string, MachineFolders | undefined>>({})
  const [confirmRemoveID, setConfirmRemoveID] = useState<string | null>(null)
  const [pairingMachineID, setPairingMachineID] = useState<string | null>(null)
  const [completionMachineName, setCompletionMachineName] = useState<string | null>(null)
  const [health, setHealth] = useState<Record<string, MachineManagerHealth<MachineSnapshot> | undefined>>({})
  const probeRequestIDs = useRef<Record<string, number>>({})
  const dialogRef = useRef<HTMLElement>(null)
  const draft = useMemo(() => {
    if (editingID === "new") return { ...createWorkspaceMachine(), name: "" }
    return editingMachine?.id === editingID ? editingMachine : machines.find((candidate) => candidate.id === editingID) ?? null
  }, [editingID, editingMachine, machines])

  const probeMachine = useCallback((machine: WorkspaceMachine) => {
    const requestID = (probeRequestIDs.current[machine.id] || 0) + 1
    probeRequestIDs.current[machine.id] = requestID
    setHealth((current) => ({
      ...current,
      [machine.id]: checkingMachineHealth(current[machine.id])
    }))
    setMachineFolders((current) => ({ ...current, [machine.id]: { status: "loading", roots: [] } }))
    void readMachineFolders(machine).then((folders) => {
      if (probeRequestIDs.current[machine.id] === requestID) setMachineFolders((current) => ({ ...current, [machine.id]: folders }))
    }).catch(() => {
      if (probeRequestIDs.current[machine.id] === requestID) setMachineFolders((current) => ({ ...current, [machine.id]: { status: "unavailable", roots: [] } }))
    })
    void discoverMachine(machine.config).then(
      (snapshot) => {
        if (probeRequestIDs.current[machine.id] !== requestID) return
        setHealth((current) => ({
          ...current,
          [machine.id]: snapshot ? onlineMachineHealth(snapshot) : offlineMachineHealth()
        }))
      },
      (reason: unknown) => {
        if (probeRequestIDs.current[machine.id] !== requestID) return
        setHealth((current) => ({
          ...current,
          [machine.id]: offlineMachineHealth(reason)
        }))
      }
    )
  }, [])

  useEffect(() => {
    const configured = new Set(machines.map((machine) => machine.id))
    setHealth((current) => Object.fromEntries(
      Object.entries(current).filter(([machineID]) => configured.has(machineID))
    ))
    for (const machine of machines) probeMachine(machine)
    return () => {
      for (const machine of machines) {
        probeRequestIDs.current[machine.id] = (probeRequestIDs.current[machine.id] || 0) + 1
      }
    }
  }, [machines, probeMachine])

  const pairingMachine = pairingMachineID ? machines.find((machine) => machine.id === pairingMachineID) ?? null : null
  const dismiss = () => { if (!editorBusy) { if (editingID) setEditingID(null); else onClose() } }
  // The pairing dialog nested in this one owns Escape while it is open: the shared hook would
  // otherwise dismiss the whole Machines dialog underneath it on the same keypress.
  useDialogDismiss(dialogRef, dismiss, { enabled: !pairingMachine })

  useEffect(() => {
    if (pairingSuccessRevision <= 0) return
    // Pairing is authoritative external creation. If the user opened the manual draft only to
    // reach the scanner, do not leave that stale form behind after the machine was added.
    setEditingID(null)
    setConfirmRemoveID(null)
    setCompletionMachineName(pairingSuccessMachineName)
  }, [pairingSuccessRevision, pairingSuccessMachineName])

  // Desktop main routes by host, port and username, so a second machine there would share the first
  // one's profile and password. Elsewhere each machine keeps its own credentials.
  const duplicateOf = (machine: WorkspaceMachine) => isDesktopPlatform()
    ? machines.find((candidate) => candidate.id !== machine.id && !isDesktopLocalMachine(candidate) && sameDesktopEndpoint(candidate.config, machine.config))
    : undefined

  const save = (machine: WorkspaceMachine) => {
    if (isDesktopLocalMachine(machine)) return
    if (editingID === "new") {
      onPersist([...machines, machine])
      setCompletionMachineName(machine.name)
    } else {
      onPersist(machines.map((candidate) => candidate.id === machine.id ? machine : candidate))
    }
    setEditingID(null)
  }

  // window.confirm is a blocking native dialog that the Android WebView renders as a bare,
  // unstyled system alert on top of the app. An inline confirmation stays inside the product.
  const remove = (machine: WorkspaceMachine) => {
    if (isDesktopLocalMachine(machine)) return
    onPersist(machines.filter((candidate) => candidate.id !== machine.id))
    setConfirmRemoveID(null)
    if (editingID === machine.id) setEditingID(null)
  }

  const availableCount = availableMachineAgentCount(health)

  return (
    <div className="uw-manager-backdrop" role="presentation" onMouseDown={dismiss}>
      <section className="uw-machine-manager" role="dialog" aria-modal="true" aria-label={draft ? t(editingID === "new" ? "sf.addMachine" : "machine.editTitle") : t("sf.machines")} ref={dialogRef} onMouseDown={(event) => event.stopPropagation()}>
        <header className="uw-machine-manager-header">
          <div><h2>{draft ? t(editingID === "new" ? "sf.addMachine" : "machine.editTitle") : t("sf.machines")}</h2><p>{draft ? isDesktopLocalMachine(draft) ? t("settings.thisComputer") : draft.name || t("sf.machinesSubtitle") : t("sf.machinesSubtitle")}</p></div>
          <button type="button" className="uw-manager-close" disabled={editorBusy} onClick={dismiss} aria-label={t("sf.close")}>×</button>
        </header>
        <div className="uw-machine-manager-body">
          <div className="uw-machine-overview" hidden={Boolean(draft)}>
          {completionMachineName ? (
            <div className="uw-machine-manager-success" role="status" aria-live="polite">
              <div>
                <strong>{t("sf.machineAddedTitle", { name: completionMachineName })}</strong>
                <span>{t("sf.machineAddedBody")}</span>
              </div>
              <div className="uw-machine-manager-success-actions">
                <button type="button" className="uw-manager-button primary" data-machine-view-sessions onClick={onClose}>
                  {t("sf.viewSessions")}
                </button>
                {onScanPairing ? (
                  <button type="button" className="uw-manager-button" data-machine-pairing-scan disabled={pairingBusy} onClick={() => void onScanPairing()}>
                    {pairingBusy ? t("sf.openingScanner") : t("sf.scanAnotherMachine")}
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}
          {machines.length === 0 && editingID !== "new" ? (
            <div className="uw-machine-manager-empty">
              <strong>{t("sf.noMachinesConfigured")}</strong>
              <span>{t("sf.noMachinesBody")}</span>
              <div className="uw-machine-onboarding-actions">
                {onScanPairing ? (
                  <button type="button" className="uw-manager-button primary" data-machine-pairing-scan disabled={pairingBusy} onClick={() => void onScanPairing()}>
                    {pairingBusy ? t("sf.openingScanner") : t("sf.scanMachineQR")}
                  </button>
                ) : null}
                <button type="button" className="uw-manager-button" onClick={() => { setCompletionMachineName(null); setEditingID("new") }}>{t("sf.addManually")}</button>
              </div>
            </div>
          ) : null}
          {machineSearchOpen ? (
            <label className="hr-machine-search">
              <SearchIcon size={14} />
              <input
                type="search"
                autoFocus
                value={machineQuery}
                onChange={(event) => setMachineQuery(event.target.value)}
                onKeyDown={(event) => { if (event.key === "Escape") { setMachineQuery(""); setMachineSearchOpen(false) } }}
                placeholder={t("sf.searchMachines")}
                aria-label={t("sf.searchMachines")}
              />
            </label>
          ) : null}
          {topbarSlot ? createPortal(
            <button
              type="button"
              className={`tdw-icon-button hr-topbar-search hr-topbar-machine-search${machineSearchOpen || machineQuery ? " active" : ""}`}
              onClick={() => setMachineSearchOpen((open) => !open)}
              aria-label={t("sf.searchMachines")}
              aria-expanded={machineSearchOpen}
              title={t("sf.searchMachines")}
            >
              <SearchIcon size={16} />
            </button>,
            topbarSlot
          ) : null}
          {visibleMachines.map((machine) => {
            const check = health[machine.id]
            const state = check?.state || "checking"
            const snapshot = check?.snapshot
            const error = check?.state === "offline" ? check.error : undefined
            const runtimeOwned = isDesktopLocalMachine(machine)
            return (
              <div className="uw-machine-config-card" data-machine-state={state} data-runtime-owned={runtimeOwned || undefined} key={machine.id}>
                <div className="uw-machine-config-main">
                  <div className="uw-machine-card-header">
                    <strong>{runtimeOwned ? snapshot?.machine.name || t("settings.thisComputer") : machine.name}</strong>
                    {runtimeOwned ? <small className="uw-machine-runtime-owned">{t("settings.thisComputer")} · {t("machine.managedByApp")}</small> : null}
                    <small className={`uw-machine-connection-state ${state}`} aria-live="polite">
                      <i aria-hidden="true" />
                      {state === "checking"
                        ? t("sf.checkingAgents")
                        : state === "online"
                          ? t("sf.agentsDetected", { count: snapshot?.agents.length || 0 })
                          : t("sf.machineUnavailable")}
                    </small>
                  </div>
                  <dl className="uw-machine-card-facts">
                    <div>
                      <dt>{t("pair.address")}</dt>
                      <dd><code>{machine.config.host}:{machine.config.port}</code></dd>
                    </div>
                  </dl>
                  {state === "offline" ? (
                    <small className="uw-machine-connection-error" role="status">
                      {error ? machineConnectionErrorText(error, t) : t("sf.notADaemon")}
                    </small>
                  ) : null}
                  {snapshot?.agents.length ? <div className="uw-machine-harness-list">{snapshot.agents.map((agent) => <span className="uw-machine-harness" key={agent.id}><i className={agent.state} aria-hidden="true" />{harnessIconUrl(agent.backend) ? <img className="uw-machine-harness-icon" src={harnessIconUrl(agent.backend)} alt="" /> : null}<strong>{agent.label}</strong><small>{machineAgentStateLabel(agent.state, t)}{agent.processID ? ` · PID ${agent.processID}` : ""}</small></span>)}</div> : null}
                  <MachineFolderSummary folders={machineFolders[machine.id]} />
                </div>
                <div className="uw-machine-config-actions">
                  {confirmRemoveID === machine.id && !runtimeOwned ? (
                    <>
                      <span className="uw-machine-confirm" role="alert">{t("sf.removeQuestion", { name: machine.name })}</span>
                      <button type="button" className="uw-manager-button" onClick={() => setConfirmRemoveID(null)}>{t("sf.keep")}</button>
                      <button type="button" className="uw-manager-button danger" data-autofocus onClick={() => remove(machine)}>{t("sf.remove")}</button>
                    </>
                  ) : (
                    <>
                      {state === "offline" ? <button type="button" className="uw-manager-button" data-machine-retry onClick={() => probeMachine(machine)}>{t("sf.retry")}</button> : null}
                      <button type="button" className="uw-manager-button" data-machine-pair-phone onClick={() => setPairingMachineID(machine.id)} title={t("pair.action")}><PhoneIcon size={15} className="uw-button-icon" /><span className="uw-button-text">{t("pair.action")}</span></button>
                      <button type="button" className="uw-manager-button" data-machine-edit onClick={() => { setCompletionMachineName(null); setEditingMachine(machine); setEditingID(machine.id) }} title={t("sf.edit")}><PencilIcon size={15} className="uw-button-icon" /><span className="uw-button-text">{t("sf.edit")}</span></button>
                      {!runtimeOwned ? (
                        <>
                          <button type="button" className="uw-manager-button danger" onClick={() => setConfirmRemoveID(machine.id)} title={t("sf.remove")}><TrashIcon size={15} className="uw-button-icon" /><span className="uw-button-text">{t("sf.remove")}</span></button>
                        </>
                      ) : null}
                    </>
                  )}
                </div>
              </div>
            )
          })}
          </div>
          {draft ? <MachineEditor key={draft.id} machine={draft} duplicateOf={duplicateOf} onCancel={() => setEditingID(null)} onSave={save} onBusyChange={setEditorBusy} onFoldersSaved={(machine, folders) => {
            setMachineFolders((current) => ({ ...current, [machine.id]: folders }))
            setEditingID(null)
          }} /> : null}
        </div>
        <footer className="uw-machine-manager-footer" hidden={Boolean(draft)}>
          <span>{t("sf.managerFooter", { machines: machines.length, agents: availableCount })}</span>
          {machines.length > 0 ? (
            <div className="uw-machine-manager-footer-actions">
              {onScanPairing ? (
                <button type="button" className="uw-manager-button" data-machine-pairing-scan disabled={pairingBusy} onClick={() => void onScanPairing()}>
                  {pairingBusy ? t("sf.openingScanner") : t("sf.scanAnotherMachine")}
                </button>
              ) : null}
              <button type="button" className="uw-manager-button primary" onClick={() => { setCompletionMachineName(null); setEditingID("new") }}>+ {t("sf.addMachineAction")}</button>
            </div>
          ) : null}
        </footer>
        {pairingMachine ? <MachinePairingDialog machine={pairingMachine} onClose={() => setPairingMachineID(null)} onOpenSettings={isDesktopLocalMachine(pairingMachine) ? onOpenSettings : undefined} /> : null}
      </section>
    </div>
  )
}

function MobileSettingsPage({ onClose, onOpenPlugins }: { onClose: () => void; onOpenPlugins: () => void }) {
  const [language, setLanguage] = useState<LanguageCode>(loadLanguage)
  const [theme, setTheme] = useState<ThemePreference>(loadThemePreference)
  const [skin, setSkin] = useState<SkinPreference>(loadSkinPreference)
  const [recents, setRecents] = useState(loadRecentsEnabled)
  const [hideRules, setHideRules] = useState(loadHideRules)
  const [newRuleText, setNewRuleText] = useState("")
  const [rulesModalOpen, setRulesModalOpen] = useState(false)
  const [skinGalleryOpen, setSkinGalleryOpen] = useState(false)
  const [editingRuleIndex, setEditingRuleIndex] = useState<number | null>(null)
  function resetRuleForm() {
    setEditingRuleIndex(null)
    setNewRuleText("")
  }
  function startEditingRule(index: number) {
    const rule = hideRules.rules[index]
    if (rule === undefined) return
    setEditingRuleIndex(index)
    setNewRuleText(rule)
  }
  function changeHideRules(next: { enabled?: boolean; rules?: string[] }) {
    const rules = { enabled: next.enabled ?? hideRules.enabled, rules: next.rules ?? hideRules.rules }
    setHideRules(rules)
    persistHideRules(rules)
  }
  function addHideRule() {
    const text = newRuleText.trim()
    if (!text) return
    changeHideRules({
      rules: editingRuleIndex === null
        ? [...hideRules.rules, text]
        : hideRules.rules.map((current, index) => index === editingRuleIndex ? text : current)
    })
    resetRuleForm()
  }
  function removeHideRule(index: number) {
    changeHideRules({ rules: hideRules.rules.filter((_, position) => position !== index) })
    if (editingRuleIndex === index) resetRuleForm()
    else if (editingRuleIndex !== null && index < editingRuleIndex) setEditingRuleIndex(editingRuleIndex - 1)
  }
  const [activity, setActivity] = useState<ActivityPreferences>(loadActivityPreferences)
  // The local daemon's network exposure is an app-level setting: only the desktop shell has an
  // embedded runtime to configure, so a missing bridge hides the section instead of explaining it.
  const [network, setNetwork] = useState<{ lanPairing: boolean } | null>(null)
  const [networkBusy, setNetworkBusy] = useState(false)
  const [networkError, setNetworkError] = useState<string | null>(null)
  const [update, setUpdate] = useState<DesktopUpdateStatus | null>(null)
  const [updateBusy, setUpdateBusy] = useState(false)
  const [backgroundBusy, setBackgroundBusy] = useState(false)
  const [backgroundResult, setBackgroundResult] = useState<"restored" | "noMachines" | "unavailable" | null>(null)
  const t = useMemo(() => createTranslator(language), [language])
  const pageRef = useRef<HTMLElement>(null)
  useDialogDismiss(pageRef, onClose, { autoFocus: false })

  useEffect(() => {
    let cancelled = false
    void desktopNetworkSettings().then((state) => {
      if (!cancelled && state) setNetwork({ lanPairing: state.lanPairing })
    }).catch(() => {})
    void desktopUpdateStatus().then((state) => {
      if (!cancelled && state) setUpdate(state)
    }).catch(() => {})
    return () => { cancelled = true }
  }, [])

  async function refreshUpdate() {
    setUpdateBusy(true)
    try { setUpdate(await desktopUpdateStatus(true)) }
    catch { setUpdate({ status: "error", currentVersion: update?.currentVersion ?? "" }) }
    finally { setUpdateBusy(false) }
  }

  async function showBackgroundNotification() {
    if (backgroundBusy) return
    setBackgroundBusy(true)
    setBackgroundResult(null)
    try {
      const status = await restoreBackgroundAttentionNotification()
      if (!status) setBackgroundResult("unavailable")
      else if (status.configuredMachines === 0) setBackgroundResult("noMachines")
      else setBackgroundResult(status.running ? "restored" : "unavailable")
    } catch {
      setBackgroundResult("unavailable")
    } finally {
      setBackgroundBusy(false)
    }
  }

  /**
   * LAN pairing applies immediately: there is no separate save. The main process shows the native
   * confirmation, restarts the local runtime when the user accepts, and answers with the state that
   * is true now. The toggle is always re-synced from that answer, so a cancelled dialog snaps back.
   */
  async function toggleLocalNetworkPairing(enabled: boolean) {
    if (networkBusy) return
    setNetworkBusy(true)
    setNetworkError(null)
    try {
      const result = await setDesktopNetworkSettings(enabled)
      if (!result) throw new Error(t("machine.networkPairingError"))
      setNetwork({ lanPairing: result.lanPairing })
    } catch (error) {
      setNetwork((current) => (current ? { ...current } : current))
      setNetworkError(error instanceof Error ? error.message : t("machine.networkPairingError"))
    } finally { setNetworkBusy(false) }
  }

  function changeLanguage(value: string) {
    const next = languageOptions.find((option) => option.code === value)?.code
    if (!next) return
    setLanguage(next)
    persistLanguage(next)
  }

  function changeActivity(change: Partial<ActivityPreferences>) {
    const next = { ...activity, ...change }
    setActivity(next)
    persistActivityPreferences(next)
  }

  function changeSkin(value: string) {
    if (!isSkinPreference(value)) return
    setSkin(value)
    persistSkinPreference(value)
  }

  function changeTheme(value: string) {
    if (!isThemePreference(value)) return
    setTheme(value)
    persistThemePreference(value)
  }

  return (
    <div className="hr-session-settings-backdrop" role="presentation" onMouseDown={onClose}>
      <section className="hr-mobile-settings-page hr-session-settings-page" role="dialog" aria-modal="true" aria-label={t("nav.settings")} ref={pageRef} onMouseDown={(event) => event.stopPropagation()}>
        <header>
          <div><span>Harness Remote</span><h2>{t("nav.settings")}</h2></div>
          <button type="button" onClick={onClose} aria-label={t("action.close")}>×</button>
        </header>
        <div className="hr-mobile-settings-body">
          <div className="hr-mobile-settings-group">
            <span>{t("sf.interface")}</span>
            <label data-icon="theme"><strong>{t("settings.theme")}</strong><select value={theme} onChange={(event) => changeTheme(event.target.value)}><option value="system">{t("settings.themeSystem")}</option><option value="light">{t("settings.themeLight")}</option><option value="dark">{t("settings.themeDark")}</option></select></label>
            <button type="button" className="hr-settings-row-button" data-icon="skin" onClick={() => setSkinGalleryOpen(true)}>
              <strong>{t("settings.skin")}</strong>
              <span>{t(SKINS.find((option) => option.id === skin)?.nameKey ?? "settings.skinClassic")} ›</span>
            </button>
            {skinGalleryOpen ? <SkinGalleryModal t={t} skin={skin} onSkinChange={changeSkin} onClose={() => setSkinGalleryOpen(false)} /> : null}
            {activeSkin(skin) === "compact" ? (
              <>
              <label data-icon="recents"><strong>{t("settings.recents")}</strong><select value={recents ? "on" : "off"} onChange={(event) => { const next = event.target.value === "on"; setRecents(next); persistRecentsEnabled(next) }}><option value="on">{t("settings.recentsOn")}</option><option value="off">{t("settings.recentsOff")}</option></select></label>
              <label data-icon="hide"><strong>{t("settings.hideAuto")}</strong><select value={hideRules.enabled ? "on" : "off"} onChange={(event) => changeHideRules({ enabled: event.target.value === "on" })}><option value="on">{t("settings.recentsOn")}</option><option value="off">{t("settings.recentsOff")}</option></select></label>
              {hideRules.enabled ? (
                <button type="button" className="hr-settings-row-button" data-icon="rules" onClick={() => { resetRuleForm(); setRulesModalOpen(true) }}>
                  <strong>{t("settings.hideRules")}</strong>
                  <span>{t("settings.hideRulesCount", { count: hideRules.rules.length })} ›</span>
                </button>
              ) : null}
              </>
            ) : null}
            {rulesModalOpen ? (
              <>
                <button type="button" className="hr-rules-modal-backdrop" aria-label={t("action.close")} onClick={() => setRulesModalOpen(false)} />
                <section className="hr-rules-modal" role="dialog" aria-modal="true" aria-label={t("settings.hideRules")}>
                  <header>
                    <strong>{t("settings.hideRules")}</strong>
                    <button type="button" aria-label={t("action.close")} onClick={() => setRulesModalOpen(false)}>×</button>
                  </header>
                  <small>{t("settings.hideHint")}</small>
                  <table className="hr-rules-table">
                    <thead>
                      <tr>
                        <th scope="col">{t("settings.hideColumnText")}</th>
                        <th scope="col" className="hr-rules-actions">{t("settings.hideColumnActions")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {hideRules.rules.map((rule, index) => (
                        <tr key={`${rule}:${index}`} className={editingRuleIndex === index ? "editing" : undefined}>
                          <td title={rule}>{rule}</td>
                          <td className="hr-rules-actions">
                            <button type="button" aria-label={`${t("settings.hideEdit")}: ${rule}`} title={t("settings.hideEdit")} onClick={() => startEditingRule(index)}><PencilIcon size={15} /></button>
                            <button type="button" className="danger" aria-label={`${t("settings.hideRemove")}: ${rule}`} title={t("settings.hideRemove")} onClick={() => removeHideRule(index)}><TrashIcon size={15} /></button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <form className="hr-settings-hide-add" onSubmit={(event) => { event.preventDefault(); addHideRule() }}>
                    <input value={newRuleText} onChange={(event) => setNewRuleText(event.target.value)} placeholder={t("settings.hidePlaceholder")} aria-label={t("settings.hidePlaceholder")} autoCapitalize="off" autoCorrect="off" spellCheck={false} />
                    <button type="submit" disabled={!newRuleText.trim()}>{editingRuleIndex === null ? t("settings.hideAdd") : t("settings.hideSave")}</button>
                    {editingRuleIndex !== null ? <button type="button" className="hr-rule-cancel" onClick={resetRuleForm}>{t("settings.hideCancelEdit")}</button> : null}
                  </form>
                </section>
              </>
            ) : null}
            <label data-icon="language"><strong>{t("settings.language")}</strong><select value={language} onChange={(event) => changeLanguage(event.target.value)}>{languageOptions.map((option) => <option value={option.code} key={option.code}>{option.label}</option>)}</select></label>
          </div>
          <p>{t("sf.appearanceShared")}</p>
          <NotificationSettingsGroup t={t} />
          {Capacitor.getPlatform() === "android" ? (
            <div className="hr-mobile-settings-group" data-settings-background>
              <span>{t("settings.backgroundTitle")}</span>
              <button
                type="button"
                className="hr-settings-row-button"
                data-icon="live"
                data-multiline
                disabled={backgroundBusy}
                onClick={() => void showBackgroundNotification()}
              >
                <span className="hr-settings-row-copy">
                  <strong>{t("settings.backgroundShow")}</strong>
                  <span role="status" aria-live="polite">
                    {backgroundBusy
                      ? "…"
                      : backgroundResult === "restored"
                        ? t("settings.backgroundRestored")
                        : backgroundResult === "noMachines"
                          ? t("sf.noMachinesConfigured")
                          : backgroundResult === "unavailable"
                            ? t("settings.backgroundUnavailable")
                            : t("settings.backgroundHint")}
                  </span>
                </span>
              </button>
            </div>
          ) : null}
          <div className="hr-mobile-settings-group" data-settings-activity>
            <span>{t("settings.activityTitle")}</span>
            <label data-icon="live"><strong>{t("settings.activityLive")}</strong><select value={activity.live} onChange={(event) => changeActivity({ live: event.target.value as LiveActivityMode })}>{LIVE_ACTIVITY_MODES.map((mode) => <option value={mode} key={mode}>{t(`settings.activityLive.${mode}`)}</option>)}</select></label>
            <label data-icon="finished"><strong>{t("settings.activityFinished")}</strong><select value={activity.finished} onChange={(event) => changeActivity({ finished: event.target.value as FinishedActivityMode })}>{FINISHED_ACTIVITY_MODES.map((mode) => <option value={mode} key={mode}>{t(`settings.activityFinished.${mode}`)}</option>)}</select></label>
            <label data-icon="reasoning"><strong>{t("settings.activityReasoning")}</strong><select value={activity.reasoning} onChange={(event) => changeActivity({ reasoning: event.target.value as ReasoningMode })}>{REASONING_MODES.map((mode) => <option value={mode} key={mode}>{t(`settings.activityReasoning.${mode}`)}</option>)}</select></label>
          </div>
          <p>{t("settings.activityHint")}</p>
          <div className="hr-mobile-settings-group" data-settings-plugins>
            <span>{t("settings.plugins")}</span>
            <button type="button" className="hr-settings-row-button" data-icon="plugins" onClick={onOpenPlugins}>
              <strong>{t("settings.plugins")}</strong>
              <span>{t("settings.pluginsHint")} ›</span>
            </button>
          </div>
          <AboutSection t={t} skin={skin} onSkinChange={changeSkin} />
          {network ? (
            <div className="hr-mobile-settings-group">
              <span>{t("machine.networkPairingTitle")}</span>
              <label>
                <strong>{t("machine.networkPairingEnable")}</strong>
                <input
                  type="checkbox"
                  data-settings-network-pairing
                  checked={network.lanPairing}
                  disabled={networkBusy}
                  onChange={(event) => void toggleLocalNetworkPairing(event.target.checked)}
                />
              </label>
              <p>{t("machine.networkPairingHint")}</p>
              {networkError ? <p role="alert">{networkError}</p> : null}
            </div>
          ) : null}
          {update ? (
            <div className="hr-mobile-settings-group" data-settings-update>
              <span>{t("settings.updatesTitle")}</span>
              <p role="status">{update.status === "available"
                ? t("settings.updateAvailable", { version: update.latestVersion })
                : update.status === "current"
                  ? t("settings.updateCurrent", { version: update.currentVersion })
                  : t("settings.updateError")}</p>
              <div>
                {update.status === "available" ? <button type="button" className="tdw-button primary" onClick={() => void openDesktopUpdate()}>{t("settings.updateDownload")}</button> : null}
                <button type="button" className="tdw-button" disabled={updateBusy} onClick={() => void refreshUpdate()}>{t("settings.updateCheck")}</button>
              </div>
            </div>
          ) : null}
        </div>
        <footer><button type="button" className="tdw-button primary" onClick={onClose}>{t("action.close")}</button></footer>
      </section>
    </div>
  )
}

function projectLabel(directory: string): string {
  const parts = directory.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] || directory || "Unknown Project"
}
function compactNumber(value: number): string {
  if (value >= 1_000_000) return `${Math.round(value / 100_000) / 10}M`
  if (value >= 1_000) return `${Math.round(value / 100) / 10}k`
  return String(value)
}



function NativeSessionsWorkspace({
  machines,
  machinesLoading,
  onManageMachines,
  onManageSettings,
  onOpenPlugins,
  onAttentionCountChange
}: {
  machines: WorkspaceMachine[]
  machinesLoading: boolean
  onManageMachines: () => void
  onManageSettings: () => void
  onOpenPlugins: (machineID?: string) => void
  onAttentionCountChange: (count: number) => void
}) {
  const t = useTranslator()
  // What is waiting for the user - input requests and finished replies not opened yet - shows in
  // the window title, the one place it is visible while Harness Remote is a background tab.
  const [waitingCounts, setWaitingCounts] = useState({ attention: 0, ready: 0 })
  const handleAttentionCountChange = useCallback((count: number) => {
    onAttentionCountChange(count)
    setWaitingCounts((current) => current.attention === count ? current : { ...current, attention: count })
  }, [onAttentionCountChange])
  const handleUnseenReadyCountChange = useCallback((count: number) => {
    setWaitingCounts((current) => current.ready === count ? current : { ...current, ready: count })
  }, [])
  const baseTitleRef = useRef(typeof document === "undefined" ? "" : document.title)
  useEffect(() => {
    const waiting = waitingCounts.attention + waitingCounts.ready
    document.title = waiting ? `(${waiting}) ${baseTitleRef.current}` : baseTitleRef.current
  }, [waitingCounts])
  useEffect(() => () => { document.title = baseTitleRef.current }, [])
  const [runtimes, setRuntimes] = useState<NativeMachineRuntime[]>(() =>
    machines.map((machine) => ({ machine, snapshot: null, state: "loading", consecutiveFailures: 0 }))
  )
  const runtimesRef = useRef(runtimes)
  runtimesRef.current = runtimes
  const [loaded, setLoaded] = useState(machines.length === 0)
  // Automatic probes keep the machine data current, but they are not a user-visible refresh. Only
  // an explicit refresh owns a progress indicator in the toolbar (or on the offline retry action).
  const [machineRefreshPending, setMachineRefreshPending] = useState(false)
  const [sessionRefreshPending, setSessionRefreshPending] = useState(false)
  const [refreshOrigin, setRefreshOrigin] = useState<"toolbar" | "offline" | null>(null)
  const [revision, setRevision] = useState(0)
  // Which machines currently hold a live event stream. A streaming machine reports its own changes,
  // so it does not need the discovery timer; one that does not stream still does.
  const [liveMachines, setLiveMachines] = useState<Record<string, boolean>>({})
  const [reconnectingStreams, setReconnectingStreams] = useState<Record<string, boolean>>({})
  const [selected, setSelected] = useState<NativeSessionSurfaceTarget | null>(null)
  // Every explicit open of a Session surface is a new view. It lets the conversation retire the
  // "getting started" label that belonged to a Send made in an earlier view, even when the phone rail
  // kept the very same Session mounted instead of remounting it.
  const [sessionViewRevision, setSessionViewRevision] = useState(0)
  const [selectedState, setSelectedState] = useState<NativeSessionVisualState | undefined>(undefined)
  const [selectedLinks, setSelectedLinks] = useState<NativeSessionLink[]>([])
  const [lineageError, setLineageError] = useState<string | null>(null)
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false)
  // A native metadata mutation happens outside the discovery cycle. Machine polling can legitimately
  // return an identical snapshot, so the Session list needs an explicit signal to re-read its
  // Sessions after a rename or delete instead of waiting up to 30s for its own refresh.
  const [listRevision, setListRevision] = useState(0)
  // Only an explicit user refresh may treat a successful first-page read as authoritative absence.
  // Automatic lifecycle refreshes keep this token stable so transient omissions cannot make active
  // Sessions disappear from the rail.
  const [authoritativeListRevision, setAuthoritativeListRevision] = useState(0)
  // A successful DELETE is authoritative before the next Session-index read completes. Keep that
  // stale rail row as a disabled "Deleting..." tombstone instead of briefly presenting it as usable.
  const [deletingSessionKeys, setDeletingSessionKeys] = useState<Set<string>>(() => new Set())
  // Paginated discovery cannot re-read every cached older page after DELETE. Once the server accepts
  // the mutation, suppress that exact native identity from retained pages for this app lifetime.
  const [deletedSessionKeys, setDeletedSessionKeys] = useState<Set<string>>(() => new Set())
  // Plugins are machine-local. Follow the Session in view so a remote machine's allowance is the one
  // on screen; otherwise prefer This computer, then the first configured machine.
  const pluginMachine = useMemo(() => {
    const preferred = selected
      ? runtimes.find((runtime) => runtime.machine.id === selected.machineID || runtime.snapshot?.machine.id === selected.machineID)?.machine
      : undefined
    return preferredPluginMachine(machines, preferred, isDesktopLocalMachine)
  }, [machines, runtimes, selected])
  const pluginSnapshot = usePluginSnapshot(pluginMachine)
  const pluginViewPlugins = useMemo(() => activePlugins(pluginSnapshot.snapshot), [pluginSnapshot.snapshot])
  // Machines answering is only the first half of starting up; the Session list is the half the user
  // is actually waiting for. See the startup states below.
  const [sessionsDiscovered, setSessionsDiscovered] = useState(machines.length === 0)
  const [railWidth, setRailWidth] = useState<number | null>(loadRailWidth)
  const [sessionFocusMode, setSessionFocusMode] = useState(loadSessionFocusMode)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const refreshGeneration = useRef(0)
  const pendingSessionRefreshToken = useRef<number | null>(null)

  const requestRefresh = useCallback((origin: "toolbar" | "offline" = "toolbar") => {
    // Machine discovery and the Session index are separate refresh loops. Refreshing only the
    // machine snapshot can preserve an identical runtime and previously left the visible list
    // unchanged, making the command appear to do nothing.
    setRefreshOrigin(origin)
    setMachineRefreshPending(true)
    setRevision((value) => value + 1)
    setAuthoritativeListRevision((value) => value + 1)
    setListRevision((value) => {
      const next = value + 1
      pendingSessionRefreshToken.current = next
      setSessionRefreshPending(true)
      return next
    })
  }, [])

  const completeSessionRefresh = useCallback((refreshToken: number) => {
    if (pendingSessionRefreshToken.current === null || refreshToken < pendingSessionRefreshToken.current) return
    pendingSessionRefreshToken.current = null
    setSessionRefreshPending(false)
  }, [])

  useEffect(() => {
    if (railWidth === null) return
    try { localStorage.setItem(RAIL_WIDTH_STORAGE_KEY, String(railWidth)) } catch { /* private mode keeps the session's width */ }
  }, [railWidth])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault()
        setPaletteOpen((open) => !open)
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [])

  const resizeRail = useCallback((next: number) => {
    setRailWidth(clampRailWidth(next))
  }, [])

  const startRailDrag = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault()
    const origin = event.currentTarget.parentElement?.getBoundingClientRect().left ?? 0
    const onMove = (move: globalThis.PointerEvent) => resizeRail(move.clientX - origin)
    const onUp = () => {
      window.removeEventListener("pointermove", onMove)
      window.removeEventListener("pointerup", onUp)
      document.body.style.removeProperty("cursor")
      document.body.style.removeProperty("user-select")
    }
    // Without these the drag selects the transcript text it passes over, and the cursor flickers
    // back to the default every time the pointer leaves the 10px handle.
    document.body.style.cursor = "col-resize"
    document.body.style.userSelect = "none"
    window.addEventListener("pointermove", onMove)
    window.addEventListener("pointerup", onUp)
  }, [resizeRail])

  useEffect(() => {
    const generation = ++refreshGeneration.current
    let cancelled = false
    if (machines.length === 0) {
      setRuntimes([])
      setLoaded(true)
      setMachineRefreshPending(false)
      return
    }

    // Keep the configuration from before this discovery pass. The state updater below immediately
    // installs the new machine object, so consulting runtimesRef from the failed request would make
    // every attempt look like the same endpoint and could retain a stale, successful snapshot.
    const previousRuntimes = new Map(runtimesRef.current.map((runtime) => [runtime.machine.id, runtime]))
    setRuntimes((current) => reuseList(current, machines.map((machine) => {
      const previous = current.find((runtime) => runtime.machine.id === machine.id)
      return previous && sameMachineConnection(previous.machine.config, machine.config)
        ? { ...previous, machine }
        : { machine, snapshot: null, state: "loading", consecutiveFailures: 0 }
    })))

    // Each machine settles (and is applied to `runtimes`) independently, as soon as its own probe
    // finishes, instead of all at once after every machine answers. A single unreachable machine
    // used to hold the whole array back in `Promise.all` until its own ~12s+retry timeout expired,
    // freezing "Connecting to your machines..." for every already-online machine too.
    void Promise.all(machines.map(async (machine): Promise<NativeMachineRuntime> => {
      let result: NativeMachineRuntime
      try {
        const snapshot = await discoverMachineWithRetry(machine.config)
        if (snapshot) migrateNativeSessionMachineStorage(machine.id, snapshot.machine.id)
        result = snapshot
          ? { machine, snapshot, state: "online", consecutiveFailures: 0 }
          : { machine, snapshot: null, state: "offline", error: "This endpoint is not a Harness machine daemon.", consecutiveFailures: MACHINE_OFFLINE_FAILURE_THRESHOLD }
      } catch (reason) {
        const error = reason instanceof Error ? reason.message : String(reason)
        const previous = previousRuntimes.get(machine.id)
        const sameEndpoint = Boolean(previous && sameMachineConnection(previous.machine.config, machine.config))
        const consecutiveFailures = (previous?.consecutiveFailures || 0) + 1
        result = sameEndpoint && previous?.snapshot && consecutiveFailures < MACHINE_OFFLINE_FAILURE_THRESHOLD
          ? { ...previous, machine, state: "online", error, consecutiveFailures }
          : { machine, snapshot: null, state: "offline", error, consecutiveFailures }
      }
      if (!cancelled && refreshGeneration.current === generation) {
        setRuntimes((current) => reuseList(current, current.map((runtime) =>
          runtime.machine.id === machine.id ? result : runtime
        )))
      }
      return result
    })).finally(() => {
      if (!cancelled && refreshGeneration.current === generation) {
        setLoaded(true)
        setMachineRefreshPending(false)
      }
    })
    return () => { cancelled = true }
  }, [machines, revision])

  const reconnectingCount = runtimes.filter((runtime) =>
    runtime.state === "online" && Boolean(runtime.snapshot) && Boolean(runtime.error)
  ).length

  // Endpoint identity, not array identity: the parent rebuilds the machine list on every persist,
  // and re-subscribing on each render would tear down healthy streams.
  const streamEndpoints = machines
    .map((machine) => [machine.id, machine.config.host, machine.config.port, machine.config.username, machine.config.password, machine.config.agentId || ""].join("\u0000"))
    .join("\u0001")
  const streamTargets = useMemo(
    () => machines.map((machine) => ({ id: machine.id, config: machine.config })),
    // Deliberately keyed by the endpoint signature above, not by the array identity.
    [streamEndpoints]
  )

  useEffect(() => {
    if (streamTargets.length === 0) {
      setLiveMachines({})
      setReconnectingStreams({})
      return
    }
    const limiter = createBurstLimiter(MACHINE_LIVE_REFRESH_BURST_MS)
    const refresh = () => setRevision((value) => value + 1)
    const subscriptions = streamTargets.map(({ id, config }) => subscribeTaskDeskLiveEvents({
      config,
      onEvent: () => limiter.request(refresh),
      onStatus: (status) => {
        const connected = status.type === "connected"
        const reconnecting = isStreamReconnecting(status.type)
        setLiveMachines((current) => current[id] === connected ? current : { ...current, [id]: connected })
        setReconnectingStreams((current) => current[id] === reconnecting ? current : { ...current, [id]: reconnecting })
        // A stream that just came back was silent for however long it was down, so the snapshot it
        // would otherwise wait for the timer to fetch is already stale.
        if (connected) limiter.request(refresh)
      }
    }))
    return () => {
      limiter.cancel()
      for (const subscription of subscriptions) subscription.close()
    }
  }, [streamTargets])

  // A stream for an unreachable machine reconnects on its own schedule. Polling it every 1.5s can
  // repeatedly cancel the browser's 12s machine probe before it settles, leaving Refresh visibly
  // active forever. Reserve the fast cadence for a machine that was actually online and is now
  // recovering; an offline saved endpoint remains on the normal safety-net cadence. The check is per
  // machine: one reachable machine beside an offline one used to keep the 1.5s cadence on for good,
  // and every tick restarted the Session index read, so harnesses that answer in a few seconds
  // never left "Starting…".
  const reconnectingStreamCount = recoveringStreamCount(streamTargets.map(({ id }) => id), reconnectingStreams, runtimes)

  useEffect(() => {
    if (!loaded) return
    const interval = machinePollIntervalMs({
      reconnecting: reconnectingCount > 0 || reconnectingStreamCount > 0,
      machineCount: streamTargets.length,
      connectedStreamCount: streamTargets.filter(({ id }) => liveMachines[id]).length,
      unsettledAgents: runtimes.some((runtime) => runtime.state === "online"
        && runtime.snapshot?.agents.some((agent) => agent.state === "unavailable"))
    })
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        setRevision((value) => value + 1)
        // Another client (notably the phone) can delete or stop a Session without emitting a live
        // event into this window. Refresh the index on the same cadence so the desktop rail converges.
        setListRevision((value) => value + 1)
      }
    }, interval)
    const onVisibility = () => {
      if (document.visibilityState !== "visible") return
      // The phone may have slept through a turn's terminal edge while the tab was hidden. A streamed
      // busy status is only a short bridge across an event/index race, so on resume it is dropped and
      // the rail is told to re-read native truth immediately instead of waiting out its own interval.
      clearSessionIndexLiveStatuses()
      setRevision((value) => value + 1)
      setListRevision((value) => value + 1)
    }
    document.addEventListener("visibilitychange", onVisibility)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener("visibilitychange", onVisibility)
    }
  }, [loaded, reconnectingCount, reconnectingStreamCount, streamTargets, liveMachines, runtimes])

  const onlineCount = runtimes.filter((runtime) => runtime.state === "online").length
  const offlineCount = runtimes.filter((runtime) => runtime.state === "offline").length
  const selectedRuntime = selected
    ? runtimes.find((runtime) => runtime.snapshot?.machine.id === selected.machineID || runtime.machine.id === selected.machineID)
    : undefined
  const selectedMachine = selectedRuntime?.machine
  const selectedInteractionEnabled = Boolean(
    selectedRuntime?.state === "online"
    && selectedRuntime.snapshot
    && !selectedRuntime.error
    && sessionsDiscovered
  )
  const lastConnectionProbeRequest = useRef(0)
  const markSelectedMachineConnectionIssue = useCallback(() => {
    const machineID = selectedRuntime?.machine.id
    if (!machineID) return
    setRuntimes((current) => reuseList(current, current.map((runtime) => {
      if (runtime.machine.id !== machineID || !runtime.snapshot) return runtime
      return {
        ...runtime,
        state: "online",
        error: runtime.error || "Reconnecting to machine…",
        consecutiveFailures: Math.max(1, runtime.consecutiveFailures || 0)
      }
    })))
    const now = Date.now()
    if (now - lastConnectionProbeRequest.current >= MACHINE_RECONNECT_POLL_MS) {
      lastConnectionProbeRequest.current = now
      setRevision((value) => value + 1)
    }
  }, [selectedRuntime?.machine.id])
  const routeMachines = useMemo<NativeSessionRouteMachine[]>(() => {
    const byMachineID = new Map<string, NativeSessionRouteMachine>()
    for (const runtime of runtimes) {
      if (runtime.state !== "online" || !runtime.snapshot) continue
      const machineID = runtime.snapshot.machine.id
      if (byMachineID.has(machineID)) continue
      byMachineID.set(machineID, {
        machineID,
        label: runtime.machine.name || runtime.snapshot.machine.name || machineID,
        config: runtime.machine.config,
        agents: runtime.snapshot.agents
      })
    }
    return [...byMachineID.values()]
  }, [runtimes])
  const selectedProject = selected ? projectLabel(selected.directory) : undefined
  const selectedTokenCount = selected?.tokens
    ? (selected.tokens.input || 0) + (selected.tokens.output || 0) + (selected.tokens.reasoning || 0)
    : 0
  const selectedHasChanges = Boolean(selected?.summary && (
    selected.summary.files || selected.summary.additions || selected.summary.deletions
  ))
  const selectedTransferredContext = useMemo(() => {
    if (!selected) return ""
    const inMemory = selected.history?.length ? nativeSessionTransferredContext(selected) : ""
    if (inMemory) return inMemory
    return (Array.isArray(selectedLinks) ? selectedLinks : []).find((link) =>
      link.target.machineID === selected.machineID
      && link.target.agentID === selected.agentID
      && link.target.sessionID === selected.sessionID
    )?.transferredContext || ""
  }, [selected, selectedLinks])
  const selectedPermissionRules = selected?.permission || []
  const selectedRestrictionCount = selectedPermissionRules.filter((rule) => rule.action === "deny").length
  const selectedPolicyLabel = selectedPermissionRules.length
    ? selectedRestrictionCount === selectedPermissionRules.length
      ? t("sf.restrictionsLabel", { count: selectedRestrictionCount })
      : t("sf.policyRulesLabel", { count: selectedPermissionRules.length })
    : ""

  /**
   * Startup has two halves and the pane must not pretend the second one is over.
   *
   * "machines": still asking the configured machines whether they are there.
   * "sessions": they have answered and their Sessions are being read.
   * "ready": both are done - only now can the pane speak about opening a Session, or about none of
   * the machines being reachable, without contradicting the rail next to it.
   *
   * Only the first pass is a startup: once discovery has settled, the ten-second refresh keeps
   * `loaded` and `sessionsDiscovered` true, so a background cycle never throws the user back to a
   * waiting screen.
   */
  useEffect(() => {
    let cancelled = false
    setLineageError(null)
    if (!selected || !selectedRuntime || !selectedInteractionEnabled) {
      setSelectedLinks([])
      return () => { cancelled = true }
    }
    void api.listNativeSessionLinks(selectedRuntime.machine.config, selected.ref)
      .then(({ links }) => {
        if (!cancelled) setSelectedLinks(Array.isArray(links) ? links : [])
      })
      .catch(() => {
        if (!cancelled) {
          // Lineage is optional enrichment. A transient/read-only failure must never make a brand-new
          // Session look broken or contaminate its writable/model state. Explicit navigation to a
          // known link still reports its own actionable error in openLinkedSession().
          setSelectedLinks([])
        }
      })
    return () => { cancelled = true }
  }, [selected?.key, selectedRuntime?.machine.id, selectedInteractionEnabled, listRevision])

  async function openLinkedSession(ref: NativeSessionRef) {
    setLineageError(null)
    const runtime = runtimes.find((candidate) => candidate.snapshot?.machine.id === ref.machineID)
    const agent = runtime?.snapshot?.agents?.find((candidate) => candidate.id === ref.agentID)
    if (!runtime || !agent) {
      setLineageError("The linked machine or harness is currently offline.")
      return
    }
    try {
      const records = await discoverAgentNativeSessions(runtime.machine.config, agent)
      const record = records.find((candidate) => candidate.session.id === ref.sessionID)
      if (!record) throw new Error("The linked native Session is no longer available.")
      openSession(nativeSessionSurfaceTarget(ref.machineID, runtime.machine.config, record))
    } catch (reason) {
      setLineageError(reason instanceof Error ? reason.message : String(reason))
    }
  }

  function linkedDestination(link: NativeSessionLink): { relation: string; ref: NativeSessionRef } {
    const currentIsTarget =
      link.target.machineID === selected?.machineID
      && link.target.agentID === selected?.agentID
      && link.target.sessionID === selected?.sessionID
    return currentIsTarget
      ? { relation: "Continued from", ref: link.source }
      : { relation: "Continues in", ref: link.target }
  }

  // Block on "machines" only while nothing has answered at all. Once at least one machine has
  // settled (online or offline), a still-probing sibling no longer holds up the rest of the app -
  // it folds into onlineCount/offlineCount whenever it finishes, same as an explicit refresh
  // already handles a straggler.
  const anyMachineSettled = onlineCount > 0 || offlineCount > 0
  const startupPhase: "machines" | "sessions" | "ready" =
    machinesLoading || (!loaded && !anyMachineSettled) ? "machines" : !sessionsDiscovered ? "sessions" : "ready"
  const workspaceRefreshing = machineRefreshPending || sessionRefreshPending
  // Keep one feedback point near the action that began the explicit refresh. Background probes do
  // not set either flag, so an unreachable saved machine cannot leave a permanent global spinner.
  const toolbarRefreshing = workspaceRefreshing && refreshOrigin !== "offline"
  const offlineRefreshing = workspaceRefreshing && refreshOrigin === "offline"

  useEffect(() => {
    if (!workspaceRefreshing) setRefreshOrigin(null)
  }, [workspaceRefreshing])

  function openSession(target: NativeSessionSurfaceTarget) {
    setSelectedState(undefined)
    setSelected(target)
    setSessionViewRevision((value) => value + 1)
    setMobileDetailOpen(true)
  }

  const markSessionDeleting = useCallback((key: string) => {
    setDeletingSessionKeys((current) => {
      if (current.has(key)) return current
      const next = new Set(current)
      next.add(key)
      return next
    })
  }, [])

  const clearSessionDeleting = useCallback((key: string) => {
    setDeletingSessionKeys((current) => {
      if (!current.has(key)) return current
      const next = new Set(current)
      next.delete(key)
      return next
    })
  }, [])

  function handleSessionDeleteStarted(key: string) {
    markSessionDeleting(key)
    // On phones return to the rail immediately, while the real DELETE is still in flight. The row
    // remains present, disabled and visibly deleting; desktop keeps the same selected Session behind
    // the modal. No machine refresh is involved in this transition.
    if (selected?.key === key) setMobileDetailOpen(false)
  }

  function handleSessionDeleteFailed(key: string) {
    clearSessionDeleting(key)
    // Restore the detail so the action panel can show the server error instead of leaving mobile on
    // the Session list with a deletion that never happened.
    if (selected?.key === key) setMobileDetailOpen(true)
  }

  function handleSessionArchived(key: string) {
    if (selected?.key !== key) return
    setSelected(null)
    setSelectedState(undefined)
    setMobileDetailOpen(false)
  }

  function handleSessionDeleted(key: string) {
    // Session discovery is the only data that changed. Refreshing the whole machine here used to
    // light the global top-right spinner and could leave it spinning behind a perfectly valid DELETE.
    setDeletedSessionKeys((current) => {
      if (current.has(key)) return current
      const next = new Set(current)
      next.add(key)
      return next
    })
    setListRevision((value) => value + 1)
    if (selected?.key !== key) return
    setSelected(null)
    setSelectedState(undefined)
    setMobileDetailOpen(false)
  }

  const handleSessionDeletionSettled = clearSessionDeleting

  function toggleSessionFocusMode() {
    setSessionFocusMode((current) => {
      const next = !current
      try { localStorage.setItem(SESSION_FOCUS_STORAGE_KEY, String(next)) } catch {}
      return next
    })
  }

  function handleSessionRenamed(session: Session, title: string) {
    const nextTitle = session.title?.trim() || title
    setSelected((current) => current ? { ...current, title: nextTitle } : current)
    setListRevision((value) => value + 1)
  }

  const paletteCommands = useMemo<PaletteCommand[]>(() => [
    {
      id: "machines",
      group: t("palette.groupWorkspace"),
      label: t("sf.machines"),
      keywords: "server machine hosts",
      run: onManageMachines
    },
    {
      id: "settings",
      group: t("palette.groupWorkspace"),
      label: t("nav.settings"),
      keywords: "preferences appearance language",
      run: onManageSettings
    },
    {
      id: "plugins",
      group: t("palette.groupWorkspace"),
      label: t("plugins.manage"),
      keywords: "plugins integrations extensions token harness",
      run: () => onOpenPlugins(pluginMachine?.id)
    },
    {
      id: "refresh",
      group: t("palette.groupSessions"),
      label: t("sf.refresh"),
      keywords: "reload refresh sessions",
      run: requestRefresh
    },
    ...(selected ? [{
      id: "back-to-sessions",
      group: t("palette.groupSessions"),
      label: t("sf.backToSessions"),
      keywords: "close current session list",
      run: () => setMobileDetailOpen(false)
    }] : [])
  ], [onManageMachines, onManageSettings, onOpenPlugins, pluginMachine?.id, requestRefresh, selected, t])

  return (
    <section className={`tdw-shell hr-control-plane hr-native-workspace${sessionFocusMode ? " session-focus-mode" : ""}`} aria-label={t("nav.sessions")}>
      <header className="tdw-topbar hr-topbar">
        <div className="tdw-brand hr-brand"><img className="tdw-logo hr-logo hr-app-icon" src={`${import.meta.env.BASE_URL}icon-192.png`} alt="" width={32} height={32} /><div><strong>Harness Remote</strong><small>{t("sf.brandTagline")}</small></div>
        </div>
        <div className="tdw-context-path" aria-label={t("sf.workspaceContext")}>
          <span>{selectedMachine?.name || t("sf.allMachines")}</span><b>/</b>
          <strong>{selectedProject || t("sf.nativeSessions")}</strong>
          {selected ? <><b>/</b><em>{selected.title}</em></> : null}
        </div>
        <div className="tdw-top-actions">
          <span className="tdw-machine-health" aria-label={t("sf.machineCount", { online: onlineCount, total: machines.length })}>
            <i className={startupPhase === "ready" ? onlineCount > 0 ? "online" : "offline" : "pending"} aria-hidden="true" />
            {t("sf.machineCount", { online: onlineCount, total: machines.length })}
          </span>
          <PluginQuickView
            machine={pluginMachine}
            snapshot={pluginSnapshot.snapshot}
            loading={pluginSnapshot.loading}
            refreshing={pluginSnapshot.refreshing}
            refresh={() => void pluginSnapshot.refresh()}
            activeHarness={selected?.backend}
            onOpenPlugins={() => onOpenPlugins(pluginMachine?.id)}
          />
          <button type="button" className="tdw-button secondary tdw-machines-button" onClick={onManageMachines}><ServerIcon size={15} /> {t("sf.machines")}</button>
          <div id="hr-topbar-home-slot" className="hr-topbar-home-slot" />
          <button type="button" className="palette-hint" onClick={() => setPaletteOpen(true)} title={t("command.commandPalette")} aria-label={t("command.commandPalette")}><span>⌘K</span></button>
          {selected ? (
            <button
              type="button"
              className="tdw-icon-button hr-session-focus-toggle"
              onClick={toggleSessionFocusMode}
              title={sessionFocusMode ? t("sf.showSessionControls") : t("sf.hideSessionControls")}
              aria-label={sessionFocusMode ? t("sf.showSessionControls") : t("sf.hideSessionControls")}
              aria-pressed={sessionFocusMode}
            >
              <ChatIcon size={16} />
            </button>
          ) : null}
          <button type="button" className="tdw-icon-button" onClick={onManageSettings} title={t("nav.settings")} aria-label={t("nav.settings")}><SettingsIcon size={16} /></button>
          <button type="button" className="tdw-icon-button hr-refresh-button" onClick={() => requestRefresh("toolbar")} title={toolbarRefreshing ? t("sf.refreshingMachines") : t("sf.refresh")} aria-label={toolbarRefreshing ? t("sf.refreshingMachines") : t("sf.refresh")} aria-busy={toolbarRefreshing || undefined} disabled={workspaceRefreshing}>
            {toolbarRefreshing ? <LoadingIcon size={16} /> : <RefreshIcon size={16} />}
          </button>
        </div>
      </header>
      <div
        className="hr-native-workspace-body"
        style={railWidth === null ? undefined : { ["--hrsf-rail-width" as string]: `${railWidth}px` }}
      >
        <aside className="hr-native-workspace-list">
          {(machinesLoading || (machines.length > 0 && startupPhase !== "ready")) ? (
            <div className="hr-native-startup-mobile" role="status" aria-live="polite">
              <LoadingIcon size={18} />
              <div>
                <strong>{startupPhase === "machines" ? t("sf.connectingMachines") : t("sf.loadingSessions")}</strong>
                <span>{startupPhase === "machines" ? t("sf.connectingBody") : t("sf.loadingSessionsBody")}</span>
                <small>{startupPhase === "machines"
                  ? t("sf.configuredMachines", { count: machines.length })
                  : t("sf.onlineCount", { count: onlineCount })}</small>
              </div>
            </div>
          ) : null}
          <NativeSessionHome
            sources={runtimes}
            onOpen={openSession}
            refreshToken={listRevision}
            authoritativeRefreshToken={authoritativeListRevision}
            onAttentionCountChange={handleAttentionCountChange}
            onUnseenReadyCountChange={handleUnseenReadyCountChange}
            onDiscoveredChange={setSessionsDiscovered}
            onRefreshComplete={completeSessionRefresh}
            selectedKey={selected?.key}
            // Mahurley at phone width: back on the list, the conversation is no longer on screen, so
            // it must not clear its own "Just finished" mark.
            selectionOnScreen={activeSkin() !== "compact" || mobileDetailOpen}
            selectedState={selectedState}
            deletingKeys={deletingSessionKeys}
            onArchived={handleSessionArchived}
            deletedKeys={deletedSessionKeys}
            onDeletionSettled={handleSessionDeletionSettled}
          />
        </aside>
        {/* Ported from the 2.x shell, which persisted its sidebar width while this one did not, and
            made operable without a pointer: a drag-only divider is unreachable by keyboard. */}
        <div
          className="hr-rail-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label={t("sf.resizeRail")}
          aria-valuenow={railWidth ?? undefined}
          aria-valuemin={RAIL_WIDTH_MIN}
          aria-valuemax={RAIL_WIDTH_MAX}
          tabIndex={0}
          onPointerDown={startRailDrag}
          onDoubleClick={() => {
            setRailWidth(null)
            try { localStorage.removeItem(RAIL_WIDTH_STORAGE_KEY) } catch { /* nothing to clear */ }
          }}
          onKeyDown={(event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
            event.preventDefault()
            const current = railWidth ?? (event.currentTarget.parentElement?.querySelector(".hr-native-workspace-list")?.getBoundingClientRect().width ?? RAIL_WIDTH_MIN)
            resizeRail(current + (event.key === "ArrowRight" ? RAIL_WIDTH_STEP : -RAIL_WIDTH_STEP))
          }}
        />
        <main className={`hr-native-workspace-detail${mobileDetailOpen ? " mobile-open" : ""}`}>
          {selected ? (
            <>
              <button type="button" className="tdw-mobile-back" onClick={() => setMobileDetailOpen(false)} aria-label={t("sf.backToSessions")}>← {t("nav.sessions")}</button>
              <header className="hr-native-workspace-session-header">
                <div
                  className="hr-native-session-heading"
                  title={[selected.external ? t("sf.startedInHarness") : t("sf.createdInHarnessRemote"), selected.directory].filter(Boolean).join(" · ")}
                >
                  <div className="hr-native-session-eyebrow">
                    <span>{selected.agentLabel}</span>
                    {selected.nativeAgent ? <><i aria-hidden="true">/</i><span>{selected.nativeAgent}</span></> : null}
                  </div>
                  <NativeSessionTitle target={selected} onRenamed={handleSessionRenamed} />
                  <small>{selected.external ? t("sf.startedInHarness") : t("sf.createdInHarnessRemote")}</small>
                  {/* Its own element so a narrow header can give the path a full line, clipped at the
                      start: the end of a path is the part that tells two projects apart. */}
                  {selected.directory ? <small className="hr-native-session-directory hr-path-tail" title={selected.directory}><bdi>{selected.directory}</bdi></small> : null}
                </div>
                <PluginQuickView
                  variant="session"
                  machine={pluginMachine}
                  snapshot={pluginSnapshot.snapshot}
                  loading={pluginSnapshot.loading}
                  refreshing={pluginSnapshot.refreshing}
                  refresh={() => void pluginSnapshot.refresh()}
                  activeHarness={selected.backend}
                  onOpenPlugins={() => onOpenPlugins(pluginMachine?.id)}
                />
                <div className="hr-native-workspace-session-actions">
                  {selected.nativeAgent || selectedPolicyLabel || selectedTokenCount || selectedHasChanges || Number(selected.cost) > 0 ? (
                    <div className="hr-native-session-stats" aria-label={t("sf.sessionStatistics")}>
                      {selected.nativeAgent ? <span title={t("sf.nativeAgentMode")}>{t("sf.agentLabel", { name: selected.nativeAgent })}</span> : null}
                      {selectedPolicyLabel ? <span title={t("sf.policySummary")}>{selectedPolicyLabel}</span> : null}
                      {selectedTokenCount ? <span title={t("sf.cumulativeTokens")}>{t("sf.tokensLabel", { count: compactNumber(selectedTokenCount) })}</span> : null}
                      {selectedHasChanges ? (
                        <span title={t("sf.changedFiles", { count: selected.summary?.files || 0 })}>
                          <b>+{selected.summary?.additions || 0}</b>
                          <i>−{selected.summary?.deletions || 0}</i>
                          <em>{t("sf.filesLabel", { count: selected.summary?.files || 0 })}</em>
                        </span>
                      ) : null}
                      {Number(selected.cost) > 0 ? <span title={t("sf.reportedCost")}>${Number(selected.cost).toFixed(2)}</span> : null}
                    </div>
                  ) : null}
                  <NativeSessionActions
                    target={selected}
                    onDeleteStarted={handleSessionDeleteStarted}
                    onDeleteFailed={handleSessionDeleteFailed}
                    onDeleted={handleSessionDeleted}
                    onArchived={handleSessionArchived}
                  />
                  <code title={selected.sessionID}>{selected.sessionID}</code>
                </div>
              </header>
              {selectedLinks.length || selectedTransferredContext || lineageError ? (
                <section className="hr-session-lineage" aria-label="Linked Session history">
                  {selectedLinks.length ? (
                    <div className="hr-session-lineage-links">
                      {selectedLinks.map((link) => {
                        const destination = linkedDestination(link)
                        const machine = routeMachines.find((candidate) => candidate.machineID === destination.ref.machineID)
                        const agent = machine?.agents?.find((candidate) => candidate.id === destination.ref.agentID)
                        return (
                          <button
                            type="button"
                            className="hr-session-lineage-link"
                            key={`${link.source.machineID}:${link.source.agentID}:${link.source.sessionID}->${link.target.machineID}:${link.target.agentID}:${link.target.sessionID}`}
                            onClick={() => void openLinkedSession(destination.ref)}
                          >
                            <span>{destination.relation}</span>
                            <strong>{machine?.label || destination.ref.machineID} <i aria-hidden="true">/</i> {agent?.label || destination.ref.agentID}</strong>
                            <small>{destination.relation === "Continued from" ? "Open previous Session" : "Open next Session"} →</small>
                          </button>
                        )
                      })}
                    </div>
                  ) : null}
                  {selectedTransferredContext ? (
                    <details className="hr-session-transfer-context">
                      <summary>Transferred context <span>exactly what the new harness received</span></summary>
                      <pre>{selectedTransferredContext}</pre>
                    </details>
                  ) : null}
                  {lineageError ? <div className="hr-session-lineage-error" role="alert">{lineageError}</div> : null}
                </section>
              ) : null}
              <div className="hr-native-workspace-chat">
                <NativeSessionObserver
                  key={selected.key}
                  target={selected}
                  routes={routeMachines}
                  surfaceViewRevision={sessionViewRevision}
                  interactionEnabled={selectedInteractionEnabled}
                  onConnectionIssue={markSelectedMachineConnectionIssue}
                  onOpenSession={openSession}
                  onSessionRefresh={() => setListRevision((value) => value + 1)}
                  onStateChange={setSelectedState}
                />
              </div>
            </>
          ) : machinesLoading ? (
            /* Desktop is still assembling its local runtime, so an empty list is not yet an answer.
               Showing "add your first machine" here invited the user to configure what was already
               on its way. */
            <div className="hr-native-workspace-empty hr-native-startup connecting" role="status" aria-live="polite">
              <LoadingIcon size={28} />
              <span>{t("sf.preparing")}</span>
              <strong>{t("sf.connectingMachines")}</strong>
              <p>{t("sf.connectingBody")}</p>
            </div>
          ) : machines.length === 0 ? (
            <div className="hr-native-workspace-empty hr-native-startup">
              <ServerIcon size={28} />
              <span>Harness Remote 3.0</span>
              <strong>{t("sf.addFirstMachine")}</strong>
              <p>{t("sf.addFirstMachineBody")}</p>
              <button type="button" className="tdw-button primary" onClick={onManageMachines}><ServerIcon size={15} /> {t("sf.addMachine")}</button>
            </div>
          ) : startupPhase !== "ready" ? (
            /* One waiting state that names which half of startup is still running, held until both
               halves are done. It used to end as soon as the machines answered, so the pane invited
               the user to open a Session while the rail beside it was still empty and, for a moment,
               still showing the machine that had failed - which reads as a failed startup rather
               than one in progress. */
            <div className="hr-native-workspace-empty hr-native-startup connecting" role="status" aria-live="polite">
              <LoadingIcon size={28} />
              <span>{t("sf.preparing")}</span>
              <strong>{startupPhase === "machines" ? t("sf.connectingMachines") : t("sf.loadingSessions")}</strong>
              <p>{startupPhase === "machines" ? t("sf.connectingBody") : t("sf.loadingSessionsBody")}</p>
              <small>{startupPhase === "machines"
                ? t("sf.configuredMachines", { count: machines.length })
                : t("sf.onlineCount", { count: onlineCount })}</small>
            </div>
          ) : onlineCount === 0 ? (
            <div className="hr-native-workspace-empty hr-native-startup offline">
              <ServerIcon size={28} />
              <span>{t("sf.machinesUnavailable")}</span>
              <strong>{t("sf.couldNotConnect")}</strong>
              <p>{t("sf.offlineBody", { count: offlineCount })}</p>
              <div>
                <button type="button" className="tdw-button secondary" onClick={onManageMachines}>{t("sf.manageMachines")}</button>
                <button type="button" className="tdw-button primary" onClick={() => requestRefresh("offline")} disabled={workspaceRefreshing} aria-busy={offlineRefreshing || undefined}>
                  {offlineRefreshing ? <><LoadingIcon size={15} /> {t("sf.refreshingMachines")}</> : t("sf.retry")}
                </button>
              </div>
            </div>
          ) : (
            <div className="hr-native-workspace-empty hr-native-startup ready">
              <ChatIcon size={28} />
              <span>Harness Remote 3.0</span>
              <strong>{t("sf.openNativeSession")}</strong>
              <p>{t("sf.openNativeSessionBody")}</p>
              <div className="hr-native-startup-facts"><span>{t("sf.onlineCount", { count: onlineCount })}</span>{offlineCount ? <span>{t("sf.offlineCount", { count: offlineCount })}</span> : null}<span>{t("sf.nativeSessionTruth")}</span></div>
              {pluginMachine ? (
                <PluginHomeDashboard
                  plugins={pluginViewPlugins}
                  machine={pluginMachine}
                  onOpenPlugins={() => onOpenPlugins(pluginMachine.id)}
                  onChanged={() => void pluginSnapshot.refresh()}
                />
              ) : null}
            </div>
          )}
        </main>
      </div>
      {/* Portalled to <body>: inside the workspace's stacking context the Machines and Settings pages
          (z-index 200+) covered the palette, so it opened invisibly from those screens. */}
      {paletteOpen ? createPortal(
        <CommandPalette
          commands={paletteCommands}
          placeholder={t("palette.placeholder")}
          emptyLabel={t("palette.empty")}
          navigateHint={t("palette.navigate")}
          runHint={t("palette.run")}
          closeHint={t("palette.close")}
          onClose={() => setPaletteOpen(false)}
        />,
        document.body
      ) : null}
    </section>
  )
}

export function StandaloneUniversalWorkspace({
  machines,
  onPersistMachines,
  onScanMachinePairing,
  machinePairingBusy = false,
  machinePairingSuccessRevision = 0,
  machinePairingSuccessMachineName = null,
  machinesReady = true
}: Props) {
  const t = useTranslator()
  // With the chat full-screen on a phone the rail is invisible, so a Session asking for input had
  // no way of saying so. The counts already existed per machine and per project; only the badge
  // that carries them out of the rail was missing.
  const [attentionCount, setAttentionCount] = useState(0)
  // Never open the manager on the first render just because the list is still empty: on desktop that
  // emptiness is a pending local runtime, so the manager flashed open and then showed the machines it
  // had just found. Open it once, and only once the list has settled with no machines at all.
  const [managerOpen, setManagerOpen] = useState(machinesReady && machines.length === 0)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [pluginsOpen, setPluginsOpen] = useState<{ machineID?: string } | null>(null)
  // Compact skin: inside a conversation the bottom navigation folds away behind a handle.
  const [navPeek, setNavPeek] = useState(false)
  const managerAutoOpened = useRef(false)
  const machinesLoading = !machinesReady && machines.length === 0
  const mobileSection = managerOpen ? "machines" : settingsOpen ? "settings" : "sessions"

  useEffect(() => {
    if (managerAutoOpened.current) return
    if (!machinesReady) return
    managerAutoOpened.current = true
    if (machines.length === 0) setManagerOpen(true)
  }, [machinesReady, machines.length])

  useEffect(() => {
    if (Capacitor.getPlatform() !== "android") return
    let disposed = false
    let handle: { remove: () => Promise<void> } | undefined
    void CapacitorApp.addListener("backButton", () => {
      const palette = document.querySelector<HTMLElement>(".palette-backdrop")
      if (palette) {
        palette.click()
        return
      }
      if (settingsOpen) {
        setSettingsOpen(false)
        return
      }
      if (pluginsOpen) {
        setPluginsOpen(null)
        return
      }
      if (managerOpen) {
        setManagerOpen(false)
        return
      }

      const modelPickerTrigger = document.querySelector<HTMLButtonElement>(".tdw-model-picker.open .tdw-model-trigger")
      if (modelPickerTrigger) {
        modelPickerTrigger.click()
        return
      }

      const modalClose = document.querySelector<HTMLButtonElement>(".tdw-modal-backdrop .tdw-modal header button")
      if (modalClose) {
        modalClose.click()
        return
      }

      const sessionActionDismiss = document.querySelector<HTMLButtonElement>(".hr-session-action-panel button[data-dismiss=\"session-actions\"]")
      if (sessionActionDismiss) {
        sessionActionDismiss.click()
        return
      }

      const mobileBack = document.querySelector<HTMLButtonElement>(".tdw-mobile-back")
      if (mobileBack && mobileBack.getClientRects().length > 0) {
        mobileBack.click()
        return
      }

      void CapacitorApp.exitApp()
    }).then((listener) => {
      if (disposed) void listener.remove()
      else handle = listener
    })
    return () => {
      disposed = true
      if (handle) void handle.remove()
    }
  }, [managerOpen, pluginsOpen, settingsOpen])

  function showSessions() {
    setManagerOpen(false)
    setSettingsOpen(false)
    setPluginsOpen(null)
  }

  function showMachines() {
    setSettingsOpen(false)
    setPluginsOpen(null)
    setManagerOpen(true)
  }

  function showPlugins(machineID?: string) {
    setManagerOpen(false)
    setSettingsOpen(false)
    setPluginsOpen({ machineID })
  }

  function showSettings() {
    setManagerOpen(false)
    setPluginsOpen(null)
    setSettingsOpen(true)
  }

  return (
    <div className="uw-standalone-host">
      <NativeSessionsWorkspace machines={machines} machinesLoading={machinesLoading} onManageMachines={showMachines} onManageSettings={showSettings} onOpenPlugins={showPlugins} onAttentionCountChange={setAttentionCount} />
      {managerOpen ? (
        <MachineManager
          machines={machines}
          onClose={() => setManagerOpen(false)}
          onPersist={onPersistMachines}
          onScanPairing={onScanMachinePairing}
          onOpenSettings={showSettings}
          pairingBusy={machinePairingBusy}
          pairingSuccessRevision={machinePairingSuccessRevision}
          pairingSuccessMachineName={machinePairingSuccessMachineName}
        />
      ) : null}
      {settingsOpen ? <MobileSettingsPage onClose={() => setSettingsOpen(false)} onOpenPlugins={() => showPlugins()} /> : null}
      {pluginsOpen ? (
        <PluginCenter
          machines={machines}
          initialMachineID={pluginsOpen.machineID}
          onClose={() => setPluginsOpen(null)}
        />
      ) : null}
      <button type="button" className={`hr-mobile-nav-handle${navPeek ? " open" : ""}`} onClick={() => setNavPeek((open) => !open)} aria-expanded={navPeek} aria-label={t("sf.mainNavigation")}><i aria-hidden="true" /></button>
      <nav className={`hr-mobile-nav${navPeek ? " peek" : ""}`} aria-label={t("sf.mainNavigation")} onClickCapture={() => setNavPeek(false)}>
        <button type="button" className={mobileSection === "sessions" ? "active" : ""} onClick={showSessions} aria-current={mobileSection === "sessions" ? "page" : undefined}><ChatIcon size={20} /><span>{t("nav.sessions")}</span>{attentionCount ? <b className="hr-mobile-nav-badge" aria-label={t("sf.attentionCount", { count: attentionCount })}>{attentionCount > 9 ? "9+" : attentionCount}</b> : null}</button>
        <button type="button" className={mobileSection === "machines" ? "active" : ""} onClick={showMachines} aria-current={mobileSection === "machines" ? "page" : undefined}><ServerIcon size={20} /><span>{t("sf.machines")}</span></button>
        <button type="button" className={mobileSection === "settings" ? "active" : ""} onClick={showSettings} aria-current={mobileSection === "settings" ? "page" : undefined}><SettingsIcon size={20} /><span>{t("nav.settings")}</span></button>
      </nav>
    </div>
  )
}
