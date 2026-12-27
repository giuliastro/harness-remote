import React, { useEffect, useMemo, useRef, useState } from "react"
import ReactDOM from "react-dom/client"
import { Capacitor } from "@capacitor/core"
import type { DesktopLocalRuntimeState } from "../electron/ipc-contract"
import { installAppPreferences } from "./appPreferences"
import { syncBackgroundAttention } from "./background-attention"
import { useNotificationPreferences } from "./notification-preferences"
import { installCompletionAudioGuard } from "./completion-audio"
import { initNativeCredentials, nativeCredentialsActive, storeMachinePasswords } from "./credentialVault"
import { StandaloneUniversalWorkspace } from "./components/standalone-universal-workspace"
import {
  desktopLocalRuntimeState,
  isDesktopPlatform,
  retryDesktopLocalRuntime,
  syncDesktopProfiles
} from "./desktopBridge"
import { ErrorBoundary } from "./ErrorBoundary"
import {
  claimMachinePairing,
  pairedMachineSavedElsewhere,
  PairingUnreachableError,
  scanAndroidMachinePairing,
  subscribeAndroidMachinePairing,
  upsertPairedMachine,
  type MachinePairingActivation
} from "./machine-pairing"
import { removeLegacyServerProfiles } from "./serverProfiles"
import { SERVER_STORAGE_KEYS } from "./storageKeys"
import { useTranslator } from "./useTranslator"
import {
  DESKTOP_LOCAL_MACHINE_ID,
  isDesktopLocalMachine,
  loadWorkspaceMachines,
  persistWorkspaceMachines,
  sealMachinePasswords,
  type WorkspaceMachine
} from "./workspaceMachines"
import "./styles.css"
import "./taskdesk-theme.css"
import "./conversation-control-plane-overrides.css"
import "./v3-mobile.css"
import "./session-first-navigation.css"
import "./session-first-workbench.css"
import "./conversation-base.css"
import "./session-handoff-routing.css"
import "./machine-pairing.css"
import "./machine-card-layout.css"
// Loaded last: the ported controls refine rules the sheets above already set, and settling those
// ties by load order is what keeps the port free of `!important`.
import "./beautiful-ui-controls.css"
// The conversation itself: messages, Markdown, code, copy controls. One sheet for what seven used
// to override between them; it settles every rule for these elements, so it loads after them.
import "./chat.css"
// A turn's Activity section. It styles only its own `hr-act*` classes, so its place here is about
// reading order rather than winning ties.
import "./activity-timeline.css"
// The narrow Session header refines phone rules from several sheets above, so it settles last.
import "./session-header-narrow.css"
// Phone conversation chrome: one-row header, controls in a bottom sheet.
import "./mobile-compact-chat.css"
// Final polish for the compact Session list. Self-contained: remove this import to revert it.
import "./compact-final-touch.css"
import "./mobile-composer.css"
// Plugin catalogue, allowance cards and quick view. Self-contained `hr-plugin-*` classes.
import "./plugin-center.css"
// Session toolbar (Harness, Model, Mode, outcome, live state) as one strip of equal fields. Last on
// purpose: it settles rules for these elements that are spread over the stylesheets above.
import "./session-toolbar.css"

installAppPreferences()
installCompletionAudioGuard()

type PairingNotice = {
  kind: "working" | "success" | "error"
  text: string
  /** A success that still asks the user to do something stays until dismissed. */
  sticky?: boolean
}

const PAIRING_SUCCESS_NOTICE_MS = 4_000

function localRuntimeMachine(state: DesktopLocalRuntimeState | null): WorkspaceMachine | null {
  if (state?.status !== "ready") return null
  return {
    id: DESKTOP_LOCAL_MACHINE_ID,
    name: "This computer",
    config: {
      backend: "opencode",
      host: state.machine.host,
      port: state.machine.port,
      // Credentials intentionally stay in Electron main. desktopBridge maps this loopback endpoint
      // to the main-owned volatile profile before any request or event subscription is dispatched.
      username: "",
      password: ""
    }
  }
}

function HarnessRemoteBoundary() {
  const t = useTranslator()
  const [revision, setRevision] = useState(0)
  const persistedMachines = useMemo(loadWorkspaceMachines, [revision])
  const [localRuntime, setLocalRuntime] = useState<DesktopLocalRuntimeState | null>(null)
  const machines = useMemo(() => {
    const local = localRuntimeMachine(localRuntime)
    return local ? [local, ...persistedMachines.filter((machine) => !isDesktopLocalMachine(machine))] : persistedMachines
  }, [localRuntime, persistedMachines])
  const machinesRef = useRef(machines)
  machinesRef.current = machines
  // The desktop-local runtime is resolved asynchronously after the first paint. Until it settles, an
  // empty machine list only means "not known yet", so the shell must not offer to add a machine or
  // auto-open the manager over the Session list. Persisted machines load synchronously and need no
  // wait; only the desktop runtime does.
  const machinesReady = !isDesktopPlatform() || (localRuntime !== null && localRuntime.status !== "starting")
  const pairingInFlightRef = useRef(new Set<string>())
  const pairedGrantRef = useRef(new Set<string>())
  const [desktopReady, setDesktopReady] = useState(() => !isDesktopPlatform())
  const [desktopSyncError, setDesktopSyncError] = useState<Error | null>(null)
  const [pairingNotice, setPairingNotice] = useState<PairingNotice | null>(null)
  const [pairingScanBusy, setPairingScanBusy] = useState(false)
  const [pairingSuccessRevision, setPairingSuccessRevision] = useState(0)
  const [pairingSuccessMachineName, setPairingSuccessMachineName] = useState<string | null>(null)
  const [pendingPairing, setPendingPairing] = useState<MachinePairingActivation | null>(null)

  // The native foreground service is the only component that keeps paired-machine streams alive
  // after Android backgrounds the WebView. A launch with paired machines asks for the notification
  // permission when this install has never asked: someone who updated from a version without
  // background notifications already has machines and would otherwise never see the prompt. The
  // native side asks at most once per install and never again after a grant or a denial.
  const notificationPreferences = useNotificationPreferences()
  useEffect(() => {
    if (!machinesReady) return
    void syncBackgroundAttention(persistedMachines, { prompt: true, preferences: notificationPreferences }).catch(() => undefined)
  }, [machinesReady, revision, notificationPreferences])

  // Success needs no action, so it clears itself. Errors carry what to fix and stay until dismissed,
  // as does a sticky success; "connecting" is replaced by the outcome.
  useEffect(() => {
    if (pairingNotice?.kind !== "success" || pairingNotice.sticky) return
    const timer = window.setTimeout(() => {
      setPairingNotice((current) => current === pairingNotice ? null : current)
    }, PAIRING_SUCCESS_NOTICE_MS)
    return () => window.clearTimeout(timer)
  }, [pairingNotice])

  // Persistent remote-machine profiles are still acknowledged before the workspace starts issuing
  // requests. The desktop-owned local runtime is intentionally absent from this snapshot: its
  // credentials live only in Electron main's volatile registry.
  useEffect(() => {
    if (!isDesktopPlatform()) return
    let cancelled = false
    void syncDesktopProfiles(persistedMachines).then(
      () => {
        // Machines saved by an earlier release still hold plaintext passwords in localStorage. Main
        // has them now, so replace them with markers.
        removeLegacyServerProfiles()
        const sealed = sealMachinePasswords(persistedMachines)
        if (sealed.some((machine, index) => machine !== persistedMachines[index])) {
          persistWorkspaceMachines(sealed)
          setRevision((value) => value + 1)
        }
        if (!cancelled) setDesktopReady(true)
      },
      (error: unknown) => {
        if (!cancelled) setDesktopSyncError(error instanceof Error ? error : new Error("Desktop profile synchronization failed"))
      }
    )
    return () => { cancelled = true }
    // Initial bootstrap only. Later edits synchronize before revision exposes the new machine list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Main starts the embedded daemon independently so a missing local harness cannot block the app.
  // Poll its tiny public state: fast while starting, then slowly enough to notice an unexpected exit
  // and remove the stale loopback endpoint without turning this into another machine refresh loop.
  useEffect(() => {
    if (!isDesktopPlatform()) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = async () => {
      try {
        const state = await desktopLocalRuntimeState()
        if (cancelled) return
        setLocalRuntime(state)
        timer = setTimeout(refresh, state?.status === "starting" ? 400 : 4_000)
      } catch (error) {
        if (cancelled) return
        setLocalRuntime({
          status: "unavailable",
          error: error instanceof Error ? error.message : "Local desktop runtime is unavailable."
        })
        timer = setTimeout(refresh, 4_000)
      }
    }
    void refresh()
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [])

  const persistMachines = (nextMachines: WorkspaceMachine[]) => {
    // Runtime-owned machines are projections, not settings. Even an edit/remove attempt from a stale
    // manager surface cannot serialize them or replace the main-process profile.
    const persistent = nextMachines.filter((machine) => !isDesktopLocalMachine(machine))
    if (!isDesktopPlatform()) {
      if (!nativeCredentialsActive()) {
        persistWorkspaceMachines(persistent)
        setRevision((value) => value + 1)
        return
      }
      // Android: the native store holds the passwords before localStorage is written without them.
      void storeMachinePasswords(persistent).then(
        () => {
          persistWorkspaceMachines(persistent)
          setRevision((value) => value + 1)
        },
        // One failed save leaves the stored list as it was; it must not take the whole app down.
        () => setPairingNotice({ kind: "error", text: t("machine.passwordSaveFailed") })
      )
      return
    }
    // Passwords reach Electron main first; localStorage only ever receives the sealed markers.
    void syncDesktopProfiles(persistent).then(
      () => {
        persistWorkspaceMachines(sealMachinePasswords(persistent))
        setRevision((value) => value + 1)
      },
      (error: unknown) => setDesktopSyncError(error instanceof Error ? error : new Error("Desktop profile synchronization failed"))
    )
  }

  async function retryLocalRuntime(): Promise<void> {
    setLocalRuntime({ status: "starting" })
    try {
      setLocalRuntime(await retryDesktopLocalRuntime())
    } catch (error) {
      setLocalRuntime({
        status: "unavailable",
        error: error instanceof Error ? error.message : "Local desktop runtime is unavailable."
      })
    }
  }

  async function claimPairingActivation(activation: MachinePairingActivation): Promise<void> {
    const grantKey = `${activation.endpoint}\u0000${activation.token}`
    if (pairedGrantRef.current.has(grantKey) || pairingInFlightRef.current.has(grantKey)) return
    pairingInFlightRef.current.add(grantKey)
    setPairingNotice({ kind: "working", text: t("sf.pairingConnecting") })
    try {
      const paired = await claimMachinePairing(activation)
      pairedGrantRef.current.add(grantKey)
      const savedElsewhere = pairedMachineSavedElsewhere(machinesRef.current, paired)
      const nextMachines = upsertPairedMachine(machinesRef.current, paired)
      machinesRef.current = nextMachines
      persistMachines(nextMachines)
      void syncBackgroundAttention(nextMachines, { prompt: true }).catch(() => undefined)
      setPairingSuccessMachineName(paired.name)
      setPairingSuccessRevision((value) => value + 1)
      setPairingNotice(savedElsewhere
        ? { kind: "success", sticky: true, text: t("sf.pairingSavedElsewhere", { name: paired.name, endpoint: savedElsewhere }) }
        : { kind: "success", text: t("sf.pairingConnected", { name: paired.name }) })
    } catch (error) {
      // A transport failure does not imply the daemon consumed the grant. A re-scan therefore gets
      // another chance until the server itself reports used/expired.
      setPairingNotice({
        kind: "error",
        text: error instanceof PairingUnreachableError
          ? t("sf.pairingUnreachable", { endpoint: error.endpoint })
          : error instanceof Error ? error.message : t("sf.pairingFailed")
      })
    } finally {
      pairingInFlightRef.current.delete(grantKey)
    }
  }

  // Any web page can open a pairing link, so a link only proposes the endpoint; nothing is claimed or
  // saved until the user confirms it. An in-app scan is already an explicit user action.
  useEffect(() => subscribeAndroidMachinePairing(setPendingPairing), [])

  async function scanPairingQR(): Promise<void> {
    if (pairingScanBusy) return
    setPairingScanBusy(true)
    try {
      const activation = await scanAndroidMachinePairing()
      if (activation) await claimPairingActivation(activation)
    } catch (error) {
      setPairingNotice({
        kind: "error",
        text: error instanceof Error ? error.message : t("sf.qrPairingFailed")
      })
    } finally {
      setPairingScanBusy(false)
    }
  }

  if (desktopSyncError) throw desktopSyncError
  if (!desktopReady) {
    return (
      <div className="uw-standalone-host" aria-busy="true">
        <div className="hr-native-workspace-empty hr-native-startup connecting" role="status">
          Preparing desktop connection…
        </div>
      </div>
    )
  }

  return (
    <>
      <StandaloneUniversalWorkspace
        machines={machines}
        machinesReady={machinesReady}
        onPersistMachines={persistMachines}
        onScanMachinePairing={Capacitor.getPlatform() === "android" ? scanPairingQR : undefined}
        machinePairingBusy={pairingScanBusy}
        machinePairingSuccessRevision={pairingSuccessRevision}
        machinePairingSuccessMachineName={pairingSuccessMachineName}
      />
      {isDesktopPlatform() && localRuntime?.status === "unavailable" ? (
        <div className="hr-machine-pairing-notice error" role="status" aria-live="polite">
          <span><strong>Local desktop runtime</strong>{localRuntime.error}</span>
          <button type="button" onClick={() => void retryLocalRuntime()}>Retry</button>
        </div>
      ) : null}
      {pendingPairing ? (
        <div className="hr-machine-pairing-notice" role="alertdialog" aria-label={t("sf.machinePairing")}>
          <span><strong>{t("sf.machinePairing")}</strong>{t("sf.pairingConfirm", { endpoint: pendingPairing.endpoint })}</span>
          <button type="button" onClick={() => setPendingPairing(null)}>{t("sf.pairingCancel")}</button>
          <button type="button" onClick={() => {
            setPendingPairing(null)
            void claimPairingActivation(pendingPairing)
          }}>{t("sf.pairingConfirmAction")}</button>
        </div>
      ) : pairingNotice ? (
        <div
          className={`hr-machine-pairing-notice ${pairingNotice.kind}`}
          role={pairingNotice.kind === "error" ? "alert" : "status"}
          aria-live="polite"
        >
          <span><strong>{t("sf.machinePairing")}</strong>{pairingNotice.text}</span>
          <button type="button" className="hr-machine-pairing-dismiss" onClick={() => setPairingNotice(null)} aria-label={t("sf.dismissPairingStatus")}>×</button>
        </div>
      ) : null}
    </>
  )
}

// Saved passwords come back from the native store before anything reads the machine list.
void initNativeCredentials().then(() => {
  ReactDOM.createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
      <ErrorBoundary resetKeys={SERVER_STORAGE_KEYS}>
        <HarnessRemoteBoundary />
      </ErrorBoundary>
    </React.StrictMode>
  )
})

if (import.meta.env.DEV && !Capacitor.isNativePlatform() && !window.harnessDesktop?.platform.isDesktop) {
  if ("serviceWorker" in navigator) {
    void navigator.serviceWorker.getRegistrations().then((registrations) =>
      Promise.all(registrations.map((registration) => registration.unregister()))
    )
  }
  if ("caches" in window) {
    void caches.keys().then((keys) =>
      Promise.all(keys.filter((key) => key.startsWith("harness-remote-")).map((key) => caches.delete(key)))
    )
  }
}

if (import.meta.env.PROD && !Capacitor.isNativePlatform() && !window.harnessDesktop?.platform.isDesktop && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    const base = import.meta.env.BASE_URL
    navigator.serviceWorker.register(`${base}sw.js`, { scope: base }).catch(() => {})
  })
}