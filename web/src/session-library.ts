import type { Session } from "./types"

export function sessionActivityTime(session: Pick<Session, "time">): number {
  const timestamp = (value: unknown): number => {
    if (typeof value === "string" && !/^\d+(?:\.\d+)?$/.test(value.trim())) {
      value = Date.parse(value)
    }
    const numeric = Number(value)
    if (!Number.isFinite(numeric) || numeric <= 0) return 0
    // Some native clients use epoch seconds. Keep millisecond fixtures and unknown dates intact.
    const millis = numeric >= 1_000_000_000 && numeric < 10_000_000_000 ? numeric * 1_000 : numeric
    return millis <= 8.64e15 ? millis : 0
  }
  return Math.max(timestamp(session.time?.updated), timestamp(session.time?.created))
}

export function workspacePath(value: string): string {
  const slashes = value.trim().replace(/\\/g, "/").replace(/\/+$/, "")
  return /^[a-z]:($|\/)|^\/\//i.test(slashes) ? slashes.toLowerCase() : slashes || "/"
}

export function isGeneratedWorkspace(value: string): boolean {
  // Legacy bridge and direct providers may only supply the raw working directory.
  const directory = workspacePath(value)
  return /(?:^|\/)(?:\.worktrees|\.claude\/worktrees|\.codex\/worktrees|\.codex\/sandboxes|\.opencode\/worktree)(?:\/|$)/i.test(directory)
}

export type SecondarySessionReason = "missing" | "temporary" | "worktree" | "helper" | "noDirectory"

export function secondarySessionReason(session: Session, configuredDirectory = false): SecondarySessionReason | undefined {
  const kind = session.projectDirectory?.kind
  if (kind === "missing") return "missing"
  if (session.parentID && session.parentID !== session.id) return "helper"
  if (!session.directory?.trim()) return "noDirectory"
  if (configuredDirectory) return undefined
  if (kind === "temporary") return "temporary"
  // A git worktree is a real checkout the user works in, not an implementation detail. A Session
  // created there is a first-class Project and must stay in the library and in Recent; hiding every
  // linked worktree made recently used Sessions disappear from the rail. Keep only the workspaces
  // Harness Remote generates for tasks/helpers (".worktrees/...", ".claude/worktrees/...", ...)
  // secondary, because those are not Projects the user opened.
  if (isGeneratedWorkspace(session.directory)) return "worktree"
  return undefined
}

const PIN_STORAGE_KEY = "harness-remote.session-project-pins"

export function projectPinKey(machineID: string, path: string): string {
  return JSON.stringify([machineID, workspacePath(path)])
}

export function loadProjectPins(): Set<string> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(PIN_STORAGE_KEY) || "[]")
    return new Set(Array.isArray(value) ? value.filter((key): key is string => typeof key === "string") : [])
  } catch {
    return new Set()
  }
}

export function saveProjectPins(pins: ReadonlySet<string>): void {
  try {
    localStorage.setItem(PIN_STORAGE_KEY, JSON.stringify([...pins]))
  } catch {
    // Pinning still works for the current view when local storage is unavailable.
  }
}
