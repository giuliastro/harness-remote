import { useEffect, useRef, useState } from "react"
import { api } from "../api"
import { AlertIcon, ArchiveIcon, LoadingIcon, TrashIcon } from "../Icons"
import type { NativeSessionSurfaceTarget } from "../native-session-discovery"
import { setSessionArchived, useArchiveState } from "../session-archive"
import { useDialogDismiss } from "../useDialogDismiss"
import { useTranslator } from "../useTranslator"

/**
 * Delete belongs to the Session that is open, not to the navigation list.
 *
 * Keeping it in the sidebar heading meant the most consequential Session action was detached from
 * the Session it acts on: the button appeared next to New Session, changed meaning with every
 * selection, and was invisible while the phone showed only the chat. It now lives in the chat
 * header of the open Session. ACP hides it in Harness Remote; native HTTP deletes it in the harness.
 *
 * Rename is not here. It edits one string that the header already displays, so it is an inline edit
 * of that heading (`native-session-rename.tsx`) rather than a second panel that hides it.
 */
type Props = {
  target: NativeSessionSurfaceTarget
  onDeleteStarted?: (key: string) => void
  onDeleteFailed?: (key: string) => void
  onDeleted: (key: string) => void
  onArchived: (key: string) => void
}

export function NativeSessionActions({ target, onDeleteStarted, onDeleteFailed, onDeleted, onArchived }: Props) {
  const t = useTranslator()
  const [mode, setMode] = useState<"delete" | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const deleteRef = useRef<HTMLDivElement>(null)
  const machineArchive = useArchiveState().get(target.machineID)
  const archived = Boolean(machineArchive?.has(target.key))
  const [archiving, setArchiving] = useState(false)
  const [archiveFailed, setArchiveFailed] = useState(false)
  const openKey = useRef(target.key)
  openKey.current = target.key

  // Switching Session must never leave a primed deletion pointing at the Session the user just
  // navigated to.
  useEffect(() => {
    setMode(null)
    setBusy(false)
    setError(null)
    setArchiving(false)
    setArchiveFailed(false)
  }, [target.key])

  const close = () => {
    if (busy) return
    setMode(null)
    setError(null)
  }

  useDialogDismiss(deleteRef, close, { enabled: mode === "delete" })

  if (!target.deleteSupported && !machineArchive) return null

  async function toggleArchived() {
    if (archiving) return
    const key = target.key
    setArchiving(true)
    setArchiveFailed(false)
    try {
      const saved = setSessionArchived(target.config, target.machineID, target.agentID, target.sessionID, !archived)
      if (!archived) onArchived(key)
      await saved
    } catch {
      if (openKey.current === key) setArchiveFailed(true)
    } finally {
      if (openKey.current === key) setArchiving(false)
    }
  }

  const archiveLabel = t(archiveFailed ? "sf.archiveFailed" : archived ? "sf.restoreSession" : "sf.archiveSession")

  function beginDelete() {
    if (busy) return
    setError(null)
    setMode("delete")
  }

  async function deleteSession() {
    if (busy) return
    setBusy(true)
    setError(null)
    onDeleteStarted?.(target.key)
    try {
      await api.deleteSession(target.config, target.sessionID, target.directory)
      setMode(null)
      onDeleted(target.key)
    } catch (reason) {
      onDeleteFailed?.(target.key)
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="hr-session-actions">
      {machineArchive ? (
        <button
          type="button"
          className={`tdw-icon-button${archiveFailed ? " hr-session-action-danger" : ""}`}
          onClick={() => void toggleArchived()}
          disabled={archiving}
          aria-label={archiveLabel}
          title={archiveLabel}
        >
          {archiving ? <LoadingIcon size={15} /> : archiveFailed ? <AlertIcon size={15} /> : <ArchiveIcon size={15} restore={archived} />}
        </button>
      ) : null}
      {target.deleteSupported ? (
        <button
          type="button"
          className="tdw-icon-button hr-session-action-danger"
          onClick={beginDelete}
          disabled={busy}
          aria-expanded={mode === "delete"}
          aria-label={t("sf.deleteSession")}
          title={t("sf.deleteSession")}
        >
          <TrashIcon size={15} />
        </button>
      ) : null}

      {mode ? <div className="hr-session-action-backdrop" role="presentation" onMouseDown={close} /> : null}

      {mode === "delete" ? (
        <div className="hr-session-action-panel" role="dialog" aria-modal="true" aria-label={t("sf.deleteSession")} ref={deleteRef}>
          <div className="hr-session-action-heading">
            <div>
              <strong>{t("sf.deleteSessionTitle", { title: target.title })}</strong>
              <small>{t(target.transport === "acp" ? "sf.hideSessionSubtitle" : "sf.deleteSubtitle", { agent: target.agentLabel })}</small>
            </div>
            <button type="button" className="tdw-icon-button" data-dismiss="session-actions" onClick={close} disabled={busy} aria-label={t("sf.closeDelete")}>×</button>
          </div>
          {error ? <div className="hr-session-action-error" role="alert">{error}</div> : null}
          <div className="hr-session-action-buttons">
            <button type="button" className="tdw-button secondary" data-autofocus onClick={close} disabled={busy}>{t("sf.keepSession")}</button>
            <button type="button" className="tdw-button danger" onClick={() => void deleteSession()} disabled={busy}>
              {busy ? <LoadingIcon size={15} /> : null}
              {busy ? t("sf.deleting") : t("sf.deleteSession")}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  )
}
