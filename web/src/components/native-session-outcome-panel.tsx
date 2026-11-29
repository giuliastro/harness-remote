import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { api } from "../api"
import type { ConversationRuntime } from "../conversation-runtime"
import { listMachineProjects } from "../machineClient"
import { isMachineTransportFailure as connectionFailure } from "../machine-request-error"
import { resolveSourceSessionProject } from "../cross-machine-route-projects"
import type { NativeSessionSurfaceTarget } from "../native-session-discovery"
import {
  nativeSessionReviewEvidence,
  type NativeSessionReviewAttention
} from "../native-session-review-evidence"
import {
  loadMachineProjectOutcome,
  type MachineProjectOutcome,
  type MachineProjectOutcomeFile
} from "../project-outcome-client"
import "../native-session-outcome.css"

const MAX_VISIBLE_FILES = 12
const UNKNOWN_ATTENTION: NativeSessionReviewAttention = { complete: false, questions: 0, permissions: 0 }

type Props = {
  target: NativeSessionSurfaceTarget
  conversation: ConversationRuntime
  working: boolean
  interactionEnabled?: boolean
  onConnectionIssue?: () => void
  /** A chip in the conversation toolbar whose detail opens as a popover, instead of its own row. */
  compact?: boolean
}

type ProjectOutcomeView = {
  projectName: string
  outcome: MachineProjectOutcome
}

type OutcomeView = {
  project?: ProjectOutcomeView
  attention: NativeSessionReviewAttention
}

type AttentionLoad = {
  questions?: number
  permissions?: number
  connectionIssue: boolean
}

function fileStatus(file: MachineProjectOutcomeFile): string {
  const status = `${file.indexStatus}${file.worktreeStatus}`
  if (status === "??") return "Untracked"
  if (status.includes("U")) return "Conflict"
  if (status.includes("R")) return "Renamed"
  if (status.includes("C")) return "Copied"
  if (status.includes("D")) return "Deleted"
  if (status.includes("A")) return "Added"
  if (status.includes("M")) return "Modified"
  return "Changed"
}

function fileLabel(file: MachineProjectOutcomeFile): string {
  return file.originalPath ? `${file.originalPath} → ${file.path}` : file.path
}

function outcomeState(outcome: MachineProjectOutcome): string {
  if (outcome.dirty === true) return "Dirty"
  if (outcome.dirty === false) return "Clean"
  return "Worktree unverified"
}

async function loadProjectOutcome(target: NativeSessionSurfaceTarget): Promise<ProjectOutcomeView | null> {
  const projects = await listMachineProjects(target.config)
  const projectRoute = resolveSourceSessionProject(target, projects)
  if (!projectRoute || projectRoute.kind !== "git") return null
  const outcome = await loadMachineProjectOutcome(target.config, projectRoute.id)
  return outcome ? { projectName: projectRoute.name, outcome } : null
}

async function loadAttentionEvidence(target: NativeSessionSurfaceTarget): Promise<AttentionLoad> {
  const [questionResult, permissionResult] = await Promise.allSettled([
    api.loadQuestions(target.config, target.directory),
    api.loadPermissions(target.config, target.directory)
  ])
  return {
    ...(questionResult.status === "fulfilled" ? {
      questions: questionResult.value.filter((request) => request.sessionID === target.sessionID).length
    } : {}),
    ...(permissionResult.status === "fulfilled" ? {
      permissions: permissionResult.value.filter((request) => request.sessionID === target.sessionID).length
    } : {}),
    connectionIssue:
      (questionResult.status === "rejected" && connectionFailure(questionResult.reason))
      || (permissionResult.status === "rejected" && connectionFailure(permissionResult.reason))
  }
}

export function NativeSessionOutcomePanel({
  target,
  conversation,
  working,
  interactionEnabled = true,
  onConnectionIssue,
  compact = false
}: Props) {
  const [view, setView] = useState<OutcomeView | null>(null)
  const [expanded, setExpanded] = useState(false)
  const generationRef = useRef(0)
  const sectionRef = useRef<HTMLElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setView(null)
    setExpanded(false)
  }, [target.key])

  // The detail opens under the chip and grows leftwards from its right edge. In a narrow pane that
  // ran past the pane into the Session list, which covered it: keep it inside the conversation pane.
  useLayoutEffect(() => {
    const section = sectionRef.current
    const body = bodyRef.current
    if (!compact || !expanded || !section || !body) return
    const pane = section.closest(".hr-native-session-observer") ?? document.documentElement
    const room = section.getBoundingClientRect().right - pane.getBoundingClientRect().left - 12
    body.style.width = room > 0 ? `${Math.min(520, room)}px` : ""
  }, [compact, expanded])

  // A popover has to be dismissible the way every other popover is: outside the chip, or Escape.
  useEffect(() => {
    if (!compact || !expanded) return
    const onPointerDown = (event: PointerEvent) => {
      if (!sectionRef.current?.contains(event.target as Node)) setExpanded(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setExpanded(false)
    }
    document.addEventListener("pointerdown", onPointerDown)
    document.addEventListener("keydown", onKeyDown)
    return () => {
      document.removeEventListener("pointerdown", onPointerDown)
      document.removeEventListener("keydown", onKeyDown)
    }
  }, [compact, expanded])

  useEffect(() => {
    if (!interactionEnabled || working) {
      // The previous idle snapshot cannot certify the next turn or a disconnected target. Keep the
      // Project snapshot visible, but invalidate attention immediately so stale absence of a gate can
      // never flash/retain "Completed" before fresh permission/question reads are possible.
      setView((current) => current && current.attention.complete
        ? { ...current, attention: { ...current.attention, complete: false } }
        : current)
      return
    }
    const generation = ++generationRef.current
    let disposed = false

    void (async () => {
      const [projectResult, attentionResult] = await Promise.allSettled([
        loadProjectOutcome(target),
        loadAttentionEvidence(target)
      ])
      if (disposed || generation !== generationRef.current) return

      if (projectResult.status === "rejected" && connectionFailure(projectResult.reason)) onConnectionIssue?.()
      if (attentionResult.status === "rejected" && connectionFailure(attentionResult.reason)) onConnectionIssue?.()
      if (attentionResult.status === "fulfilled" && attentionResult.value.connectionIssue) onConnectionIssue?.()

      setView((current) => {
        const project = projectResult.status === "fulfilled"
          ? projectResult.value ?? undefined
          : current?.project
        const previousAttention = current?.attention ?? UNKNOWN_ATTENTION
        const attention = attentionResult.status === "fulfilled"
          ? {
              complete: attentionResult.value.questions !== undefined && attentionResult.value.permissions !== undefined,
              questions: attentionResult.value.questions ?? previousAttention.questions,
              permissions: attentionResult.value.permissions ?? previousAttention.permissions
            }
          : { ...previousAttention, complete: false }
        return { ...(project ? { project } : {}), attention }
      })
    })()

    return () => { disposed = true }
  }, [target.key, target.config, target.directory, target.sessionID, working, interactionEnabled, onConnectionIssue])

  const review = useMemo(
    () => nativeSessionReviewEvidence(conversation, view?.attention ?? UNKNOWN_ATTENTION),
    [conversation, view?.attention]
  )
  const outcome = view?.project?.outcome
  const visibleFiles = useMemo(() => outcome?.files?.slice(0, MAX_VISIBLE_FILES) ?? [], [outcome])
  if (!outcome && !review) return null

  const projectName = view?.project?.projectName
  const total = outcome?.totalChangedFiles
  const hiddenCount = total === undefined ? 0 : Math.max(0, total - visibleFiles.length)
  const branchOrHead = outcome?.branch || (outcome?.head ? outcome.head.slice(0, 8) : undefined)
  const state = outcome ? outcomeState(outcome) : undefined
  const diffSummary = outcome?.diffSummary
  const summary = [
    review?.label,
    branchOrHead,
    state,
    total !== undefined ? `${total} changed ${total === 1 ? "file" : "files"}` : undefined,
    diffSummary ? `+${diffSummary.insertions} / −${diffSummary.deletions}` : undefined
  ].filter(Boolean).join(" · ")
  const heading = outcome ? "Project outcome" : "Session outcome"

  return (
    <section ref={sectionRef} className={`hr-native-outcome${compact ? " compact" : ""}`} aria-label="Session outcome">
      <button
        type="button"
        className="hr-native-outcome-toggle"
        aria-expanded={expanded}
        title={compact ? [heading, projectName, summary].filter(Boolean).join(" — ") : undefined}
        onClick={() => setExpanded((current) => !current)}
      >
        <span className="hr-native-outcome-title">
          <strong>{heading}</strong>
          {projectName ? <small>{projectName}</small> : null}
        </span>
        <span className={`hr-native-outcome-summary ${outcome?.dirty === true ? "dirty" : outcome?.dirty === false ? "clean" : "unverified"}`}>
          {summary}
        </span>
      </button>

      {expanded ? (
        <div className="hr-native-outcome-body" ref={bodyRef}>
          {review ? (
            <>
              <div className="hr-native-outcome-facts" aria-label="Session review evidence">
                <span>Session <strong>{review.label}</strong></span>
                {view?.attention.permissions ? <span>Authorization <strong>{view.attention.permissions} pending</strong></span> : null}
                {view?.attention.questions ? <span>Questions <strong>{view.attention.questions} pending</strong></span> : null}
              </div>
              <p className="hr-native-outcome-note">
                {review.summary}{review.detail ? ` ${review.detail}` : ""} {review.nextAction}
              </p>
            </>
          ) : null}

          {outcome ? (
            <>
              <div className="hr-native-outcome-facts">
                {/* The narrow row hides the project name to stay on one line; it is repeated here. */}
                {projectName && !compact ? <span className="hr-native-outcome-project">Project <strong>{projectName}</strong></span> : null}
                {outcome.branch ? <span>Branch <strong>{outcome.branch}</strong></span> : null}
                {outcome.head ? <span>HEAD <strong>{outcome.head.slice(0, 8)}</strong></span> : null}
                <span>Worktree <strong>{state}</strong></span>
                {diffSummary ? <span>Tracked <strong>{diffSummary.trackedFiles} {diffSummary.trackedFiles === 1 ? "file" : "files"}</strong></span> : null}
                {diffSummary ? <span>Lines <strong>+{diffSummary.insertions} / −{diffSummary.deletions}</strong></span> : null}
                {diffSummary?.binaryFiles ? <span>Binary <strong>{diffSummary.binaryFiles}</strong></span> : null}
              </div>

              {outcome.dirty === true && visibleFiles.length ? (
                <div className="hr-native-outcome-files" aria-label="Changed files">
                  {visibleFiles.map((file, index) => (
                    <div className="hr-native-outcome-file" key={`${file.path}:${file.originalPath ?? ""}:${index}`}>
                      <span>{fileStatus(file)}</span>
                      <code title={fileLabel(file)}>{fileLabel(file)}</code>
                    </div>
                  ))}
                </div>
              ) : null}

              {outcome.dirty === false ? (
                <p className="hr-native-outcome-note">No local worktree changes are currently reported by Git.</p>
              ) : outcome.dirty === undefined ? (
                <p className="hr-native-outcome-note">Git branch or HEAD is known, but worktree status could not be verified.</p>
              ) : hiddenCount > 0 || outcome.filesTruncated ? (
                <p className="hr-native-outcome-note">
                  {visibleFiles.length ? `${visibleFiles.length} file names shown. ` : ""}
                  {hiddenCount > 0 ? `${hiddenCount} additional changed ${hiddenCount === 1 ? "file is" : "files are"} omitted by safety or display bounds.` : "Additional file names are omitted by safety or display bounds."}
                </p>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
