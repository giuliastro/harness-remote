import { useCallback, useEffect, useRef, useState } from "react"
import { api } from "../api"
import { ChevronDownIcon, ShieldIcon } from "../Icons"
import type { ServerConfig, SessionMode, SessionModeState } from "../types"
import { useTranslator } from "../useTranslator"
import "../session-mode-control.css"

type SessionModeTarget = {
  config: ServerConfig
  agentID: string
  sessionID: string
  directory?: string
}

export type SessionModes = {
  state: SessionModeState | null
  /** True while the modes are being read for the picker or a switch is in flight. */
  busy: boolean
  error: string | null
  current: SessionMode | undefined
  /** Re-read the current mode without opening the Session on the bridge. */
  refresh: () => Promise<void>
  /** The user opened the picker: open the Session if its modes are not known yet. */
  open: () => Promise<void>
  /** Switch mode; resolves true when the harness accepted it, false when the error is shown in the list. */
  select: (modeId: string) => Promise<boolean>
  /** Switch the bridge-managed Ask/Auto tool-permission policy, when the harness offers both axes. */
  selectPermission: (modeId: string) => Promise<boolean>
  /**
   * The Session's mode is not known yet. It is being read, or the Session is still opening and the
   * bridge answers once it is open. The control shows "Loading" and cannot be used meanwhile; a
   * "Choose mode" that worked and was then overwritten by the real mode a few seconds later
   * looked like a choice that did not stick.
   */
  resolving: boolean
}

/**
 * The last mode state known per Session. A read that answers "not loaded" means the bridge does not
 * know right now (the transcript was evicted, the Session is reopening), not that the mode changed;
 * and the toolbar can drop its target for a moment while the conversation re-renders. Either used to
 * reset the control to "Choose mode" for about a second. Bounded, since it only smooths over gaps.
 */
const lastKnownModes = new Map<string, SessionModeState>()
const MODE_RESOLVE_INTERVAL_MS = 1_500
const MODE_RESOLVE_POLLS = 20
const LAST_KNOWN_MODES_LIMIT = 64

function rememberModes(key: string, state: SessionModeState): void {
  lastKnownModes.delete(key)
  lastKnownModes.set(key, state)
  if (lastKnownModes.size > LAST_KNOWN_MODES_LIMIT) lastKnownModes.delete(lastKnownModes.keys().next().value!)
}

/** What a read means for what is shown: an unknown answer keeps the last known modes. */
export function nextSessionModeState(previous: SessionModeState | null, read: SessionModeState): SessionModeState {
  if (!read.loaded && previous?.loaded) return previous
  return read
}

/**
 * The selected Session's harness modes. A mode is the harness's own state: this shows what the bridge
 * reports and asks the bridge to switch. The bridge remembers the choice, per Session and as the
 * harness's default for new Sessions.
 */
export function useSessionModes(target: SessionModeTarget | undefined): SessionModes {
  const [state, setState] = useState<SessionModeState | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const targetRef = useRef(target)
  targetRef.current = target
  const generation = useRef(0)
  const key = target ? `${target.agentID}\n${target.sessionID}\n${target.directory ?? ""}` : ""
  const keyRef = useRef(key)
  keyRef.current = key

  const read = useCallback(async (openSession: boolean) => {
    const current = targetRef.current
    if (!current) return
    const id = generation.current
    const readKey = keyRef.current
    try {
      const next = await api.loadSessionModes(current.config, current.sessionID, current.directory, openSession)
      if (generation.current !== id) return
      const shown = nextSessionModeState(lastKnownModes.get(readKey) ?? null, next)
      if (shown.loaded) rememberModes(readKey, shown)
      setState(shown)
      setError(null)
    } catch (reason) {
      if (generation.current !== id) return
      // A background refresh that fails keeps the last known mode; only an explicit open reports it.
      if (openSession) setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [])

  useEffect(() => {
    generation.current += 1
    setState(key ? lastKnownModes.get(key) ?? null : null)
    setError(null)
    setBusy(false)
    if (key) void read(false)
  }, [key, read])

  const refresh = useCallback(() => read(false), [read])

  // Until the mode is known, ask again often: answering is a cheap in-memory read on the bridge, and
  // the Session opening (for its models or its first prompt) is what makes it known. Bounded, so a
  // harness that cannot say before the Session is opened ends on "Choose mode" instead.
  const known = Boolean(state && (state.loaded || state.currentModeId))
  const [pollingDone, setPollingDone] = useState(false)
  useEffect(() => {
    setPollingDone(false)
    if (!key || known) return
    let tries = 0
    const timer = window.setInterval(() => {
      tries += 1
      if (tries > MODE_RESOLVE_POLLS) {
        window.clearInterval(timer)
        setPollingDone(true)
        return
      }
      void read(false)
    }, MODE_RESOLVE_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [key, known, read])
  const resolving = Boolean(key) && !known && !pollingDone

  const open = useCallback(async () => {
    if (state?.loaded) return
    setBusy(true)
    try {
      await read(true)
    } finally {
      setBusy(false)
    }
  }, [read, state?.loaded])

  const select = useCallback(async (modeId: string) => {
    const current = targetRef.current
    if (!current) return false
    const id = generation.current
    setBusy(true)
    setError(null)
    try {
      const next = await api.setSessionMode(current.config, current.sessionID, modeId, current.directory)
      if (next.loaded) rememberModes(keyRef.current, next)
      if (generation.current === id) setState(next)
      return true
    } catch (reason) {
      if (generation.current === id) setError(reason instanceof Error ? reason.message : String(reason))
      return false
    } finally {
      if (generation.current === id) setBusy(false)
    }
  }, [])

  const selectPermission = useCallback(async (modeId: string) => {
    const current = targetRef.current
    if (!current) return false
    const id = generation.current
    setBusy(true)
    setError(null)
    try {
      const next = await api.setSessionPermissionMode(current.config, current.sessionID, modeId, current.directory)
      if (next.loaded) rememberModes(keyRef.current, next)
      if (generation.current === id) {
        setState((previous) => previous
          ? {
              ...previous,
              ...next,
              // A permission switch can answer before the native modes are loaded. Never replace a
              // list already shown with an empty read just because the response omitted it.
              ...(next.modes.length || !previous.modes.length ? {} : {
                modes: previous.modes,
                ...(previous.currentModeId ? { currentModeId: previous.currentModeId } : {})
              }),
              permission: next.permission ?? previous.permission
            }
          : next)
      }
      return true
    } catch (reason) {
      if (generation.current === id) setError(reason instanceof Error ? reason.message : String(reason))
      return false
    } finally {
      if (generation.current === id) setBusy(false)
    }
  }, [])

  const current = state?.modes.find((mode) => mode.id === state.currentModeId)
  return { state, busy, error, current, refresh, open, select, selectPermission, resolving }
}

/**
 * The modes as a list of choices. One tap switches, a mode that removes every approval included: it
 * stays tinted in the list and on the Mode control while it is on.
 */
function ModeChoices({ state, busy, disabled, onSelect, onChosen }: {
  state: { currentModeId?: string; modes: SessionMode[] }
  busy: boolean
  disabled: boolean
  onSelect: (modeId: string) => Promise<boolean>
  onChosen?: () => void
}) {
  return (
    <div className="tdw-mode-list" role="radiogroup">
      {state.modes.map((mode) => {
        const selected = mode.id === state.currentModeId
        return (
          <button
            key={mode.id}
            type="button"
            role="radio"
            aria-checked={selected}
            className={`tdw-mode-option${selected ? " selected" : ""}${mode.unrestricted ? " unrestricted" : ""}`}
            disabled={disabled || busy}
            onClick={() => {
              if (selected) {
                onChosen?.()
                return
              }
              void onSelect(mode.id).then((switched) => { if (switched) onChosen?.() })
            }}
          >
            <span className="tdw-mode-option-radio" aria-hidden="true" />
            <span className="tdw-mode-option-text">
              <strong>{mode.name}</strong>
              {mode.description ? <small>{mode.description}</small> : null}
            </span>
          </button>
        )
      })}
    </div>
  )
}

export function SessionModeList({ modes, disabled = false, onChosen }: {
  modes: SessionModes
  disabled?: boolean
  onChosen?: () => void
}) {
  const t = useTranslator()
  const { state, busy, error } = modes
  const permission = state?.permission

  // A Session not opened yet may already report the mode it will open in: list that while it opens.
  if (!state?.loaded && busy && !state?.modes.length && !permission?.modes.length) return <p className="tdw-mode-note" role="status">{t("mode.loading")}</p>
  if (state?.loaded && state.modes.length === 0 && !permission?.modes.length) return <p className="tdw-mode-note">{t("mode.none")}</p>

  return (
    <div className="tdw-mode-sections">
      {state?.modes.length ? (
        <section className="tdw-mode-section" aria-label={t("mode.title")}>
          <ModeChoices state={state} busy={busy} disabled={disabled} onSelect={modes.select} onChosen={onChosen} />
        </section>
      ) : null}
      {permission?.modes.length ? (
        <section className="tdw-mode-section" aria-label={t("mode.permissions")}>
          <strong className="tdw-mode-section-title">{t("mode.permissions")}</strong>
          <ModeChoices
            state={permission}
            busy={busy}
            disabled={disabled}
            onSelect={modes.selectPermission}
            onChosen={onChosen}
          />
        </section>
      ) : null}
      {error ? <p className="tdw-mode-error" role="alert">{t("mode.failed", { error })}</p> : null}
    </div>
  )
}

/** Desktop toolbar control: the current mode, opening the list as a popover. */
export function SessionModeMenu({ modes, disabled = false }: { modes: SessionModes; disabled?: boolean }) {
  const t = useTranslator()
  const [open, setOpen] = useState(false)
  const { current, state } = modes
  const permissionCurrent = state?.permission?.modes.find((mode) => mode.id === state.permission?.currentModeId)
  const unrestricted = Boolean(current?.unrestricted || permissionCurrent?.unrestricted)

  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false) }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [open])

  // A loaded Session whose harness advertises no modes has nothing to show here.
  if (state?.loaded && state.modes.length === 0 && !state.permission?.modes.length) return null

  return (
    <div className={`tdw-mode-control${unrestricted ? " unrestricted" : ""}`}>
      {/* The label sits inside the button so the whole field is one target, the same size as the
          Harness and Model fields beside it. */}
      <button
        type="button"
        className="tdw-mode-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        title={[
          current?.description || t("mode.title"),
          permissionCurrent ? `${t("mode.permissions")}: ${permissionCurrent.name}` : ""
        ].filter(Boolean).join(" · ")}
        disabled={disabled || modes.resolving}
        aria-busy={modes.resolving || undefined}
        onClick={() => {
          const next = !open
          setOpen(next)
          if (next) void modes.open()
        }}
      >
        <ShieldIcon size={13} className="tdw-bar-field-icon" />
        <span className="tdw-mode-control-label">{t("mode.label")}</span>
        <span className="tdw-mode-value">{current?.name ?? t(modes.resolving ? "mode.resolving" : "mode.unknown")}</span>
        <ChevronDownIcon size={12} />
      </button>
      {open ? (
        <>
          <button type="button" className="tdw-mode-backdrop" aria-label={t("action.close")} onClick={() => setOpen(false)} />
          <div className="tdw-mode-popover" role="dialog" aria-label={t("mode.title")}>
            <SessionModeList modes={modes} disabled={disabled} onChosen={() => setOpen(false)} />
          </div>
        </>
      ) : null}
    </div>
  )
}
