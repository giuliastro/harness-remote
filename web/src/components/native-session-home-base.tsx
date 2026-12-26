import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { listMachineProjects, type MachineProject } from "../machineClient"
import { canCreateNativeSession, createNativeSessionTarget } from "../native-session-create"
import {
  discoverAgentNativeSessionPageSkippingEmpty,
  nativeSessionDiscoveryErrorMessage,
  nativeSessionLaunchFailure,
  nativeSessionDiscoverySignature,
  nativeSessionSurfaceTarget,
  selectReadyNativeSessionSources,
  type NativeSessionRecord,
  type NativeSessionSurfaceTarget
} from "../native-session-discovery"
import {
  matchesFederatedSessionQuery,
  projectFederatedSession,
  type FederatedSessionBucket
} from "../native-session-federation"
import {
  federatedMoreStatesLabel,
  federatedOperationalStateLabel,
  type FederatedOperationalBucket
} from "../native-session-federation-labels"
import type { MachineAgentHost, MachineSnapshot } from "../types"
import { nativeSessionDisplayTitle } from "../native-session-title"
import { countVisibleFinishedKeys, nextFinishedKeys, unseenKeysOutsideAttention, withoutFinishedKey, type SessionRailState } from "../native-session-unseen"
import { useLanguage, useTranslator } from "../useTranslator"
import type { Translator } from "../i18n"
import { isListeningStatus, listeningBackgroundCount, quietMinutes } from "../session-status-detail"
import type { WorkspaceMachine } from "../workspaceMachines"
import { AgentIcon, AlertIcon, ArchiveIcon, ChatIcon, ChevronDownIcon, CloseIcon, LoadingIcon, PinIcon, PlusIcon, SearchIcon, ServerIcon, SlidersIcon } from "../Icons"
import "../native-session-home.css"
import "../native-session-home-ux.css"
import { harnessIconUrl } from "../harness-icons"
import { setSessionArchived, useArchiveState, useArchiveSync } from "../session-archive"
import { discoveryPassLands } from "../machine-live-refresh"
import { activeSkin, APP_PREFERENCES_CHANGED_EVENT, loadHideRules, loadRecentsEnabled, titleMatchesHideRules } from "../appPreferences"
import {
  isGeneratedWorkspace, loadProjectPins, projectPinKey, saveProjectPins, secondarySessionReason,
  sessionActivityTime, workspacePath, type SecondarySessionReason
} from "../session-library"

type Source = {
  machine: WorkspaceMachine
  snapshot: MachineSnapshot | null
  state: "loading" | "online" | "offline"
  error?: string
}

type RecordWithMachine = {
  machine: WorkspaceMachine
  /** Canonical daemon identity. WorkspaceMachine.id only identifies the saved connection locally. */
  machineID: string
  record: NativeSessionRecord
  project?: MachineProject
}

/** Sessions shown in each machine's "Recent" group: the ones used last, across every Project. */
const RECENT_GROUP_SIZE = 8
const PROJECTS_PER_MACHINE = 12
/**
 * Older listing pages are fetched on their own, so the library is the whole history and not only the
 * newest page: a Project's place and its Session count must not depend on a "load more" button that
 * belongs to no Project. Bounded per machine for very large histories; past it the button remains.
 */
const AUTO_OLDER_PAGE_ROUNDS = 25
/**
 * The agent filter holds an agent id (the shared harness select) or, from a Mahurley logo,
 * `backend:<name>`, which spans every machine running that backend.
 */
const BACKEND_FILTER_PREFIX = "backend:"
function backendFilterValue(backend: string): string {
  return `${BACKEND_FILTER_PREFIX}${backend}`
}
function isBackendFilter(filter: string): boolean {
  return filter.startsWith(BACKEND_FILTER_PREFIX)
}
function matchesAgentFilter(filter: string, agentId: string, backend: string): boolean {
  return isBackendFilter(filter) ? backend === filter.slice(BACKEND_FILTER_PREFIX.length) : agentId === filter
}
/** True when no harness filter is on, or any selected harness filter matches this Session. */
function matchesAgentFilters(filters: readonly string[], agentId: string, backend: string): boolean {
  return filters.length === 0 || filters.some((filter) => matchesAgentFilter(filter, agentId, backend))
}
/** Mahurley skin: coding-agent logos shown beside the status tabs before the rest collapse into "+N". */
const FILTER_AGENT_LIMIT = 4

type ProjectGroup = {
  key: string
  machine: WorkspaceMachine
  name: string
  directory: string
  sessions: RecordWithMachine[]
  updatedAt: number
  pinKey?: string
  secondary?: boolean
  /** The machine's "Recent" group rather than a Project. */
  recent?: boolean
}

type CreateMachine = {
  machine: WorkspaceMachine
  snapshot: MachineSnapshot
  label: string
}

type CreateProject = {
  key: string
  machine: WorkspaceMachine
  snapshot: MachineSnapshot
  project: MachineProject
}

export type CursorPageState<T> = {
  records: T[]
  firstPageCursor?: string
  nextCursor?: string
  loadedOlder: boolean
}

type AgentPageCache = CursorPageState<RecordWithMachine> & {
  machine: WorkspaceMachine
  machineID: string
  agent: MachineAgentHost
  projects: MachineProject[]
  /** Later pages scanned to find a match for the current rail filters. */
  olderProbePages?: Array<{ records: RecordWithMachine[]; nextCursor?: string }>
  olderProbeCursor?: string
}

type SessionPresentationState = "working" | "attention" | "stopped" | "ready"

type Props = {
  attentionInbox?: ReactNode
  /** Structured pending requests in `attentionInbox`, shown in the rail banner. */
  attentionInboxCount?: number
  sources: Source[]
  onOpen: (target: NativeSessionSurfaceTarget) => void
  /** Bumped by the shell after a native mutation (rename/delete) so the list re-reads its Sessions
   * immediately instead of waiting for its own refresh cycle. */
  refreshToken?: number
  /** Bumped only for an explicit user refresh. Successful first-page reads are authoritative for
   * those harness scopes so externally deleted Sessions can be pruned without making automatic
   * lifecycle refreshes destructive. */
  authoritativeRefreshToken?: number
  /** Bumped on validated Session lifecycle edges. It re-reads the index without making adapter
   * process/PID changes a reason to cancel an in-flight federated read. */
  lifecycleRevision?: number
  /** The rail already counts Sessions needing input; the mobile nav needs that count outside it. */
  onAttentionCountChange?: (count: number) => void
  /** Finished Sessions the user has not opened since, excluding those Attention already counts,
   * for the window title. */
  onUnseenReadyCountChange?: (count: number) => void
  /** Structured pending permission/question identities from the global attention index. */
  attentionSessionKeys?: ReadonlySet<string>
  /** Exposes the currently scoped attention identities so the Inbox wrapper can union counts. */
  onAttentionKeysChange?: (keys: ReadonlySet<string>) => void
  selectedKey?: string
  /** False when the selected Session is not on screen (phone list view); it then keeps its unseen mark. */
  selectionOnScreen?: boolean
  selectedState?: SessionPresentationState
  /** Fires when native Session discovery has settled at least once for the current machines. */
  onDiscoveredChange?: (discovered: boolean) => void
  /** Confirms that a shell-requested Session-index refresh has settled. */
  onRefreshComplete?: (refreshToken: number) => void
  /** Session keys whose delete transition is still visible, including the in-flight request. */
  deletingKeys?: ReadonlySet<string>
  onArchived?: (key: string) => void
  /** Successful deletes suppressed from cached pages even when an older page cannot be re-read. */
  deletedKeys?: ReadonlySet<string>
  /** Called once a fresh discovery proves a deleting Session has disappeared from the native index. */
  onDeletionSettled?: (key: string) => void
}

const SESSION_HOME_REFRESH_MS = 30_000
const COLLAPSED_PROJECT_SESSION_COUNT = 5
type SessionFilter = "all" | FederatedSessionBucket


function sessionWorking(record: NativeSessionRecord): boolean {
  const value = record.status?.type?.trim().toLowerCase() || ""
  return value === "busy"
    || value === "running"
    || value === "working"
    || value === "waiting"
    || value === "retry"
    || value === "listening"
    || value === "in_progress"
    || value === "in-progress"
}

export function sessionPresentation(record: NativeSessionRecord, t: Translator): { state: SessionPresentationState; label: string } {
  const value = record.status?.type?.trim().toLowerCase() || ""
  if (value.includes("error") || value.includes("fail") || value.includes("attention")) {
    return { state: "attention", label: t("sf.statusAttention") }
  }
  if (value === "retry") return { state: "working", label: t("sf.statusRetrying") }
  if (value === "waiting") return { state: "working", label: t("sf.statusWaiting") }
  if (value === "listening") return { state: "working", label: t("sf.statusListening", { count: listeningBackgroundCount(record.status) }) }
  const quiet = quietMinutes(record.status)
  if (quiet !== null) return { state: "working", label: t("sf.statusQuiet", { minutes: quiet }) }
  if (sessionWorking(record)) return { state: "working", label: t("sf.statusWorking") }
  return { state: "ready", label: t("sf.statusReady") }
}

function presentationLabel(state: SessionPresentationState, t: Translator): string {
  return state === "working"
    ? t("sf.statusWorking")
    : state === "attention"
      ? t("sf.statusAttention")
      : state === "stopped"
        ? t("sf.statusStopped")
        : t("sf.statusReady")
}


function recordKey(item: RecordWithMachine): string {
  return `${item.machineID}:${item.record.key}`
}

function pageScopeKey(machineID: string, agentID: string): string {
  return `${machineID}\u0000${agentID}`
}

function uniqueSessionRecords(records: RecordWithMachine[]): RecordWithMachine[] {
  const unique = new Map<string, RecordWithMachine>()
  for (const item of records) unique.set(recordKey(item), item)
  return [...unique.values()]
}

function uniquePageRecords<T>(records: T[], key: (record: T) => string): T[] {
  const unique = new Map<string, T>()
  for (const record of records) unique.set(key(record), record)
  return [...unique.values()]
}

/** Overlay a fresh first page without losing rows that moved across its boundary after older pages
 * were loaded. Before pagination begins, a refresh remains an exact replacement. */
export function refreshCursorPage<T>(
  current: CursorPageState<T> | undefined,
  records: T[],
  nextCursor: string | undefined,
  key: (record: T) => string
): CursorPageState<T> {
  const loadedOlder = current?.loadedOlder === true
  return {
    records: uniquePageRecords([...(loadedOlder ? current.records : []), ...records], key),
    firstPageCursor: nextCursor,
    nextCursor: loadedOlder ? current?.nextCursor : nextCursor,
    loadedOlder
  }
}

/** Add one explicitly requested older page and advance only that cursor chain. */
export function appendCursorPage<T>(
  current: CursorPageState<T>,
  records: T[],
  nextCursor: string | undefined,
  key: (record: T) => string
): CursorPageState<T> {
  return {
    ...current,
    records: uniquePageRecords([...current.records, ...records], key),
    nextCursor,
    loadedOlder: true
  }
}

export function sameCursorPageLineage<T>(
  current: Pick<CursorPageState<T>, "firstPageCursor" | "nextCursor"> | undefined,
  refreshed: Pick<CursorPageState<T>, "firstPageCursor" | "nextCursor">
): boolean {
  return Boolean(current)
    && current?.firstPageCursor === refreshed.firstPageCursor
    && current?.nextCursor === refreshed.nextCursor
}

/** Return the first cached older page containing a record that survives the active filters. */
export function firstMatchingOlderPage<T>(pages: Array<{ records: T[] }>, matches: (record: T) => boolean): number {
  return pages.findIndex((page) => page.records.some(matches))
}

function sessionActivityCompare(left: RecordWithMachine, right: RecordWithMachine): number {
  const updated = sessionActivityTime(right.record.session) - sessionActivityTime(left.record.session)
  if (updated) return updated
  const machine = left.machine.id.localeCompare(right.machine.id)
  if (machine) return machine
  return left.record.key.localeCompare(right.record.key)
}

function visualProjectKey(item: RecordWithMachine): string {
  const nativeDirectory = item.record.session.directory || ""
  return item.project
    ? `${item.machine.id}\u0000project:${item.project.id}`
    : `${item.machine.id}\u0000directory:${nativeDirectory}`
}

/**
 * Reconcile native truth into the rail without using changing harness timestamps as layout
 * coordinates. Existing rows keep their relative positions; genuinely new rows may enter at the
 * front, while explicit older-page loads append. A native first-page read is allowed to omit a row
 * transiently (active writer, pagination boundary, adapter lag), so callers may retain missing rows
 * while the same machine+harness source still exists. Explicit local deletes always win.
 */
export function reconcileStableSessionRecords(
  previous: RecordWithMachine[],
  fresh: RecordWithMachine[],
  {
    deletedKeys,
    keepMissing,
    newPosition = "front"
  }: {
    deletedKeys?: ReadonlySet<string>
    keepMissing?: (record: RecordWithMachine) => boolean
    newPosition?: "front" | "back"
  } = {}
): RecordWithMachine[] {
  const freshByKey = new Map<string, RecordWithMachine>()
  for (const item of fresh) {
    const key = recordKey(item)
    if (!deletedKeys?.has(key)) freshByKey.set(key, item)
  }

  const retained: RecordWithMachine[] = []
  for (const prior of previous) {
    const key = recordKey(prior)
    if (deletedKeys?.has(key)) continue
    const current = freshByKey.get(key)
    if (current) {
      retained.push(current)
      freshByKey.delete(key)
      continue
    }
    if (keepMissing?.(prior)) retained.push(prior)
  }

  const newcomers = [...freshByKey.values()].sort(sessionActivityCompare)
  if (previous.length === 0) return newcomers
  if (newPosition === "back") return [...retained, ...newcomers]

  // New activity belongs at the front of its existing Project, not at the front of the whole rail.
  // Otherwise creating or discovering a Session in Project B makes Project B jump above Project A.
  // Truly new Projects may enter at the front because no existing visual anchor is displaced.
  const result = [...retained]
  const newcomerGroups = new Map<string, RecordWithMachine[]>()
  for (const item of newcomers) {
    const key = visualProjectKey(item)
    newcomerGroups.set(key, [...(newcomerGroups.get(key) || []), item])
  }
  const newProjectRecords: RecordWithMachine[] = []
  for (const [projectKey, projectNewcomers] of newcomerGroups) {
    const existingIndex = result.findIndex((item) => visualProjectKey(item) === projectKey)
    if (existingIndex >= 0) result.splice(existingIndex, 0, ...projectNewcomers)
    else newProjectRecords.push(...projectNewcomers)
  }
  return [...newProjectRecords, ...result]
}

function relativeTime(timestamp: number): string {
  if (!timestamp) return ""
  const delta = Math.max(0, Date.now() - timestamp)
  if (delta < 60_000) return "now"
  if (delta < 3_600_000) return `${Math.max(1, Math.round(delta / 60_000))}m`
  if (delta < 86_400_000) return `${Math.round(delta / 3_600_000)}h`
  return `${Math.round(delta / 86_400_000)}d`
}

function fallbackProjectName(record: NativeSessionRecord): string {
  const explicit = record.session.project?.name?.trim()
  if (explicit) return explicit
  const parts = (record.session.directory || "").split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] || record.session.directory || "Ungrouped"
}

function projectPathForSession(record: NativeSessionRecord): string {
  const { session } = record
  if (session.projectDirectory?.root) return session.projectDirectory.root
  const worktree = session.project?.worktree
  // Some providers use "/" to mean their global project.
  if (worktree && workspacePath(worktree) !== "/" && pathContains(worktree, session.directory)) return worktree
  return session.directory || ""
}

function reasonForItem(item: RecordWithMachine): SecondarySessionReason | undefined {
  return secondarySessionReason(item.record.session, Boolean(item.project?.configured
    && workspacePath(item.project.path) === workspacePath(item.record.session.directory || "")))
}

function normalizedPath(value: string): { value: string; caseInsensitive: boolean } {
  let normalized = value.trim().replace(/\\/g, "/").replace(/\/+$/, "")
  if (!normalized) normalized = "/"
  const caseInsensitive = /^[A-Za-z]:\//.test(normalized)
  if (caseInsensitive) normalized = normalized.toLowerCase()
  return { value: normalized, caseInsensitive }
}

function pathContains(projectPath: string, sessionDirectory: string): boolean {
  if (!projectPath || !sessionDirectory) return false
  const project = normalizedPath(projectPath)
  const session = normalizedPath(sessionDirectory)
  let root = project.value
  let candidate = session.value
  if (project.caseInsensitive || session.caseInsensitive) {
    root = root.toLowerCase()
    candidate = candidate.toLowerCase()
  }
  return candidate === root || candidate.startsWith(root === "/" ? "/" : `${root}/`)
}

function catalogProject(record: NativeSessionRecord, projects: MachineProject[], machineID: string): MachineProject | undefined {
  const directory = projectPathForSession(record)
  if (!directory) return undefined
  return projects
    .filter((project) => project.machineId === machineID
      && (project.configured || !isGeneratedWorkspace(project.path))
      && (workspacePath(project.path) === workspacePath(directory)
        || (!record.session.projectDirectory?.root && project.kind === "git" && pathContains(project.path, directory))))
    .sort((left, right) => normalizedPath(right.path).value.length - normalizedPath(left.path).value.length)[0]
}

/** True when any segment of the path is hidden (".claude/worktrees", ".codex-…"). */
function hasHiddenSegment(value: string): boolean {
  return value.split(/[\\/]+/).some((segment) => segment.startsWith(".") && segment !== "." && segment !== "..")
}

/**
 * New Session Project list: the catalog plus the folders the user actually has
 * Sessions in (only inside a configured root, so the daemon accepts them), hidden folders left out,
 * ordered by last use with the chosen agent, then last use overall, then name.
 */
function projectsByRecentUse(catalog: MachineProject[], records: RecordWithMachine[], machineID: string, agentID: string): MachineProject[] {
  const roots = catalog.filter((project) => project.configured)
  const members = catalog.filter((project) => !project.configured)
  const extra = new Map<string, MachineProject>()
  const lastUse = new Map<string, number>()
  const lastUseWithAgent = new Map<string, number>()
  for (const item of records) {
    const directory = item.project?.path || projectPathForSession(item.record)
    if (!directory || hasHiddenSegment(directory) || reasonForItem(item)) continue
    const member = members
      .filter((project) => pathContains(project.path, directory))
      .sort((left, right) => right.path.length - left.path.length)[0]
    let key: string
    if (member) {
      key = member.id
    } else {
      const root = roots.find((project) => pathContains(project.path, directory))
      if (!root) continue
      if (normalizedPath(root.path).value === normalizedPath(directory).value) {
        key = root.id
      } else {
        key = `session-dir:${normalizedPath(directory).value}`
        if (!extra.has(key)) {
          extra.set(key, {
            id: key,
            machineId: machineID,
            name: directory.split(/[\\/]+/).filter(Boolean).pop() || directory,
            path: directory,
            kind: "directory"
          })
        }
      }
    }
    const at = sessionActivityTime(item.record.session)
    lastUse.set(key, Math.max(lastUse.get(key) || 0, at))
    if (item.record.agentId === agentID) lastUseWithAgent.set(key, Math.max(lastUseWithAgent.get(key) || 0, at))
  }
  return [...catalog, ...extra.values()]
    .filter((project) => project.configured || (!project.name.startsWith(".") && !isGeneratedWorkspace(project.path)))
    .sort((left, right) =>
      (lastUseWithAgent.get(right.id) || 0) - (lastUseWithAgent.get(left.id) || 0)
      || (lastUse.get(right.id) || 0) - (lastUse.get(left.id) || 0)
      || left.name.localeCompare(right.name))
}

export function projectGroups(records: RecordWithMachine[], secondaryLabel: string): ProjectGroup[] {
  const groups = new Map<string, ProjectGroup>()
  for (const item of records) {
    const project = item.project
    const secondary = Boolean(reasonForItem(item))
    const directory = secondary ? "" : project?.path || projectPathForSession(item.record)
    const key = `${item.machine.id}\u0000${secondary ? "secondary" : `project:${workspacePath(directory)}`}`
    const updatedAt = sessionActivityTime(item.record.session)
    const existing = groups.get(key)
    if (existing) {
      existing.sessions.push(item)
      existing.updatedAt = Math.max(existing.updatedAt, updatedAt)
      continue
    }
    groups.set(key, {
      key,
      machine: item.machine,
      name: secondary ? secondaryLabel : project?.name || item.record.session.project?.name?.trim()
        || directory.split(/[\\/]+/).filter(Boolean).pop() || fallbackProjectName(item.record),
      directory,
      sessions: [item],
      updatedAt,
      secondary,
      pinKey: secondary || !directory ? undefined : projectPinKey(item.machineID, directory)
    })
  }

  return [...groups.values()].map((group) => ({ ...group, sessions: group.sessions.sort(sessionActivityCompare) }))
}

/**
 * Library order: pinned Projects first, then every other Project by its most recent Session, with
 * "Other sessions" last. Nothing else ranks a Project: a configured root or a git checkout that was
 * used a month ago must not sit above one used today.
 */
export function compareProjectGroups(left: ProjectGroup, right: ProjectGroup, pins: ReadonlySet<string>): number {
  return Number(Boolean(left.secondary)) - Number(Boolean(right.secondary))
    || Number(pins.has(right.pinKey || "")) - Number(pins.has(left.pinKey || ""))
    || right.updatedAt - left.updatedAt
    || left.name.localeCompare(right.name)
    || left.key.localeCompare(right.key)
}

function nativeCreateAgents(snapshot: MachineSnapshot): MachineAgentHost[] {
  // Keep installed but unavailable harnesses visible in New Session; the controls below disable
  // them while `canCreateNativeSession` remains the gate for selecting/creating a Session.
  return snapshot.agents.filter((agent) => agent.transport === "acp" || agent.transport === "http")
}

// "failed" means the daemon could not start the harness at all (for example `spawn mimo ENOENT`).
type AgentLoadState =
  | { state: "loading" | "retrying" }
  | { state: "failed", error: string }

const AGENT_LOADING: AgentLoadState = { state: "loading" }
const AGENT_RETRYING: AgentLoadState = { state: "retrying" }

/**
 * The connection box after one Session index read, for one harness. "Starting…" belongs to a harness
 * that has not answered yet. Once it has answered, a read that is merely slow (MiMo's listing can
 * exceed the per-harness budget) or a transient error the quick retries may clear keeps it quiet with
 * its rows on screen; it used to flash "Starting…" again on every such read. A launch failure, or an
 * error still there after the quick retries, is shown whatever came before.
 */
export function agentLoadAfterRead(read: {
  answered: boolean
  page: boolean
  launchFailure: string | null
  errorMessage: string | null
  retriesSpent: boolean
}): AgentLoadState | null {
  if (read.page) return null
  const error = read.launchFailure ?? (read.retriesSpent ? read.errorMessage : null)
  if (error) return { state: "failed", error }
  if (read.answered) return null
  // A timeout only means the adapter is still starting (a cold npx adapter routinely misses the
  // first budget), so it keeps reading "Starting…". "Retrying…" is kept for a real error that the
  // quick retries may still clear.
  return read.errorMessage ? AGENT_RETRYING : AGENT_LOADING
}

function sameAgentLoadState(a: AgentLoadState | undefined, b: AgentLoadState | undefined): boolean {
  if (!a || !b) return a === b
  return a.state === b.state && (a.state !== "failed" || b.state !== "failed" || a.error === b.error)
}

function sameAgentLoad(a: Record<string, AgentLoadState>, b: Record<string, AgentLoadState>): boolean {
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every((key) => sameAgentLoadState(a[key], b[key]))
}

export function NativeSessionHome({
  attentionInbox,
  attentionInboxCount = 0,
  sources,
  onOpen,
  refreshToken = 0,
  authoritativeRefreshToken = 0,
  lifecycleRevision = 0,
  onAttentionCountChange,
  onUnseenReadyCountChange,
  attentionSessionKeys,
  onAttentionKeysChange,
  onDiscoveredChange,
  onRefreshComplete,
  selectedKey: selectedKeyProp,
  selectionOnScreen = true,
  selectedState,
  deletingKeys,
  onArchived,
  deletedKeys,
  onDeletionSettled
}: Props) {
  // A Session counts as open only while it is on screen: on a phone, back on the list it is not,
  // so its unseen mark ("Just finished") must survive until it is opened again.
  const selectedKey = selectionOnScreen ? selectedKeyProp : undefined
  const t = useTranslator()
  const language = useLanguage()
  const [records, setRecords] = useState<RecordWithMachine[]>([])
  const [projectsByMachine, setProjectsByMachine] = useState<Record<string, MachineProject[]>>({})
  const [loading, setLoading] = useState(false)
  const [loadedSignature, setLoadedSignature] = useState<string | null>(null)
  const [revision, setRevision] = useState(0)
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(() => new Set())
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(() => new Set())
  const [openedProjects, setOpenedProjects] = useState<Set<string>>(() => new Set())
  const [pinnedProjects, setPinnedProjects] = useState(loadProjectPins)
  useEffect(() => saveProjectPins(pinnedProjects), [pinnedProjects])
  const [collapsedMachines, setCollapsedMachines] = useState<Set<string>>(() => new Set())
  const [projectLimits, setProjectLimits] = useState<Record<string, number>>({})
  const [createOpen, setCreateOpen] = useState(false)
  const [createMachineID, setCreateMachineID] = useState("")
  const [createProjectKey, setCreateProjectKey] = useState("")
  const [createAgentID, setCreateAgentID] = useState("")
  const [createTitle, setCreateTitle] = useState("")
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const [discoveryError, setDiscoveryError] = useState<string | null>(null)
  // Harnesses whose Sessions are not on screen yet, keyed by page scope. "loading" while the first
  // read is in flight; "retrying" after it failed (a cold adapter can take minutes). Without this a
  // machine showed its green dot and an empty list, with nothing saying that work was still going on.
  const [agentLoad, setAgentLoad] = useState<Record<string, AgentLoadState>>({})
  const [loadingOlderMachines, setLoadingOlderMachines] = useState<ReadonlySet<string>>(() => new Set())
  const [probingOlderMachines, setProbingOlderMachines] = useState<ReadonlySet<string>>(() => new Set())
  const olderRequests = useRef(new Set<string>())
  const [olderSessionErrors, setOlderSessionErrors] = useState<Record<string, string | undefined>>({})
  const [query, setQuery] = useState("")
  // Compact skin: search and filters open from a magnifier in the top bar, and New Session is a
  // "+" beside it. Both render into a slot the top bar provides; without the slot nothing moves.
  const [searchOpen, setSearchOpen] = useState(false)
  // The coding agents available across every online machine, one logo each. A logo filters by
  // backend (`backend:<name>`), not by one agent id: two machines can run the same backend under
  // different agent ids, and the first machine's id would hide the second machine's Sessions.
  const onlineAgents = useMemo(() => {
    const seen = new Map<string, { backend: string; label: string }>()
    for (const source of sources) {
      if (source.state !== "online") continue
      for (const agent of source.snapshot?.agents ?? []) {
        if (agent.state === "unavailable" || seen.has(agent.backend)) continue
        seen.set(agent.backend, { backend: agent.backend, label: agent.label })
      }
    }
    return [...seen.values()]
  }, [sources])
  const [recentsEnabled, setRecentsEnabled] = useState(loadRecentsEnabled)
  const [compactSkin, setCompactSkin] = useState(() => activeSkin() === "compact")
  const [hideRules, setHideRules] = useState(loadHideRules)
  const [showHidden, setShowHidden] = useState(false)
  useEffect(() => {
    const sync = () => {
      setRecentsEnabled(loadRecentsEnabled())
      setCompactSkin(activeSkin() === "compact")
      setHideRules(loadHideRules())
    }
    window.addEventListener(APP_PREFERENCES_CHANGED_EVENT, sync)
    return () => window.removeEventListener(APP_PREFERENCES_CHANGED_EVENT, sync)
  }, [])
  const [topbarSlot, setTopbarSlot] = useState<HTMLElement | null>(null)
  useEffect(() => {
    setTopbarSlot(document.getElementById("hr-topbar-home-slot"))
  }, [])
  useEffect(() => {
    if (!searchOpen) return
    document.querySelector<HTMLInputElement>(".hr-native-home-tools.search-open input[type=search]")?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSearchOpen(false)
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [searchOpen])
  // The rail keeps two rows of chrome: status tabs, then search + filters + New Session. Everything
  // rarer (machine, harness, project, model, extra states, hidden Sessions) lives in the filter
  // panel, and the filters that are on stay visible as chips under the search field.
  const [filterOpen, setFilterOpen] = useState(false)
  const [attentionOpen, setAttentionOpen] = useState(false)
  const filterPanelRef = useRef<HTMLDivElement | null>(null)
  const createPanelRef = useRef<HTMLDivElement | null>(null)
  const filterButtonRef = useRef<HTMLButtonElement | null>(null)
  const createButtonRef = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    if (!filterOpen && !createOpen) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (filterOpen && !filterPanelRef.current?.contains(target) && !filterButtonRef.current?.contains(target)) {
        setFilterOpen(false)
      }
      if (createOpen && !creating && !createPanelRef.current?.contains(target) && !createButtonRef.current?.contains(target)) {
        setCreateOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      if (createOpen && !creating) setCreateOpen(false)
      if (filterOpen) setFilterOpen(false)
    }
    window.addEventListener("pointerdown", onPointerDown)
    window.addEventListener("keydown", onKeyDown)
    return () => {
      window.removeEventListener("pointerdown", onPointerDown)
      window.removeEventListener("keydown", onKeyDown)
    }
  }, [createOpen, creating, filterOpen])
  const [filter, setFilter] = useState<SessionFilter>("all")
  useEffect(() => {
    if (filter === "attention") setAttentionOpen(false)
  }, [filter])
  const [machineFilter, setMachineFilter] = useState("")
  const [agentFilters, setAgentFilters] = useState<string[]>([])
  // More agents than fit beside the status tabs at phone width: show three, keep the filtered ones
  // visible, and let "+N" open the rest on a row of their own.
  const [agentsExpanded, setAgentsExpanded] = useState(false)
  const visibleFilterAgents = useMemo(() => {
    if (agentsExpanded || onlineAgents.length <= FILTER_AGENT_LIMIT) return onlineAgents
    const shown = onlineAgents.slice(0, FILTER_AGENT_LIMIT - 1)
    const selected = onlineAgents.filter((agent) => agentFilters.includes(backendFilterValue(agent.backend)))
    for (const agent of selected) {
      if (!shown.includes(agent)) shown[shown.length - 1] = agent
    }
    return shown
  }, [agentFilters, agentsExpanded, onlineAgents])
  const hiddenFilterAgentCount = onlineAgents.length - visibleFilterAgents.length
  const [projectFilter, setProjectFilter] = useState("")
  const [modelFilter, setModelFilter] = useState("")
  const selectedRowRef = useRef<HTMLButtonElement | null>(null)
  // The Session last opened by clicking its row here. The click already put that row where the user
  // is looking: scrolling to the same Session's row under its Project (Recent lists it twice) moved
  // the list away from it.
  const clickedRowKeyRef = useRef<string | null>(null)
  const pageCache = useRef<Map<string, AgentPageCache>>(new Map())
  const pageCacheSignature = useRef<string | null>(null)
  // Harnesses that answered a Session index read since their machine endpoint appeared. Kept apart
  // from the page cache, which is cleared whenever any adapter restarts (its cursors die with it):
  // that clear used to put every harness back on "Starting…" for a few seconds.
  const answeredScopes = useRef<{ endpoint: string; scopes: Set<string> }>({ endpoint: "", scopes: new Set() })
  const deletedKeysRef = useRef(deletedKeys)
  deletedKeysRef.current = deletedKeys
  const authoritativeRefreshApplied = useRef(authoritativeRefreshToken)
  const discoveryRetry = useRef<{ signature: string | null; attempt: number }>({ signature: null, attempt: 0 })
  // Every refresh, lifecycle edge and poll restarts the read below. A read of the same machines and
  // harnesses that a newer one superseded is still a correct answer, and dropping it meant a cadence
  // faster than the slowest harness (a machine poll every 1.5s against an 8s read) applied nothing,
  // ever: those harnesses stayed on "Starting…" for good. Passes are numbered; one is dropped only
  // when the machines changed or a newer pass already landed.
  const discoveryPassStarted = useRef(0)
  const discoveryPassApplied = useRef(0)
  const currentDiscoveryIdentity = useRef("")
  const onRefreshCompleteRef = useRef(onRefreshComplete)
  onRefreshCompleteRef.current = onRefreshComplete
  const [presentationOverrides, setPresentationOverrides] = useState<Record<string, SessionPresentationState>>({})

  const { ready: discoveryReady, sources: readySources } = selectReadyNativeSessionSources(sources)
  const machineSignature = sources.map(({ machine, snapshot, state }) =>
    [
      machine.id,
      machine.config.host,
      machine.config.port,
      machine.config.username,
      machine.config.password,
      machine.config.agentId || "",
      snapshot?.machine.id || state,
      snapshot?.agents.map((agent) => `${agent.id}:${agent.backend}:${agent.transport}:${agent.processID ?? ""}:${agent.state}`).join(",") || ""
    ].join(":")
  ).join("|")
  // Adapter startup changes state and PID while the first Session pages are still loading. Those
  // changes invalidate ACP cursors, but must not cancel the whole federated read and discard pages
  // already returned by other harnesses. Membership and endpoint changes still start a new read.
  const discoverySignature = nativeSessionDiscoverySignature(sources)
  // Only an endpoint change is a new first load. Adapter lifecycle changes are handled by the
  // periodic refresh after the current federated read settles.
  const endpointSignature = sources.map(({ machine }) =>
    [
      machine.id,
      machine.config.host,
      machine.config.port,
      machine.config.username,
      machine.config.password,
      machine.config.agentId || ""
    ].join(":")
  ).join("|")
  currentDiscoveryIdentity.current = `${endpointSignature}\u0001${discoverySignature}`
  const loaded = discoveryReady && loadedSignature === endpointSignature
  // Whether the read for the current snapshot has landed. Only used where showing stale emptiness
  // would be wrong (e.g. "No Sessions on this machine" for a machine that just came back).
  const [currentSignature, setCurrentSignature] = useState<string | null>(null)
  const snapshotLoaded = loaded && currentSignature === discoverySignature

  useEffect(() => {
    if (!loaded || loading || !deletingKeys?.size || !onDeletionSettled) return
    const visibleKeys = new Set(records.map(recordKey))
    for (const key of deletingKeys) {
      if (!visibleKeys.has(key)) onDeletionSettled(key)
    }
  }, [loaded, loading, records, deletingKeys, onDeletionSettled])

  useEffect(() => {
    if (!selectedKey || !selectedState) return
    setPresentationOverrides((current) => current[selectedKey] === selectedState
      ? current
      : { ...current, [selectedKey]: selectedState })
  }, [selectedKey, selectedState])

  useEffect(() => {
    if (machineFilter && !sources.some(({ machine }) => machine.id === machineFilter)) setMachineFilter("")
  }, [machineFilter, sources])

  useEffect(() => {
    if (!sources.length) {
      pageCache.current.clear()
      pageCacheSignature.current = machineSignature
      setRecords([])
      setProjectsByMachine({})
      setPresentationOverrides({})
      setOlderSessionErrors({})
      setAgentLoad({})
      setLoadedSignature(endpointSignature)
      setCurrentSignature(discoverySignature)
      setLoading(false)
      onRefreshCompleteRef.current?.(refreshToken)
      return
    }
    if (!discoveryReady) {
      setLoading(true)
      setDiscoveryError(null)
      return
    }
    if (discoveryRetry.current.signature !== discoverySignature) {
      discoveryRetry.current = { signature: discoverySignature, attempt: 0 }
    }
    let cancelled = false
    let retryTimer: number | undefined
    const pass = ++discoveryPassStarted.current
    const passIdentity = `${endpointSignature}\u0001${discoverySignature}`
    // Superseded is not stale: see discoveryPassStarted.
    const outdated = () => !discoveryPassLands(
      { number: pass, identity: passIdentity, superseded: cancelled },
      { lastApplied: discoveryPassApplied.current, currentIdentity: currentDiscoveryIdentity.current }
    )
    const latest = () => pass === discoveryPassStarted.current
    setLoading(true)
    setDiscoveryError(null)
    setOlderSessionErrors({})
    const authoritativeRefresh = authoritativeRefreshToken !== authoritativeRefreshApplied.current
    // Only a harness with nothing on screen yet gets an indicator: a background refresh of rows the
    // user already sees stays quiet. A harness that failed before keeps "retrying" (or its launch
    // error) until it answers.
    setAgentLoad((current) => {
      const next: Record<string, AgentLoadState> = {}
      for (const { machine, snapshot } of readySources) {
        for (const agent of snapshot?.agents ?? []) {
          const scope = pageScopeKey(machine.id, agent.id)
          const previous = current[scope]
          if (previous && previous.state !== "loading") next[scope] = previous
          else if (!answeredScopes.current.scopes.has(scope)) next[scope] = AGENT_LOADING
        }
      }
      return sameAgentLoad(current, next) ? current : next
    })
    void Promise.all(readySources.map(async ({ machine, snapshot }) => {
      if (!snapshot) return { machine, snapshot, projects: [] as MachineProject[], pages: [] }
      const [pages, projects] = await Promise.all([
        Promise.all(snapshot.agents.map(async (agent) => {
          try {
            return { agent, page: await discoverAgentNativeSessionPageSkippingEmpty(machine.config, agent), launchFailure: null, errorMessage: null }
          } catch (error) {
            return { agent, page: null, launchFailure: nativeSessionLaunchFailure(error), errorMessage: nativeSessionDiscoveryErrorMessage(error) }
          }
        })),
        listMachineProjects(machine.config).catch(() => [] as MachineProject[])
      ])
      return { machine, snapshot, projects, pages }
    })).then((results) => {
      if (outdated()) return
      discoveryPassApplied.current = pass
      // A cold npx adapter can exceed the per-harness discovery budget even though it is starting
      // correctly. Retry only the failed pages a few times instead of leaving PI/DeepSeek at zero
      // until the next periodic refresh; a successful pass resets the backoff. A harness the daemon
      // cannot launch at all is not retried quickly: it shows its error, and the periodic refresh
      // still notices once it is installed or fixed. Any other error (not a timeout) that is still
      // there once the quick retries are spent is shown too: the shell reports a missing command in
      // the Windows display language, so its wording cannot be matched.
      const failed = results.some((result) => result.pages.some((entry) => entry.page === null && !entry.launchFailure))
      const retriesSpent = discoveryRetry.current.attempt >= 3
      if (failed && !retriesSpent && !cancelled) {
        discoveryRetry.current.attempt += 1
        retryTimer = window.setTimeout(() => setRevision((value) => value + 1), 3_000 * discoveryRetry.current.attempt)
      } else if (!failed) {
        discoveryRetry.current.attempt = 0
      }
      const loadingMachineIDs = new Set(sources.filter(({ state }) => state === "loading").map(({ machine }) => machine.id))
      setProjectsByMachine((current) => Object.fromEntries([
        ...Object.entries(current).filter(([machineID]) => loadingMachineIDs.has(machineID)),
        ...results.map((result) => [result.machine.id, result.projects])
      ]))
      // Unlike `loaded`, the page cache follows the agent processes: ACP cursors are bound to the
      // connection that issued them. The visible rows survive through the reconciliation below.
      if (pageCacheSignature.current !== machineSignature) pageCache.current.clear()
      pageCacheSignature.current = machineSignature
      const activeScopes = new Set<string>()
      const authoritativeScopes = new Set<string>()
      // Keep previously loaded rows for a source whose next connection probe has not settled yet.
      for (const source of sources) {
        if (source.state !== "loading" || !source.snapshot) continue
        for (const agent of source.snapshot.agents) {
          activeScopes.add(pageScopeKey(source.machine.id, agent.id))
        }
      }
      for (const result of results) {
        if (!result.snapshot) continue
        for (const { agent, page } of result.pages) {
          const scope = pageScopeKey(result.machine.id, agent.id)
          activeScopes.add(scope)
          const existing = pageCache.current.get(scope)
          if (!page) continue
          if (authoritativeRefresh) authoritativeScopes.add(scope)
          const firstRecords = page.records.map((record) => ({
            machine: result.machine,
            machineID: result.snapshot!.machine.id,
            record,
            project: catalogProject(record, result.projects, result.snapshot!.machine.id)
          }))
          const refreshed = refreshCursorPage(authoritativeRefresh ? undefined : existing, firstRecords, page.nextCursor, recordKey)
          const preserveProbeCache = !authoritativeRefresh && sameCursorPageLineage(existing, refreshed)
          const recordsForScope = uniqueSessionRecords(refreshed.records)
            .filter((item) => !deletedKeysRef.current?.has(recordKey(item)))
          pageCache.current.set(scope, {
            machine: result.machine,
            machineID: result.snapshot.machine.id,
            agent,
            projects: result.projects,
            records: recordsForScope,
            firstPageCursor: refreshed.firstPageCursor,
            nextCursor: refreshed.nextCursor,
            loadedOlder: refreshed.loadedOlder,
            ...(preserveProbeCache ? {
              olderProbePages: existing?.olderProbePages,
              olderProbeCursor: existing?.olderProbeCursor
            } : {})
          })
        }
      }
      for (const scope of pageCache.current.keys()) {
        if (!activeScopes.has(scope)) pageCache.current.delete(scope)
      }
      setPresentationOverrides({})
      const freshRecords = uniqueSessionRecords([...pageCache.current.values()].flatMap((entry) => entry.records))
      setRecords((current) => reconcileStableSessionRecords(current, freshRecords, {
        deletedKeys: deletedKeysRef.current,
        keepMissing: (item) => {
          const scope = pageScopeKey(item.machine.id, item.record.agentId)
          return activeScopes.has(scope) && (!authoritativeRefresh || !authoritativeScopes.has(scope))
        }
      }))
      if (authoritativeRefresh) authoritativeRefreshApplied.current = authoritativeRefreshToken
      // The rows above are now on screen, so the indicator ends together with them. A harness that
      // did not answer stays marked while the retries and the periodic refresh keep asking.
      const answered = answeredScopes.current.endpoint === endpointSignature
        ? answeredScopes.current.scopes
        : new Set<string>()
      for (const scope of [...answered]) if (!activeScopes.has(scope)) answered.delete(scope)
      for (const result of results) {
        for (const { agent, page } of result.pages) if (page) answered.add(pageScopeKey(result.machine.id, agent.id))
      }
      answeredScopes.current = { endpoint: endpointSignature, scopes: answered }
      setAgentLoad((current) => {
        const next = { ...current }
        for (const result of results) {
          for (const { agent, page, launchFailure, errorMessage } of result.pages) {
            const scope = pageScopeKey(result.machine.id, agent.id)
            const state = agentLoadAfterRead({
              answered: answered.has(scope),
              page: Boolean(page),
              launchFailure,
              errorMessage,
              retriesSpent
            })
            if (state) next[scope] = state
            else delete next[scope]
          }
        }
        return sameAgentLoad(current, next) ? current : next
      })
      setLoadedSignature(endpointSignature)
      setCurrentSignature(discoverySignature)
    }).catch((reason) => {
      if (!outdated() && latest()) {
        setLoadedSignature(endpointSignature)
        setCurrentSignature(discoverySignature)
        setDiscoveryError(reason instanceof Error ? reason.message : String(reason))
      }
    }).finally(() => {
      // Only the newest pass ends the spinner; any pass whose rows landed completes its own refresh
      // request (the workspace ignores a token older than the one it is waiting for).
      if (latest()) setLoading(false)
      if (latest() || discoveryPassApplied.current === pass) onRefreshCompleteRef.current?.(refreshToken)
    })
    return () => { cancelled = true; if (retryTimer) window.clearTimeout(retryTimer) }
  }, [revision, refreshToken, authoritativeRefreshToken, lifecycleRevision, discoveryReady, discoverySignature, endpointSignature, deletedKeys])

  useEffect(() => {
    if (!loaded || document.visibilityState !== "visible") return
    const timer = window.setInterval(() => setRevision((value) => value + 1), SESSION_HOME_REFRESH_MS)
    return () => window.clearInterval(timer)
  }, [loaded])

  const liveStateForItem = useCallback((item: RecordWithMachine): SessionPresentationState | undefined => {
    const targetKey = recordKey(item)
    if (attentionSessionKeys?.has(targetKey)) return "attention"
    return targetKey === selectedKey && selectedState
      ? selectedState
      : presentationOverrides[targetKey]
  }, [attentionSessionKeys, presentationOverrides, selectedKey, selectedState])

  const presentationForItem = useCallback((item: RecordWithMachine) => {
    const liveState = liveStateForItem(item)
    // The open conversation only sees its own turn end, so it reports Ready while the agent is still
    // listening for background work it started. The bridge's listening status is the fuller truth:
    // keep the row on it, which also keeps the Session from being marked finished too early.
    if (liveState && !(isListeningStatus(item.record.status) && (liveState === "ready" || liveState === "working"))) {
      return { state: liveState, label: presentationLabel(liveState, t) }
    }
    return sessionPresentation(item.record, t)
  }, [liveStateForItem, t])

  // A Session the rail sees finish stays marked until it is clicked (see native-session-unseen.ts).
  // The open one is in front of the user already, so any sign of them clears it instead.
  const [finishedKeys, setFinishedKeys] = useState<ReadonlySet<string>>(() => new Set())
  const railStatesRef = useRef<ReadonlyMap<string, SessionRailState>>(new Map())

  useEffect(() => {
    const current = new Map(records.map((item) => [recordKey(item), presentationForItem(item).state]))
    const previous = railStatesRef.current
    railStatesRef.current = current
    setFinishedKeys((finished) => nextFinishedKeys(finished, previous, current))
  }, [records, presentationForItem])

  const clearFinished = useCallback((key: string) => {
    setFinishedKeys((finished) => withoutFinishedKey(finished, key))
  }, [])

  // Opening a Session from anywhere else - a link, the search, a notification - also counts.
  useEffect(() => {
    if (selectedKey) clearFinished(selectedKey)
  }, [selectedKey, clearFinished])

  // The open Session's mark lasts until the first click, key, scroll or mouse movement on the page
  // after it finished - not until a click on its own row. One that finished while the window was in
  // the background therefore stays marked until the user is back.
  const selectedFinished = Boolean(selectedKey && finishedKeys.has(selectedKey))
  useEffect(() => {
    if (!selectedKey || !selectedFinished) return
    const events = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"] as const
    const acknowledge = () => {
      if (document.visibilityState === "visible") clearFinished(selectedKey)
    }
    for (const type of events) window.addEventListener(type, acknowledge, { capture: true, passive: true })
    return () => {
      for (const type of events) window.removeEventListener(type, acknowledge, { capture: true })
    }
  }, [selectedKey, selectedFinished, clearFinished])


  const unseenKeys = useMemo<ReadonlySet<string>>(() => deletingKeys?.size
    ? new Set([...finishedKeys].filter((key) => !deletingKeys.has(key)))
    : finishedKeys, [finishedKeys, deletingKeys])

  const projectionForItem = useCallback((item: RecordWithMachine) => projectFederatedSession({
    machineID: item.machineID,
    machineName: item.machine.name,
    agentID: item.record.agentId,
    agentLabel: item.record.agentLabel,
    session: item.record.session,
    projectName: item.project?.name,
    projectPath: item.project?.path || projectPathForSession(item.record)
  }, liveStateForItem(item), unseenKeys.has(recordKey(item))), [liveStateForItem, unseenKeys])

  // Compact skin: Sessions whose title matches a hide pattern (helper agents, reviewers, bots) leave
  // the list, its counters and Recent unless the user asks to see them.
  const hideActive = compactSkin && hideRules.enabled && hideRules.rules.length > 0
  const hiddenKeys = useMemo(() => hideActive
    ? new Set(records.filter((item) => titleMatchesHideRules(item.record.session.title || "", hideRules.rules)).map(recordKey))
    : new Set<string>(), [hideActive, hideRules.rules, records])
  // Archived Sessions have a list of their own. One that is working or waiting for an answer stays in
  // the main list too: putting it away must never hide a question the agent is blocked on.
  useArchiveSync(sources.filter((source) => source.state === "online").map((source) => source.machine.config))
  const archiveState = useArchiveState()
  const [archiveOpen, setArchiveOpen] = useState(false)
  const archivedKeys = useMemo(() => new Set(records.map((item) => ({ key: recordKey(item), machineID: item.machineID }))
    .filter(({ key, machineID }) => archiveState.get(machineID)?.has(key)).map(({ key }) => key)), [archiveState, records])
  const putAwayKeys = useMemo(() => new Set(records.filter((item) => {
    const key = recordKey(item)
    if (!archivedKeys.has(key)) return false
    const bucket = projectionForItem(item).bucket
    return bucket !== "active" && (bucket !== "attention" || unseenKeys.has(key))
  }).map(recordKey)), [archivedKeys, projectionForItem, records, unseenKeys])
  const showArchive = archiveOpen && archivedKeys.size > 0
  useEffect(() => {
    if (archiveOpen && loaded && archivedKeys.size === 0) setArchiveOpen(false)
  }, [archiveOpen, archivedKeys, loaded])
  const shownRecords = useMemo(() => records.filter((item) => {
    const key = recordKey(item)
    if (showArchive) return archivedKeys.has(key)
    return !putAwayKeys.has(key) && (showHidden || !hiddenKeys.has(key))
  }), [archivedKeys, hiddenKeys, putAwayKeys, records, showArchive, showHidden])
  const hiddenCount = hiddenKeys.size

  const secondaryLabel = t("sf.otherSessions")
  const groups = useMemo(() => projectGroups(shownRecords, secondaryLabel), [shownRecords, secondaryLabel])

  useEffect(() => {
    if (!selectedKey) return
    const selectedGroup = groups.find((group) =>
      group.sessions.some((item) => recordKey(item) === selectedKey)
    )
    if (!selectedGroup) return
    setCollapsedProjects((current) => {
      if (!current.has(selectedGroup.key)) return current
      const next = new Set(current)
      next.delete(selectedGroup.key)
      return next
    })
    setOpenedProjects((current) => {
      if (current.has(selectedGroup.key)) return current
      const next = new Set(current)
      next.add(selectedGroup.key)
      return next
    })
    setCollapsedMachines((current) => {
      if (!current.has(selectedGroup.machine.id)) return current
      const next = new Set(current)
      next.delete(selectedGroup.machine.id)
      return next
    })
    const selectedIndex = selectedGroup.sessions.findIndex((item) => recordKey(item) === selectedKey)
    if (selectedIndex >= COLLAPSED_PROJECT_SESSION_COUNT) {
      setExpandedProjects((current) => {
        if (current.has(selectedGroup.key)) return current
        const next = new Set(current)
        next.add(selectedGroup.key)
        return next
      })
    }
  }, [groups, selectedKey])

  useEffect(() => {
    if (!selectedKey || clickedRowKeyRef.current === selectedKey) return
    // Selected from elsewhere (a notification, a link): that row is not where the user is looking.
    clickedRowKeyRef.current = null
    const frame = window.requestAnimationFrame(() => {
      selectedRowRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [expandedProjects, selectedKey])

  const machineChoices = useMemo(() => sources.map(({ machine, snapshot }) => ({
    id: machine.id,
    label: snapshot?.machine.name || machine.name,
    count: shownRecords.filter((item) => item.machine.id === machine.id).length
  })), [shownRecords, sources])

  useEffect(() => {
    if (machineFilter && !machineChoices.some((choice) => choice.id === machineFilter)) setMachineFilter("")
  }, [machineChoices, machineFilter])

  const machineScopedRecords = useMemo(
    () => machineFilter ? shownRecords.filter((item) => item.machine.id === machineFilter) : shownRecords,
    [machineFilter, shownRecords]
  )

  // The harness filter is multi-select and keyed by backend, not by one agent id: two machines can
  // run the same backend under different ids, and choosing "OpenCode" must span both. The machine
  // snapshot supplies the catalog (including installed agents with no Sessions); records supply
  // the counts.
  const harnessChoices = useMemo(() => {
    const choices = new Map<string, { backend: string; label: string; count: number }>()
    for (const { machine, snapshot } of sources) {
      if (machineFilter && machine.id !== machineFilter) continue
      for (const agent of snapshot?.agents ?? []) {
        if (choices.has(agent.backend)) continue
        choices.set(agent.backend, { backend: agent.backend, label: agent.label || agent.backend, count: 0 })
      }
    }
    for (const item of machineScopedRecords) {
      const existing = choices.get(item.record.backend)
      if (existing) existing.count += 1
      else choices.set(item.record.backend, { backend: item.record.backend, label: item.record.agentLabel, count: 1 })
    }
    return [...choices.values()].sort((left, right) =>
      right.count - left.count || left.label.localeCompare(right.label))
  }, [machineFilter, machineScopedRecords, sources])

  const agentScopedRecords = useMemo(
    () => agentFilters.length
      ? machineScopedRecords.filter((item) => matchesAgentFilters(agentFilters, item.record.agentId, item.record.backend))
      : machineScopedRecords,
    [agentFilters, machineScopedRecords]
  )

  const projectChoices = useMemo(() => {
    const choices = new Map<string, { id: string; label: string; count: number; group: ProjectGroup }>()
    const byPinKey = new Map(groups.filter((group) => group.pinKey).map((group) => [group.pinKey, group]))
    for (const item of agentScopedRecords) {
      const directory = item.project?.path || projectPathForSession(item.record)
      const group = byPinKey.get(projectPinKey(item.machineID, directory))
      if (!group) continue
      const projection = projectionForItem(item)
      const existing = choices.get(projection.projectKey)
      if (existing) existing.count += 1
      else choices.set(projection.projectKey, {
        id: projection.projectKey,
        label: sources.length > 1 ? `${group.name} · ${item.machine.name}` : group.name,
        count: 1,
        group
      })
    }
    return [...choices.values()].sort((left, right) => compareProjectGroups(left.group, right.group, pinnedProjects))
  }, [agentScopedRecords, groups, pinnedProjects, projectionForItem, sources.length])

  useEffect(() => {
    if (projectFilter && !projectChoices.some((choice) => choice.id === projectFilter)) setProjectFilter("")
  }, [projectChoices, projectFilter])

  const projectScopedRecords = useMemo(
    () => projectFilter
      ? agentScopedRecords.filter((item) => projectionForItem(item).projectKey === projectFilter)
      : agentScopedRecords,
    [agentScopedRecords, projectFilter, projectionForItem]
  )

  const modelChoices = useMemo(() => {
    const choices = new Map<string, { id: string; label: string; count: number }>()
    for (const item of projectScopedRecords) {
      const projection = projectionForItem(item)
      if (!projection.modelKey) continue
      const existing = choices.get(projection.modelKey)
      if (existing) existing.count += 1
      else choices.set(projection.modelKey, {
        id: projection.modelKey,
        label: projection.modelLabel,
        count: 1
      })
    }
    return [...choices.values()].sort((left, right) => left.label.localeCompare(right.label))
  }, [projectScopedRecords, projectionForItem])

  useEffect(() => {
    if (modelFilter && !modelChoices.some((choice) => choice.id === modelFilter)) setModelFilter("")
  }, [modelChoices, modelFilter])

  const scopedRecords = useMemo(
    () => modelFilter
      ? projectScopedRecords.filter((item) => projectionForItem(item).modelKey === modelFilter)
      : projectScopedRecords,
    [modelFilter, projectScopedRecords, projectionForItem]
  )

  const bucketCounts = useMemo(() => {
    const counts: Record<FederatedSessionBucket, number> = {
      active: 0,
      attention: 0,
      failed: 0,
      completed: 0,
      recent: 0
    }
    for (const item of scopedRecords) counts[projectionForItem(item).bucket] += 1
    return counts
  }, [projectionForItem, scopedRecords])
  const activeCount = bucketCounts.active
  const attentionKeys = useMemo<ReadonlySet<string>>(() => new Set(
    scopedRecords
      .filter((item) => projectionForItem(item).bucket === "attention")
      .map(recordKey)
  ), [projectionForItem, scopedRecords])
  const attentionCount = attentionKeys.size
  // Hidden Sessions keep their unseen mark in `unseenKeys` for when they are shown again; only
  // the published count (window title / global counter) excludes them while they are hidden. An
  // unseen finish already in Attention is not published here too, or the title would count it twice.
  const visibleUnseenOnlyCount = useMemo(
    () => countVisibleFinishedKeys(
      unseenKeysOutsideAttention(unseenKeys, attentionKeys),
      new Set([...putAwayKeys, ...(showHidden ? [] : hiddenKeys)]),
      false
    ),
    [attentionKeys, hiddenKeys, putAwayKeys, showHidden, unseenKeys]
  )
  useEffect(() => {
    onUnseenReadyCountChange?.(visibleUnseenOnlyCount)
  }, [onUnseenReadyCountChange, visibleUnseenOnlyCount])
  const operationalFilter: FederatedOperationalBucket | "" =
    filter === "failed" || filter === "completed" || filter === "recent" ? filter : ""
  const showOperationalFilter = bucketCounts.failed + bucketCounts.completed + bucketCounts.recent > 0 || Boolean(operationalFilter)

  // One chip per scope the user turned on. The chips are the visible state of the filter panel:
  // a filtered list must never look like an empty one, and every scope is one click away from off.
  const activeFilterChips: Array<{ key: string; label: string; onClear: () => void }> = []
  if (machineFilter) {
    activeFilterChips.push({
      key: "machine",
      label: machineChoices.find((choice) => choice.id === machineFilter)?.label || machineFilter,
      onClear: () => setMachineFilter("")
    })
  }
  for (const filter of agentFilters) {
    const backend = isBackendFilter(filter) ? filter.slice(BACKEND_FILTER_PREFIX.length) : ""
    const label = backend
      ? onlineAgents.find((agent) => agent.backend === backend)?.label
        || records.find((item) => item.record.backend === backend)?.record.agentLabel
        || backend
      : filter
    activeFilterChips.push({
      key: `agent:${filter}`,
      label,
      onClear: () => setAgentFilters((current) => current.filter((item) => item !== filter))
    })
  }
  if (projectFilter) {
    activeFilterChips.push({
      key: "project",
      label: projectChoices.find((choice) => choice.id === projectFilter)?.label || projectFilter,
      onClear: () => setProjectFilter("")
    })
  }
  if (modelFilter) {
    activeFilterChips.push({
      key: "model",
      label: modelChoices.find((choice) => choice.id === modelFilter)?.label || modelFilter,
      onClear: () => setModelFilter("")
    })
  }
  if (operationalFilter) {
    activeFilterChips.push({
      key: "state",
      label: federatedOperationalStateLabel(operationalFilter, language),
      onClear: () => setFilter("all")
    })
  }
  if (showHidden) {
    activeFilterChips.push({
      key: "hidden",
      label: t("sf.hiddenChip", { count: hiddenCount }),
      onClear: () => setShowHidden(false)
    })
  }
  const activeFilterCount = activeFilterChips.length

  // Machine and agent filters are already guaranteed by each cursor's discovery scope. Only
  // content filters need to inspect later pages to know whether a matching Session exists.
  const hasSessionFilters = Boolean(query.trim() || projectFilter || modelFilter || filter !== "all")
  const matchesActiveFilters = (item: RecordWithMachine) => {
    if (deletedKeysRef.current?.has(recordKey(item))) return false
    const projection = projectionForItem(item)
    if (machineFilter && item.machine.id !== machineFilter) return false
    if (!matchesAgentFilters(agentFilters, item.record.agentId, item.record.backend)) return false
    if (projectFilter && projection.projectKey !== projectFilter) return false
    if (modelFilter && projection.modelKey !== modelFilter) return false
    if (filter !== "all" && projection.bucket !== filter) return false
    return matchesFederatedSessionQuery(projection, query)
  }
  const machineHasMatchingOlderPage = (machineID: string) => [...pageCache.current.values()].some((entry) =>
    entry.machine.id === machineID
    && firstMatchingOlderPage(entry.olderProbePages || [], matchesActiveFilters) >= 0
  )
  const machineHasScopedOlderCursor = (machineID: string) => [...pageCache.current.values()].some((entry) =>
    entry.machine.id === machineID
    && entry.nextCursor
    && (agentFilters.length === 0 || agentFilters.some((filter) => matchesAgentFilter(filter, entry.agent.id, entry.agent.backend)))
  )

  useEffect(() => {
    onAttentionCountChange?.(attentionCount)
    onAttentionKeysChange?.(attentionKeys)
  }, [attentionCount, attentionKeys, onAttentionCountChange, onAttentionKeysChange])

  useEffect(() => {
    onDiscoveredChange?.(loaded)
  }, [loaded, onDiscoveredChange])

  const filteredGroups = useMemo(() => groups.flatMap((group) => {
    const sessions = group.sessions.filter((item) => {
      const projection = projectionForItem(item)
      if (machineFilter && item.machine.id !== machineFilter) return false
      if (!matchesAgentFilters(agentFilters, item.record.agentId, item.record.backend)) return false
      if (projectFilter && projection.projectKey !== projectFilter) return false
      if (modelFilter && projection.modelKey !== modelFilter) return false
      if (filter !== "all" && projection.bucket !== filter) return false
      return matchesFederatedSessionQuery(projection, query)
    })
    return sessions.length ? [{ ...group, sessions }] : []
  }), [agentFilters, filter, groups, machineFilter, modelFilter, projectFilter, projectionForItem, query])

  const machineGroups = useMemo(() => sources
    .filter(({ machine }) => !machineFilter || machine.id === machineFilter)
    .flatMap(({ machine, snapshot, state, error }) => {
      const machineProjects = filteredGroups.filter((group) => group.machine.id === machine.id)
      const projects = machineProjects.sort((left, right) => compareProjectGroups(left, right, pinnedProjects))
      const filtering = Boolean(query.trim() || agentFilters.length || projectFilter || modelFilter || filter !== "all" || machineFilter)
      if (!projects.length && filtering && !machineHasMatchingOlderPage(machine.id)
        && !(!hasSessionFilters && machineHasScopedOlderCursor(machine.id))) return []
      // While searching or filtering the Recent group would only repeat the results below it.
      const recent = recentsEnabled && !filtering
        ? projects
          .filter((group) => !group.secondary)
          .flatMap((group) => group.sessions)
          .filter((item) => sessionActivityTime(item.record.session) > 0)
          .sort(sessionActivityCompare)
          .slice(0, RECENT_GROUP_SIZE)
        : []
      const recentGroup: ProjectGroup | null = recent.length
        ? { key: `${machine.id}\u0000recent`, machine, name: t("sf.recentGroup"), directory: "", sessions: recent, updatedAt: sessionActivityTime(recent[0].record.session), recent: true }
        : null
      return [{
        machine,
        label: snapshot?.machine.name || machine.name,
        state,
        error,
        projects,
        recentGroup,
        sessionCount: projects.reduce((count, group) => count + group.sessions.length, 0),
        workingCount: projects.reduce((count, group) =>
          count + group.sessions.filter((item) => projectionForItem(item).bucket === "active").length, 0),
        attentionCount: projects.reduce((count, group) =>
          count + group.sessions.filter((item) => projectionForItem(item).bucket === "attention").length, 0),
        unseenCount: projects.reduce((count, group) =>
          count + group.sessions.filter((item) => unseenKeys.has(recordKey(item))).length, 0),
        updatedAt: projects.reduce((latest, group) => Math.max(latest, group.updatedAt), 0),
        pendingAgents: (snapshot?.agents ?? []).flatMap((agent) => {
          const load = agentLoad[pageScopeKey(machine.id, agent.id)]
          return load ? [{ label: agent.label || agent.id, load }] : []
        })
      }]
    }), [agentFilters, agentLoad, filter, filteredGroups, machineFilter, modelFilter, pinnedProjects, projectFilter, projectionForItem, query, recentsEnabled, sources, t, unseenKeys, probingOlderMachines])

  useEffect(() => {
    if (!hasSessionFilters) {
      setProbingOlderMachines(new Set())
      return
    }
    let cancelled = false
    const entries = [...pageCache.current.entries()].filter(([, entry]) =>
      entry.nextCursor
      && (!machineFilter || entry.machine.id === machineFilter)
      && (agentFilters.length === 0 || agentFilters.some((filter) => matchesAgentFilter(filter, entry.agent.id, entry.agent.backend)))
    )
    setProbingOlderMachines(new Set(entries.map(([, entry]) => entry.machine.id)))
    void Promise.all(entries.map(async ([scope, entry]) => {
      let pages = entry.olderProbePages || []
      let cursor = entry.olderProbeCursor ?? (pages.length ? pages[pages.length - 1].nextCursor : entry.nextCursor)
      if (firstMatchingOlderPage(pages, matchesActiveFilters) >= 0) return
      while (cursor && !cancelled) {
        try {
          const page = await discoverAgentNativeSessionPageSkippingEmpty(entry.machine.config, entry.agent, cursor)
          if (page.nextCursor === cursor) throw new Error("Session listing returned the same pagination cursor twice.")
          const records = page.records.map((record) => ({
            machine: entry.machine,
            machineID: entry.machineID,
            record,
            project: catalogProject(record, entry.projects, entry.machineID)
          }))
          pages = [...pages, { records, nextCursor: page.nextCursor }]
          cursor = page.nextCursor
          if (records.some(matchesActiveFilters)) break
        } catch {
          break
        }
      }
      if (cancelled) return
      const current = pageCache.current.get(scope)
      if (current && current.nextCursor === entry.nextCursor) {
        current.olderProbePages = pages
        current.olderProbeCursor = cursor
      }
    })).finally(() => {
      if (!cancelled) setProbingOlderMachines(new Set())
    })
    return () => { cancelled = true }
  }, [agentFilters, filter, hasSessionFilters, machineFilter, modelFilter, projectFilter, projectionForItem, query, records])

  const olderPageTargets = [...pageCache.current.entries()].filter(([, entry]) =>
    (hasSessionFilters
      ? firstMatchingOlderPage(entry.olderProbePages || [], matchesActiveFilters) >= 0
      : Boolean(entry.nextCursor))
    && (!machineFilter || entry.machine.id === machineFilter)
    && (agentFilters.length === 0 || agentFilters.some((filter) => matchesAgentFilter(filter, entry.agent.id, entry.agent.backend)))
  )

  async function loadOlderSessions(machineID: string) {
    const targets = olderPageTargets.filter(([, entry]) => entry.machine.id === machineID)
    if (olderRequests.current.has(machineID) || targets.length === 0) return
    olderRequests.current.add(machineID)
    setLoadingOlderMachines(new Set(olderRequests.current))
    setOlderSessionErrors((current) => ({ ...current, [machineID]: undefined }))
    const outcomes = await Promise.all(targets.map(async ([scope, entry]) => {
      if (hasSessionFilters) {
        const pages = entry.olderProbePages || []
        const matchIndex = firstMatchingOlderPage(pages, matchesActiveFilters)
        if (matchIndex < 0) return { ok: false as const, scope, cursor: entry.nextCursor!, error: "No matching older Sessions were found." }
        const revealedPages = pages.slice(0, matchIndex + 1)
        return {
          ok: true as const,
          scope,
          cursor: entry.nextCursor!,
          page: { nextCursor: revealedPages[revealedPages.length - 1].nextCursor },
          records: revealedPages.flatMap((page) => page.records)
        }
      }
      const cursor = entry.nextCursor!
      try {
        const page = await discoverAgentNativeSessionPageSkippingEmpty(entry.machine.config, entry.agent, cursor)
        if (page.nextCursor === cursor) throw new Error("Session listing returned the same pagination cursor twice.")
        const records = page.records.map((record) => ({
          machine: entry.machine,
          machineID: entry.machineID,
          record,
          project: catalogProject(record, entry.projects, entry.machineID)
        }))
        return { ok: true as const, scope, cursor, page, records }
      } catch (error) {
        return { ok: false as const, scope, cursor, error: error instanceof Error ? error.message : String(error) }
      }
    }))

    let firstError: string | null = null
    for (const outcome of outcomes) {
      const current = pageCache.current.get(outcome.scope)
      if (!current || current.nextCursor !== outcome.cursor) continue
      if (!outcome.ok) {
        firstError ??= outcome.error
        continue
      }
      const appended = appendCursorPage(current, outcome.records, outcome.page.nextCursor, recordKey)
      pageCache.current.set(outcome.scope, {
        ...current,
        ...appended,
        records: uniqueSessionRecords(appended.records)
          .filter((item) => !deletedKeysRef.current?.has(recordKey(item))),
        olderProbePages: undefined,
        olderProbeCursor: undefined
      })
    }
    const freshRecords = uniqueSessionRecords([...pageCache.current.values()].flatMap((entry) => entry.records))
    const activeScopes = new Set(sources.flatMap(({ machine, snapshot }) =>
      snapshot ? snapshot.agents.map((agent) => pageScopeKey(machine.id, agent.id)) : []
    ))
    setRecords((current) => reconcileStableSessionRecords(current, freshRecords, {
      deletedKeys: deletedKeysRef.current,
      keepMissing: (item) => activeScopes.has(pageScopeKey(item.machine.id, item.record.agentId)),
      newPosition: "back"
    }))
    setOlderSessionErrors((current) => ({ ...current, [machineID]: firstError || undefined }))
    olderRequests.current.delete(machineID)
    setLoadingOlderMachines(new Set(olderRequests.current))
  }

  const autoOlderRounds = useRef(new Map<string, number>())
  useEffect(() => { autoOlderRounds.current.clear() }, [endpointSignature])
  const autoLoadingOlder = (machineID: string) =>
    !hasSessionFilters && (autoOlderRounds.current.get(machineID) ?? 0) < AUTO_OLDER_PAGE_ROUNDS
  useEffect(() => {
    if (!loaded || loading || hasSessionFilters) return
    for (const machineID of new Set(olderPageTargets.map(([, entry]) => entry.machine.id))) {
      if (olderRequests.current.has(machineID) || olderSessionErrors[machineID] || !autoLoadingOlder(machineID)) continue
      autoOlderRounds.current.set(machineID, (autoOlderRounds.current.get(machineID) ?? 0) + 1)
      void loadOlderSessions(machineID)
    }
  })

  const createMachines = useMemo<CreateMachine[]>(() => sources.flatMap(({ machine, snapshot, state, error }) =>
    snapshot && state === "online" && !error
      ? [{ machine, snapshot, label: snapshot.machine.name || machine.name }]
      : []
  ), [sources])
  // While the rail is still connecting, its only content is the harness connection card. The tabs
  // and filters are hidden then; a lone blue New Session button above them looked stranded. Hide
  // the whole toolbar too until the first read settles and a harness is actually able to create a
  // Session — keeping it for the ready-but-empty library, where it is the only action.
  const railConnecting = !loaded || machineGroups.some(({ state, pendingAgents }) =>
    state === "loading" || pendingAgents.some(({ load }) => load.state !== "failed"))
  const showNewSession = records.length > 0 || (loaded && !railConnecting && createMachines.length > 0)
  const selectedCreateMachine = createMachines.find(({ machine }) => machine.id === createMachineID) || createMachines[0]
  const createProjects = useMemo<CreateProject[]>(() => {
    if (!selectedCreateMachine) return []
    const machineID = selectedCreateMachine.machine.id
    const catalog = projectsByMachine[machineID] || []
    const projects = projectsByRecentUse(catalog, records.filter((item) => item.machine.id === machineID), machineID, createAgentID)
    projects.sort((left, right) =>
      Number(pinnedProjects.has(projectPinKey(right.machineId, right.path)))
      - Number(pinnedProjects.has(projectPinKey(left.machineId, left.path))))
    return projects.map((project) => ({
      key: `${machineID}:${project.id}`,
      machine: selectedCreateMachine.machine,
      snapshot: selectedCreateMachine.snapshot,
      project
    }))
  }, [createAgentID, pinnedProjects, projectsByMachine, records, selectedCreateMachine])
  // Compact skin: until the Project is picked by hand, the default follows the chosen agent.
  const createProjectTouched = useRef(false)
  useEffect(() => {
    if (!createOpen) createProjectTouched.current = false
  }, [createOpen])
  useEffect(() => {
    if (!createOpen || !compactSkin || createProjectTouched.current) return
    setCreateProjectKey(createProjects[0]?.key || "")
    // Only an agent change should move the default; list refreshes keep the current choice.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [createAgentID, createOpen, compactSkin])
  const selectedCreateProject = createProjects.find((choice) => choice.key === createProjectKey) || createProjects[0]
  const createAgents = selectedCreateMachine ? nativeCreateAgents(selectedCreateMachine.snapshot) : []
  const selectableCreateAgents = createAgents.filter(canCreateNativeSession)
  const selectedCreateAgent = selectableCreateAgents.find((agent) => agent.id === createAgentID) || selectableCreateAgents[0]

  useEffect(() => {
    if (!createOpen) return
    if (!createMachines.some(({ machine }) => machine.id === createMachineID)) {
      setCreateMachineID(createMachines[0]?.machine.id || "")
    }
  }, [createMachineID, createMachines, createOpen])

  useEffect(() => {
    if (!createOpen) return
    if (!createProjects.some((choice) => choice.key === createProjectKey)) setCreateProjectKey(createProjects[0]?.key || "")
  }, [createOpen, createProjectKey, createProjects])

  useEffect(() => {
    if (!createOpen) return
    const available = selectedCreateMachine ? nativeCreateAgents(selectedCreateMachine.snapshot).filter(canCreateNativeSession) : []
    if (!available.some((agent) => agent.id === createAgentID)) setCreateAgentID(available[0]?.id || "")
  }, [createAgentID, createOpen, selectedCreateMachine])

  function open(item: RecordWithMachine) {
    onOpen(nativeSessionSurfaceTarget(item.machineID, item.machine.config, item.record, liveStateForItem(item)))
  }

  function toggleProject(groupKey: string) {
    setExpandedProjects((current) => {
      const next = new Set(current)
      if (next.has(groupKey)) next.delete(groupKey)
      else next.add(groupKey)
      return next
    })
  }

  function toggleProjectCollapsed(groupKey: string, collapsed: boolean) {
    setOpenedProjects((current) => {
      const next = new Set(current)
      if (collapsed) next.add(groupKey)
      else next.delete(groupKey)
      return next
    })
    setCollapsedProjects((current) => {
      const next = new Set(current)
      if (collapsed) next.delete(groupKey)
      else next.add(groupKey)
      return next
    })
  }

  function toggleProjectPin(pinKey: string) {
    setPinnedProjects((current) => {
      const next = new Set(current)
      if (next.has(pinKey)) next.delete(pinKey)
      else next.add(pinKey)
      return next
    })
  }

  function toggleMachineCollapsed(machineID: string) {
    setCollapsedMachines((current) => {
      const next = new Set(current)
      if (next.has(machineID)) next.delete(machineID)
      else next.add(machineID)
      return next
    })
  }

  function openCreatePanel() {
    if (!loaded || createMachines.length === 0) return
    const selectedRecord = records.find((item) => recordKey(item) === selectedKey)
    const preferredMachineID = createMachines.some(({ machine }) => machine.id === machineFilter)
      ? machineFilter
      : selectedRecord && createMachines.some(({ machine }) => machine.id === selectedRecord.machine.id)
        ? selectedRecord.machine.id
        : createMachines[0]?.machine.id || ""
    setCreateMachineID(preferredMachineID)
    setCreateProjectKey("")
    setCreateAgentID("")
    setCreateError(null)
    setFilterOpen(false)
    setCreateOpen(true)
  }

  function toggleAgentFilter(value: string) {
    setAgentFilters((current) => current.includes(value)
      ? current.filter((item) => item !== value)
      : [...current, value])
  }

  function clearListFilters() {
    setMachineFilter("")
    setAgentFilters([])
    setProjectFilter("")
    setModelFilter("")
    setShowHidden(false)
    setFilter("all")
  }

  // Rail shortcuts. The handler is registered once and reads the latest state through a ref, so a
  // key press never sees the values from the render that mounted it.
  const shortcutState = useRef({
    compactSkin: false,
    query: "",
    openCreate: () => {},
    focusSearch: () => {},
    selectFilter: (_filter: SessionFilter) => {},
    clearSearch: () => {}
  })
  shortcutState.current = {
    compactSkin,
    query,
    openCreate: openCreatePanel,
    focusSearch: () => {
      if (compactSkin) setSearchOpen(true)
      window.requestAnimationFrame(() => {
        const input = document.querySelector<HTMLInputElement>(".hr-native-session-search input")
        input?.focus()
        input?.select()
      })
    },
    selectFilter: (next) => {
      setFilter(next)
      setFilterOpen(false)
    },
    clearSearch: () => setQuery("")
  }
  useEffect(() => {
    const isTextEntry = (target: EventTarget | null) => {
      const element = target as HTMLElement | null
      return Boolean(element && (
        element.tagName === "INPUT"
        || element.tagName === "TEXTAREA"
        || element.tagName === "SELECT"
        || element.isContentEditable
      ))
    }
    const onKeyDown = (event: KeyboardEvent) => {
      // The rail can be hidden (mobile detail open, desktop focus mode). Its shortcuts must not
      // fire into a panel nobody can see. A visible dialog (New Session, filters, machine manager,
      // settings, model picker) owns the keyboard while it is open.
      if (!document.querySelector(".hr-native-home")?.getClientRects().length) return
      const dialog = document.querySelector('[role="dialog"]')
      if (dialog?.getClientRects().length) return
      const state = shortcutState.current
      const meta = event.metaKey || event.ctrlKey
      if (meta && !event.altKey && event.key.toLowerCase() === "n") {
        event.preventDefault()
        state.openCreate()
        return
      }
      if (meta && !event.altKey && event.key.toLowerCase() === "f") {
        event.preventDefault()
        state.focusSearch()
        return
      }
      if (event.key === "Escape" && isTextEntry(event.target) && state.query) {
        state.clearSearch()
        return
      }
      if (event.key === "ArrowDown" && event.target instanceof HTMLInputElement && event.target.type === "search") {
        const first = document.querySelector<HTMLButtonElement>(".hr-native-home-scroll .hr-native-session-row:not(:disabled)")
        if (first) {
          event.preventDefault()
          first.focus()
          first.scrollIntoView({ block: "nearest" })
        }
        return
      }
      if (isTextEntry(event.target) || event.altKey) return
      if (event.key === "/") {
        event.preventDefault()
        state.focusSearch()
        return
      }
      if (!meta && (event.key === "1" || event.key === "2" || event.key === "3")) {
        event.preventDefault()
        state.selectFilter(event.key === "1" ? "all" : event.key === "2" ? "active" : "attention")
        return
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        const rows = [...document.querySelectorAll<HTMLButtonElement>(".hr-native-home-scroll .hr-native-session-row:not(:disabled)")]
        const active = document.activeElement as HTMLButtonElement | null
        const index = active ? rows.indexOf(active) : -1
        if (index < 0) return
        event.preventDefault()
        const next = Math.max(0, Math.min(rows.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)))
        rows[next]?.focus()
        rows[next]?.scrollIntoView({ block: "nearest" })
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [])

  async function createSession() {
    if (creating || !selectedCreateMachine || !selectedCreateProject || !selectedCreateAgent) return
    setCreating(true)
    setCreateError(null)
    try {
      const { target, record } = await createNativeSessionTarget({
        machineID: selectedCreateMachine.snapshot.machine.id,
        baseConfig: selectedCreateMachine.machine.config,
        agent: selectedCreateAgent,
        directory: selectedCreateProject.project.path,
        title: createTitle
      })
      const createdRecord = {
        machine: selectedCreateMachine.machine,
        machineID: selectedCreateMachine.snapshot.machine.id,
        record,
        project: selectedCreateProject.project
      }
      const scope = pageScopeKey(selectedCreateMachine.machine.id, selectedCreateAgent.id)
      const cached = pageCache.current.get(scope)
      if (cached) {
        pageCache.current.set(scope, {
          ...cached,
          records: uniqueSessionRecords([...cached.records, createdRecord])
        })
      }
      setRecords((current) => reconcileStableSessionRecords(
        current,
        [
          ...current.filter((item) => !(item.machine.id === selectedCreateMachine.machine.id && item.record.key === record.key)),
          createdRecord
        ],
        { keepMissing: () => true }
      ))
      setCreateTitle("")
      setCreateOpen(false)
      onOpen(target)
      setRevision((value) => value + 1)
    } catch (error) {
      setCreateError(error instanceof Error ? error.message : String(error))
    } finally {
      setCreating(false)
    }
  }

  const searchActive = Boolean(query.trim())
  // Flat search: every matching Session, most recent first, with its Project under the title. The
  // grouped library is the right shape for browsing; search results are a list, not a hierarchy.
  const searchResults = useMemo(() => {
    if (!searchActive) return []
    return filteredGroups
      .flatMap((group) => group.sessions.map((item) => ({ item, group })))
      .sort((left, right) => sessionActivityTime(right.item.record.session) - sessionActivityTime(left.item.record.session))
  }, [filteredGroups, searchActive])

  const [archiveFailedKey, setArchiveFailedKey] = useState<string | null>(null)

  async function toggleRowArchived(item: RecordWithMachine, archived: boolean) {
    const key = recordKey(item)
    setArchiveFailedKey(null)
    if (!archived) onArchived?.(key)
    try {
      await setSessionArchived(item.machine.config, item.machineID, item.record.agentId, item.record.session.id, !archived)
    } catch {
      setArchiveFailedKey(key)
    }
  }

  // One row renderer for the grouped library and for the flat search results: the same status,
  // unseen mark, delete transition and aria wording in both, and no second copy to drift.
  function renderSessionRow(item: RecordWithMachine, group?: ProjectGroup, showContext = false) {
    const status = presentationForItem(item)
    const projection = projectionForItem(item)
    const reason = reasonForItem(item)
    const reasonLabel = reason ? t(`sf.sessionReason.${reason}`) : ""
    const directory = item.record.session.directory
    const directoryName = directory?.split(/[\\/]+/).filter(Boolean).pop()
    const projectContext = item.project?.name || fallbackProjectName(item.record)
    const operationalLabel = projection.bucket === "failed" || projection.bucket === "completed"
      ? federatedOperationalStateLabel(projection.bucket, language)
      : status.label
    const title = nativeSessionDisplayTitle(
      item.record.session.title,
      t("sf.untitledSession", { agent: item.record.agentLabel })
    )
    const normalizedTitle = title
    const accessibleTitle = normalizedTitle.length > 140 ? `${normalizedTitle.slice(0, 137)}…` : normalizedTitle
    const tooltipTitle = normalizedTitle.length > 240 ? `${normalizedTitle.slice(0, 237)}…` : normalizedTitle
    const timestamp = sessionActivityTime(item.record.session)
    const summary = item.record.session.summary
    const hasChanges = Boolean(summary && (summary.files || summary.additions || summary.deletions))
    const nativeAgent = item.record.session.agent?.trim()
    const restrictionCount = item.record.session.permission?.filter((rule) => rule.action === "deny").length || 0
    const icon = harnessIconUrl(item.record.backend)
    const targetKey = recordKey(item)
    const selected = targetKey === selectedKey
    const unseen = unseenKeys.has(targetKey)
    // Mahurley "Just finished" is the project's own unseen mark: set only when the rail
    // sees a turn end, cleared by opening the Session. No timestamp is involved, because a
    // harness can rewrite a transcript (titles, relocations) without a new turn.
    const rowState = compactSkin && status.state === "ready" && projection.bucket !== "failed" && unseen
      ? "fresh"
      : status.state
    const rowLabel = rowState === "fresh" ? t("sf.statusFresh") : operationalLabel
    const deleting = Boolean(deletingKeys?.has(targetKey))
    const context = showContext || Boolean(group?.secondary || group?.recent)
    const machineArchive = archiveState.get(item.machineID)
    const archived = Boolean(machineArchive?.has(targetKey))
    const archiveFailed = archiveFailedKey === targetKey
    const archiveLabel = t(archiveFailed ? "sf.archiveFailed" : archived ? "sf.restoreSession" : "sf.archiveSession")
    return (
      <div className={`hr-native-session-item${machineArchive ? " archivable" : ""}`} key={targetKey}>
      <button
        type="button"
        ref={selected && !group?.recent ? selectedRowRef : undefined}
        className={`hr-native-session-row ${rowState}${selected ? " selected" : ""}${unseen ? " unseen" : ""}${deleting ? " deleting" : ""}`}
        onClick={() => {
          if (deleting) return
          clearFinished(targetKey)
          open(item)
        }}
        onClickCapture={() => { clickedRowKeyRef.current = targetKey }}
        disabled={deleting}
        aria-busy={deleting || undefined}
        aria-current={selected ? "page" : undefined}
        aria-label={t("sf.openSessionAria", {
          title: accessibleTitle,
          agent: `${item.record.agentLabel}${nativeAgent ? ` · ${nativeAgent}` : ""}${restrictionCount ? ` · ${t("sf.restrictionsLabel", { count: restrictionCount })}` : ""}${reasonLabel ? ` · ${reasonLabel}` : ""}`,
          status: deleting ? t("sf.deleting") : unseen ? `${operationalLabel} · ${t("sf.unseenResult")}` : operationalLabel,
          project: context ? projectContext : group?.name || projectContext,
          machine: group?.machine.name || item.machine.name
        })}
        title={tooltipTitle}
      >
        <span className="hr-native-session-harness" aria-hidden="true">
          {icon ? <img src={icon} alt="" /> : <b>{item.record.agentLabel.slice(0, 2).toUpperCase()}</b>}
          <i data-state={rowState} />
        </span>
        <span className="hr-native-session-copy">
          <strong>{title}</strong>
          <small>
            {compactSkin
              ? <span><span className="hr-native-session-agent-label">{item.record.agentLabel}</span>{nativeAgent ? <span className="hr-native-session-extra">{nativeAgent}</span> : null}{item.record.session.external === true ? <span className="hr-native-session-extra">{t("sf.external")}</span> : null}</span>
              : <span>{item.record.agentLabel}{nativeAgent ? ` · ${nativeAgent}` : ""}{item.record.session.external === true ? ` · ${t("sf.external")}` : ""}</span>}
            {restrictionCount ? <span className="hr-native-session-policy">{t("sf.restrictedCount", { count: restrictionCount })}</span> : null}
            {context ? (
              <span className="hr-native-session-context" title={directory || undefined}>
                {reasonLabel && directoryName ? `${reasonLabel} · ${directoryName}` : reasonLabel || projectContext}
              </span>
            ) : null}
            {hasChanges ? (
              <span className="hr-native-session-changes">
                <b>+{summary?.additions || 0}</b>
                <i>−{summary?.deletions || 0}</i>
                <em>{summary?.files || 0} file{summary?.files === 1 ? "" : "s"}</em>
              </span>
            ) : null}
          </small>
        </span>
        <span className="hr-native-session-meta">
          <span className="hr-native-session-status" data-state={deleting ? "deleting" : rowState} aria-live={selected || deleting ? "polite" : undefined}>
            {deleting ? <><LoadingIcon size={12} /> {t("sf.deleting")}</> : <>{unseen && rowState !== "fresh" ? "✓ " : ""}{rowLabel}</>}
          </span>
          {deleting ? null : (
            timestamp > 0
              ? <time dateTime={new Date(timestamp).toISOString()} title={new Date(timestamp).toLocaleString()}>{relativeTime(timestamp)}</time>
              : <span className="hr-native-session-unknown-time" title={t("sf.unknownActivity")} aria-label={t("sf.unknownActivity")}>–</span>
          )}
        </span>
      </button>
      {machineArchive ? (
        <button
          type="button"
          className={`hr-native-row-archive${archiveFailed ? " failed" : ""}`}
          onClick={() => void toggleRowArchived(item, archived)}
          disabled={deleting}
          aria-label={`${archiveLabel}: ${accessibleTitle}`}
          title={archiveLabel}
        >
          {archiveFailed ? <AlertIcon size={15} /> : <ArchiveIcon size={15} restore={archived} />}
        </button>
      ) : null}
      </div>
    )
  }

  return (
    <section className="hr-native-home" aria-label="Sessions" aria-busy={!loaded || undefined}>
      {topbarSlot ? createPortal(
        <>
          {records.length > 0 ? (
            <button
              type="button"
              className={`tdw-icon-button hr-topbar-search hr-topbar-home-action${searchOpen || query ? " active" : ""}`}
              onClick={() => setSearchOpen((open) => !open)}
              aria-label={t("sf.searchSessionsLabel")}
              aria-expanded={searchOpen}
              title={t("sf.searchSessionsLabel")}
            >
              <SearchIcon size={16} />
            </button>
          ) : null}
          <button
            type="button"
            className="tdw-icon-button hr-topbar-new-session hr-topbar-home-action"
            onClick={openCreatePanel}
            aria-label={t("sf.newSession")}
            title={t("sf.newSession")}
            disabled={!loaded || createMachines.length === 0}
          >
            <PlusIcon size={18} />
          </button>
        </>,
        topbarSlot
      ) : null}
      {searchOpen ? <button type="button" className="hr-native-search-backdrop" aria-label={t("action.close")} onClick={() => setSearchOpen(false)} /> : null}
      <div className="hr-native-home-controls">
        {showNewSession ? (
        <div className={`hr-native-home-tools${searchOpen ? " search-open" : ""}`}>
          {records.length > 0 ? (
            <div className="hr-native-session-filters" role="group" aria-label={t("sf.filterSessions")}>
              <button type="button" className={filter === "all" ? "active" : ""} onClick={() => { setFilter("all"); setFilterOpen(false) }} aria-pressed={filter === "all"} aria-keyshortcuts="1">
                <i className="hr-filter-icon all" aria-hidden="true" /><span>{t("sf.filterAll")}</span> <b>{scopedRecords.length}</b>
              </button>
              <button type="button" className={filter === "active" ? "active" : ""} onClick={() => { setFilter("active"); setFilterOpen(false) }} aria-pressed={filter === "active"} aria-keyshortcuts="2">
                <i className="hr-filter-icon live" aria-hidden="true" /><span>{t("sf.filterLive")}</span> <b>{activeCount}</b>
              </button>
              <button type="button" className={`${filter === "attention" ? "active" : ""}${attentionCount ? " has-attention" : ""}`} onClick={() => { setFilter("attention"); setFilterOpen(false) }} aria-pressed={filter === "attention"} aria-keyshortcuts="3">
                <i className={`hr-filter-icon attention${attentionCount ? " alert" : ""}`} aria-hidden="true" /><span>{t("sf.filterAttention")}</span> <b>{attentionCount}</b>
              </button>
              {onlineAgents.length ? (
                <span className={`hr-filter-agents${agentFilters.length ? " filtering" : ""}${agentsExpanded ? " expanded" : ""}`} role="group" aria-label={t("sf.filterByAgent")}>
                  {visibleFilterAgents.map((agent, index) => {
                    const selected = agentFilters.includes(backendFilterValue(agent.backend))
                    return (
                      <button
                        type="button"
                        key={agent.backend}
                        className={selected ? "selected" : undefined}
                        style={{ animationDelay: `${index * 0.35}s` }}
                        onClick={() => toggleAgentFilter(backendFilterValue(agent.backend))}
                        aria-pressed={selected}
                        aria-label={agent.label}
                        title={agent.label}
                      >
                        {harnessIconUrl(agent.backend)
                          ? <img src={harnessIconUrl(agent.backend)} alt="" />
                          : <b>{agent.label.slice(0, 2).toUpperCase()}</b>}
                      </button>
                    )
                  })}
                  {hiddenFilterAgentCount || agentsExpanded ? (
                    <button
                      type="button"
                      className="hr-filter-agents-more"
                      onClick={() => setAgentsExpanded((open) => !open)}
                      aria-expanded={agentsExpanded}
                      aria-label={agentsExpanded ? t("sf.showFewerAgents") : t("sf.showAllAgents", { count: onlineAgents.length })}
                    >
                      {agentsExpanded ? "−" : `+${hiddenFilterAgentCount}`}
                    </button>
                  ) : null}
                </span>
              ) : null}
            </div>
          ) : null}

          <div className="hr-native-home-toolrow">
            {records.length > 0 ? (
              <label className="hr-native-session-search">
                <SearchIcon size={14} />
                <input
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder={t("sf.searchSessions")}
                  aria-label={t("sf.searchSessionsLabel")}
                  aria-keyshortcuts="Control+F Meta+F /"
                  title={`${t("sf.searchSessionsLabel")} (Ctrl/⌘+F)`}
                />
              </label>
            ) : null}
            {records.length > 0 ? (
              <button
                type="button"
                ref={filterButtonRef}
                className={`hr-native-filter-button${filterOpen ? " open" : ""}${activeFilterCount ? " has-filters" : ""}`}
                onClick={() => {
                  setCreateOpen(false)
                  setFilterOpen((open) => !open)
                }}
                aria-expanded={filterOpen}
                aria-label={activeFilterCount ? `${t("sf.filters")} (${activeFilterCount})` : t("sf.filters")}
                title={t("sf.filters")}
              >
                <SlidersIcon size={15} />
                {activeFilterCount ? <b>{activeFilterCount}</b> : null}
              </button>
            ) : null}
            <button
              type="button"
              ref={createButtonRef}
              className="hr-native-new-session-icon"
              onClick={openCreatePanel}
              aria-label={t("sf.newSession")}
              aria-keyshortcuts="Control+N Meta+N"
              title={`${t("sf.newSession")} (Ctrl/⌘+N)`}
              disabled={!loaded || createMachines.length === 0}
            >
              <PlusIcon size={17} />
            </button>
          </div>

          {activeFilterChips.length ? (
            <div className="hr-native-filter-chips" role="group" aria-label={t("sf.activeFilters")}>
              {activeFilterChips.map((chip) => (
                <button
                  type="button"
                  key={chip.key}
                  className="hr-native-filter-chip"
                  onClick={chip.onClear}
                  aria-label={t("sf.removeFilter", { name: chip.label })}
                  title={t("sf.removeFilter", { name: chip.label })}
                >
                  <span>{chip.label}</span>
                  <CloseIcon size={11} />
                </button>
              ))}
              <button type="button" className="hr-native-filter-chips-clear" onClick={clearListFilters}>
                {t("sf.clearSessionFilters")}
              </button>
            </div>
          ) : null}

          {filterOpen && records.length > 0 ? (
            <div className="hr-native-filter-panel" role="dialog" aria-label={t("sf.filters")} ref={filterPanelRef}>
              <div className="hr-native-filter-panel-head">
                <strong>{t("sf.filters")}</strong>
                {activeFilterCount ? (
                  <button type="button" onClick={clearListFilters}>{t("sf.clearSessionFilters")}</button>
                ) : null}
              </div>

              {sources.length > 1 ? (
                <div className="hr-native-filter-section">
                  <span className="hr-native-filter-label">{t("sf.machines")}</span>
                  <div className="hr-native-filter-options" role="group" aria-label={t("sf.filterByMachine")}>
                    <button type="button" className={!machineFilter ? "selected" : undefined} onClick={() => setMachineFilter("")} aria-pressed={!machineFilter}>
                      <ServerIcon size={13} />
                      <span>{t("sf.allMachinesCount", { count: shownRecords.length })}</span>
                    </button>
                    {machineChoices.map((choice) => {
                      const state = sources.find(({ machine }) => machine.id === choice.id)?.state
                      return (
                        <button
                          type="button"
                          key={choice.id}
                          className={machineFilter === choice.id ? "selected" : undefined}
                          onClick={() => setMachineFilter(machineFilter === choice.id ? "" : choice.id)}
                          aria-pressed={machineFilter === choice.id}
                        >
                          <i className="hr-native-filter-dot" data-state={state} aria-hidden="true" />
                          <span>{choice.label}</span>
                          <b>{choice.count}</b>
                        </button>
                      )
                    })}
                  </div>
                </div>
              ) : null}

              <div className="hr-native-filter-section">
                <span className="hr-native-filter-label">{t("sf.codingAgent")}</span>
                <div className="hr-native-filter-options" role="group" aria-label={t("sf.filterByAgent")}>
                  <button type="button" className={!agentFilters.length ? "selected" : undefined} onClick={() => setAgentFilters([])} aria-pressed={!agentFilters.length}>
                    <AgentIcon size={13} />
                    <span>{t("sf.allHarnesses")}</span>
                  </button>
                  {harnessChoices.map((choice) => (
                    <button
                      type="button"
                      key={choice.backend}
                      className={agentFilters.includes(backendFilterValue(choice.backend)) ? "selected" : undefined}
                      onClick={() => toggleAgentFilter(backendFilterValue(choice.backend))}
                      aria-pressed={agentFilters.includes(backendFilterValue(choice.backend))}
                    >
                      {harnessIconUrl(choice.backend)
                        ? <img src={harnessIconUrl(choice.backend)} alt="" />
                        : <AgentIcon size={13} />}
                      <span>{choice.label}</span>
                      <b>{choice.count}</b>
                    </button>
                  ))}
                </div>
              </div>

              {projectChoices.length > 1 || projectFilter ? (
                <label className="hr-native-filter-select">
                  <span className="hr-native-filter-label">{t("sf.project")}</span>
                  <select value={projectFilter} onChange={(event) => setProjectFilter(event.target.value)} aria-label={t("sf.project")}>
                    <option value="">{t("sf.allProjects")}</option>
                    {projectChoices.map((choice) => <option value={choice.id} key={choice.id}>{choice.label} · {choice.count}</option>)}
                  </select>
                </label>
              ) : null}

              {modelChoices.length > 1 || modelFilter ? (
                <label className="hr-native-filter-select">
                  <span className="hr-native-filter-label">{t("detail.modelTitle")}</span>
                  <select value={modelFilter} onChange={(event) => setModelFilter(event.target.value)} aria-label={t("detail.modelTitle")}>
                    <option value="">{t("sf.allModels")}</option>
                    {modelChoices.map((choice) => <option value={choice.id} key={choice.id}>{choice.label} · {choice.count}</option>)}
                  </select>
                </label>
              ) : null}

              {showOperationalFilter ? (
                <div className="hr-native-filter-section">
                  <span className="hr-native-filter-label">{federatedMoreStatesLabel(language)}</span>
                  <div className="hr-native-filter-options" role="group" aria-label={federatedMoreStatesLabel(language)}>
                    {(["failed", "completed", "recent"] as const).map((bucket) => (
                      <button
                        type="button"
                        key={bucket}
                        className={filter === bucket ? "selected" : undefined}
                        onClick={() => setFilter(filter === bucket ? "all" : bucket)}
                        aria-pressed={filter === bucket}
                      >
                        <span>{federatedOperationalStateLabel(bucket, language)}</span>
                        <b>{bucketCounts[bucket]}</b>
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}

              {hiddenCount ? (
                <button
                  type="button"
                  className={`hr-native-filter-toggle${showHidden ? " selected" : ""}`}
                  onClick={() => setShowHidden((value) => !value)}
                  aria-pressed={showHidden}
                >
                  <span>{showHidden ? t("sf.hideHidden", { count: hiddenCount }) : t("sf.showHidden", { count: hiddenCount })}</span>
                  <i aria-hidden="true" />
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
        ) : null}
        {createOpen ? <button type="button" className="hr-native-create-backdrop" aria-label={t("sf.closeNewSession")} onClick={() => !creating && setCreateOpen(false)} /> : null}
        {createOpen ? (
          <div className="hr-native-create-panel" role="dialog" aria-label={t("sf.createNativeSession")} ref={createPanelRef}>
            <div className="hr-native-create-heading">
              <div><strong>{t("sf.newSession")}</strong><small>{t("sf.newSessionSubtitle")}</small></div>
              <button type="button" className="tdw-icon-button" onClick={() => !creating && setCreateOpen(false)} disabled={creating} aria-label={t("sf.closeNewSession")}>×</button>
            </div>
            <label className="hr-native-create-machine">
              <span>{t("sf.machines")}</span>
              <select
                value={selectedCreateMachine?.machine.id || ""}
                onChange={(event) => {
                  setCreateMachineID(event.target.value)
                  setCreateProjectKey("")
                  setCreateAgentID("")
                  setCreateError(null)
                }}
                disabled={creating || createMachines.length === 0}
                aria-label={t("sf.filterByMachine")}
              >
                {createMachines.map(({ machine, label }) => <option value={machine.id} key={machine.id}>{label}</option>)}
              </select>
            </label>
            <label>
              <span>{t("sf.project")}</span>
              <select value={selectedCreateProject?.key || ""} onChange={(event) => { createProjectTouched.current = true; setCreateProjectKey(event.target.value); setCreateError(null) }} disabled={creating || createProjects.length === 0}>
                {createProjects.map((choice) => <option value={choice.key} key={choice.key}>{choice.project.name}</option>)}
              </select>
            </label>
            {compactSkin ? (
              <div className="hr-native-create-agents-field">
                <span>{t("sf.codingAgent")}</span>
                <div className="hr-create-agents" role="radiogroup" aria-label={t("sf.codingAgent")}>
                  {createAgents.map((agent, index) => {
                    const selected = agent.id === selectedCreateAgent?.id
                    return (
                      <button
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        key={agent.id}
                        className={selected ? "selected" : undefined}
                        style={{ animationDelay: `${index * 0.35}s` }}
                        disabled={creating || !canCreateNativeSession(agent)}
                        onClick={() => { setCreateAgentID(agent.id); setCreateError(null) }}
                      >
                        <i>{harnessIconUrl(agent.backend) ? <img src={harnessIconUrl(agent.backend)} alt="" /> : <b>{(agent.label || agent.id).slice(0, 2).toUpperCase()}</b>}</i>
                        <small>{agent.label || agent.id}{agent.state === "unavailable" ? ` · ${t("detail.unavailable")}` : ""}</small>
                      </button>
                    )
                  })}
                </div>
              </div>
            ) : (
              <label>
                <span>{t("sf.codingAgent")}</span>
                <select value={selectedCreateAgent?.id || ""} onChange={(event) => { setCreateAgentID(event.target.value); setCreateError(null) }} disabled={creating || selectableCreateAgents.length === 0}>
                  {createAgents.map((agent) => <option value={agent.id} key={agent.id} disabled={!canCreateNativeSession(agent)}>{agent.label || agent.id}{agent.state === "unavailable" ? ` · ${t("detail.unavailable")}` : ""}</option>)}
                </select>
              </label>
            )}
            <label className="hr-native-create-title">
              <span>{t("sf.title")} <small>{t("sf.optional")}</small></span>
              <input value={createTitle} onChange={(event) => setCreateTitle(event.target.value)} disabled={creating} placeholder={t("sf.newAgentSession", { agent: selectedCreateAgent?.label || selectedCreateAgent?.id || "native" })} maxLength={200} />
            </label>
            {createMachines.length === 0 ? <div className="hr-native-create-error">{t("sf.machinesUnavailable")}</div> : null}
            {selectedCreateMachine && createProjects.length === 0 ? <div className="hr-native-create-error">{t("sf.noProjectAvailable")}</div> : null}
            {selectedCreateMachine && selectableCreateAgents.length === 0 ? <div className="hr-native-create-error">{t("sf.noAgentCanCreate")}</div> : null}
            {createError ? <div className="hr-native-create-error" role="alert">{createError}</div> : null}
            <div className="hr-native-create-actions">
              <button type="button" className="tdw-button secondary" onClick={() => setCreateOpen(false)} disabled={creating}>{t("sf.cancel")}</button>
              <button type="button" className="tdw-button primary" onClick={() => void createSession()} disabled={creating || !selectedCreateMachine || !selectedCreateProject || !selectedCreateAgent}>
                {creating ? <LoadingIcon size={15} /> : <PlusIcon size={15} />}
                {creating ? t("sf.creating") : t("sf.createSession")}
              </button>
            </div>
          </div>
        ) : null}
      </div>
      <div className="hr-native-home-scroll">
        {archivedKeys.size > 0 ? (
          <button type="button" className={`hr-native-archive-toggle${showArchive ? " selected" : ""}`} onClick={() => setArchiveOpen(!showArchive)} aria-pressed={showArchive}>
            <ArchiveIcon size={14} />
            <span>{t(showArchive ? "sf.archivedBack" : "sf.archivedList", { count: archivedKeys.size })}</span>
          </button>
        ) : null}
        {/* The inbox used to sit above the list at full height whatever view was open. It is now one
            line by default, expands in place, and opens as the queue of the Attention view. */}
        {attentionInbox && !searchActive && attentionInboxCount > 0 && filter !== "attention" ? (
          <button
            type="button"
            className={`hr-native-attention-banner${attentionOpen ? " open" : ""}`}
            onClick={() => setAttentionOpen((open) => !open)}
            aria-expanded={attentionOpen}
          >
            <span className="hr-native-attention-banner-icon" aria-hidden="true"><AlertIcon size={14} /></span>
            <span>{t("sf.attentionBanner", { count: attentionInboxCount })}</span>
            <ChevronDownIcon size={13} />
          </button>
        ) : null}
        {attentionInbox && !searchActive && (filter === "attention" || attentionOpen || attentionInboxCount === 0) ? attentionInbox : null}
        {discoveryError ? (
          <div className="hr-native-home-notice" role="alert">
            <span><strong>{t("sf.refreshFailed")}</strong> {t("sf.refreshFailedDetail")}</span>
            <button type="button" className="tdw-button secondary" onClick={() => setRevision((value) => value + 1)} disabled={loading}>{t("sf.retry")}</button>
          </div>
        ) : null}
        {searchActive ? (
          <div className="hr-native-search-results">
            <div className="hr-native-search-results-head">
              <span>{t("sf.searchResults", { count: searchResults.length })}</span>
              <button type="button" onClick={() => setQuery("")}>{t("sf.clearSearch")}</button>
            </div>
            {searchResults.length ? (
              <div className="hr-native-home-list">
                {searchResults.map(({ item, group }) => renderSessionRow(item, group, true))}
              </div>
            ) : (
              <div className="hr-native-home-empty compact">
                <SearchIcon size={18} /><span>{t("sf.noMatch")}</span>
              </div>
            )}
          </div>
        ) : (
          <>
        <div className="hr-native-machine-list">
          {machineGroups.map(({ machine, label, state, error, projects, recentGroup, sessionCount, workingCount, attentionCount: machineAttentionCount, unseenCount, pendingAgents }) => {
            const revealingResults = Boolean(query.trim() || projectFilter || modelFilter || agentFilters.length || filter !== "all")
            // One machine needs no section header: the top bar already names it, and the group
            // header only pushed the first Session further down. With a machine filter on, the
            // active chip says the same thing. A hidden header must never keep its group collapsed.
            const hideMachineHeading = sources.length <= 1 || Boolean(machineFilter)
            const machineDisclosureKey = revealingResults ? `filtered:${machine.id}` : machine.id
            const machineCollapsed = !hideMachineHeading && collapsedMachines.has(machineDisclosureKey)
            const loadingOlder = loadingOlderMachines.has(machine.id)
            const olderSessionError = olderSessionErrors[machine.id]
            const pendingAgentsFailed = pendingAgents.every(({ load }) => load.state === "failed")
            // Empty pages are skipped within a bounded discovery read. If that budget runs out,
            // a remaining cursor still means unscanned history: keep manual continuation reachable
            // even when no rows have been found yet. A fully scanned empty machine has no cursor.
            const hasOlderSessions = state === "online"
              && !probingOlderMachines.has(machine.id)
              && olderPageTargets.some(([, entry]) => entry.machine.id === machine.id)
            const reconnecting = state === "online" && Boolean(error)
            const projectLimit = projectLimits[machine.id] || PROJECTS_PER_MACHINE
            const visibleProjects = projects.filter((group, index) => revealingResults || index < projectLimit
              || group.secondary || (group.pinKey && pinnedProjects.has(group.pinKey))
              || group.sessions.some((item) => recordKey(item) === selectedKey))
            const hiddenProjects = projects.length - visibleProjects.length
            // Recent always heads the machine: it is the shortcut to what was used last.
            const displayedGroups = recentGroup ? [recentGroup, ...visibleProjects] : visibleProjects
            return (
              <section className={`hr-native-machine-group ${state}${machineCollapsed ? " collapsed" : ""}${hideMachineHeading ? " single-machine" : ""}`} key={machine.id} aria-label={t("sf.groupSessions", { name: label })}>
                {hideMachineHeading ? null : (
                <button
                  type="button"
                  className="hr-native-machine-heading"
                  onClick={() => toggleMachineCollapsed(machineDisclosureKey)}
                  aria-expanded={!machineCollapsed}
                  aria-label={t(machineCollapsed ? "sf.expandGroup" : "sf.collapseGroup", { name: label })}
                >
                  <span className="hr-native-machine-identity">
                    <i data-state={state} aria-hidden="true" />
                    <span>
                      <strong>{label}</strong>
                      <small title={state === "offline" ? error || t("sf.machineOffline") : machine.config.host}>{state === "offline" ? error || t("sf.machineOffline") : machine.config.host}</small>
                    </span>
                  </span>
                  <span className="hr-native-machine-metrics">
                    {machineAttentionCount ? <b>{t("sf.attentionCount", { count: machineAttentionCount })}</b> : null}
                    {unseenCount ? <span className="hr-native-machine-ready">{t("sf.readyCount", { count: unseenCount })}</span> : null}
                    {workingCount ? <em>{t("sf.liveCount", { count: workingCount })}</em> : null}
                    <small>{state === "online" && loaded && !reconnecting
                      ? sessionCount
                      : state === "offline"
                        ? t("sf.offline")
                        : <LoadingIcon size={12} />}</small>
                    <i className="hr-native-machine-chevron" aria-hidden="true"><ChevronDownIcon size={13} /></i>
                  </span>
                </button>
                )}
                {machineCollapsed ? null : (
                  <>
                    {state === "loading" ? (
                      <div className="hr-native-machine-loading" role="status" aria-live="polite">
                        <LoadingIcon size={13} />
                        <span>{t("sf.machineConnecting")}</span>
                      </div>
                    ) : null}
                    {state === "online" && pendingAgents.length ? (
                      // Spin only while some harness may still answer; launch errors alone are final.
                      <div className={`hr-native-machine-loading${pendingAgentsFailed ? " failed" : ""}`} role="status" aria-live="polite">
                        {pendingAgentsFailed ? <AlertIcon size={13} /> : <LoadingIcon size={13} />}
                        <div className="hr-native-machine-loading-copy">
                          <strong>{t("sf.harnessConnectionTitle")}</strong>
                          <ul>
                            {pendingAgents.map(({ label, load }) => (
                              <li key={`${label}:${load.state}`} className={load.state === "failed" ? "failed" : undefined}>
                                <span>{label}</span>
                                {/* While Harness Remote is still trying to start a harness - first read or quick
                                    retries - it reads "Starting…"; only a harness that could not be started
                                    shows its error. "Retrying…" next to every cold harness read as a failure. */}
                                <small>{t(load.state === "failed" ? "sf.harnessFailedState" : "sf.harnessLoadingState")}</small>
                                {load.state === "failed" ? <code>{load.error}</code> : null}
                              </li>
                            ))}
                          </ul>
                        </div>
                      </div>
                    ) : null}
                    {projects.length === 0 && !hasOlderSessions && state !== "loading" && pendingAgents.length === 0 && !(state === "online" && (!snapshotLoaded || reconnecting)) ? (
                      <div className="hr-native-machine-empty">
                        <ServerIcon size={15} />
                        <span>{state === "offline" ? t("sf.machineUnavailableSaved") : t("sf.noSessionsOnMachine")}</span>
                      </div>
                    ) : null}

                    {displayedGroups.map((group, index) => {
                      const expanded = expandedProjects.has(group.key)
                      const hasSelection = group.sessions.some((item) => recordKey(item) === selectedKey)
                      const pinKey = group.pinKey
                      const pinned = Boolean(pinKey && pinnedProjects.has(pinKey))
                      const disclosureKey = revealingResults ? `filtered:${group.key}` : group.key
                      const openByDefault = group.secondary
                        ? group.sessions.some((item) => {
                          const bucket = projectionForItem(item).bucket
                          return bucket === "active" || bucket === "attention"
                        })
                        : !compactSkin && (group.recent || (!recentGroup && index === 0))
                      const collapsed = collapsedProjects.has(disclosureKey)
                        || !(openedProjects.has(disclosureKey) || revealingResults || hasSelection || openByDefault)
                      const visibleRows = expanded ? group.sessions : group.sessions.slice(0, COLLAPSED_PROJECT_SESSION_COUNT)
                      const hiddenCount = Math.max(0, group.sessions.length - COLLAPSED_PROJECT_SESSION_COUNT)
                      const projectUnseen = group.sessions.filter((item) => unseenKeys.has(recordKey(item))).length
                      const projectWorking = group.sessions.some((item) => projectionForItem(item).bucket === "active")
                      return (
                        <section className={`hr-native-project-group${collapsed ? " collapsed" : ""}${group.recent ? " recent" : ""}${group.secondary ? " secondary" : ""}${group.pinKey ? " can-pin" : ""}${pinned ? " pinned" : ""}`} key={group.key} aria-label={t("sf.groupSessions", { name: group.name })}>
                          <button
                            type="button"
                            className="hr-native-project-heading"
                            onClick={() => toggleProjectCollapsed(disclosureKey, collapsed)}
                            aria-expanded={!collapsed}
                            aria-label={t(collapsed ? "sf.expandGroup" : "sf.collapseGroup", { name: group.name })}
                          >
                            <span>
                              <strong>{group.name}</strong>
                              <small title={group.directory || undefined}>{group.recent ? t("sf.recentGroupHint") : group.secondary ? t("sf.otherSessionsHint") : group.directory}</small>
                            </span>
                            <span>{projectWorking ? <i className="hr-native-project-live" aria-hidden="true" /> : null}{projectUnseen ? <em className="hr-native-project-ready" title={t("sf.readyCount", { count: projectUnseen })}>{projectUnseen}</em> : null}<b>{group.sessions.length}</b><i className="hr-native-project-chevron" aria-hidden="true"><ChevronDownIcon size={13} /></i></span>
                          </button>
                          {pinKey ? (
                            <button
                              type="button"
                              className="hr-native-project-pin"
                              onClick={() => toggleProjectPin(pinKey)}
                              aria-pressed={pinned}
                              aria-label={t("sf.pinProject", { name: group.name })}
                              title={t(pinned ? "sf.unpinProject" : "sf.pinProject", { name: group.name })}
                            >
                              <PinIcon size={15} pinned={pinned} />
                            </button>
                          ) : null}
                          {!collapsed ? (
                            <>
                              <div className="hr-native-home-list">
                                {visibleRows.map((item) => renderSessionRow(item, group))}
                              </div>
                              {hiddenCount > 0 ? (
                                <button
                                  type="button"
                                  className="hr-native-project-more"
                                  onClick={() => toggleProject(group.key)}
                                  aria-expanded={expanded}
                                >
                                  <span>{expanded ? t("sf.showLess") : t("sf.showMore", { count: hiddenCount })}</span>
                                  <ChevronDownIcon size={14} className="hr-native-project-more-icon" />
                                </button>
                              ) : null}
                            </>
                          ) : null}
                        </section>
                      )
                    })}
                    {hiddenProjects > 0 ? (
                      <div className="hr-native-home-pagination">
                        <button type="button" className="tdw-button secondary"
                          onClick={() => setProjectLimits((current) => ({ ...current, [machine.id]: projectLimit + PROJECTS_PER_MACHINE }))}>
                          {t("sf.moreProjects", { count: hiddenProjects })}
                        </button>
                      </div>
                    ) : null}
                    {olderSessionError ? (
                      <div className="hr-native-home-notice" role="alert">
                        <span><strong>{t("sf.olderSessionsFailed")}</strong> {olderSessionError}</span>
                        <button type="button" className="tdw-button secondary" onClick={() => void loadOlderSessions(machine.id)} disabled={loading || loadingOlder}>{t("sf.retry")}</button>
                      </div>
                    ) : null}
                    {loaded && hasOlderSessions && !autoLoadingOlder(machine.id) ? (
                      <div className="hr-native-home-pagination">
                        <button type="button" className="tdw-button secondary" onClick={() => void loadOlderSessions(machine.id)} disabled={loading || loadingOlder} aria-busy={loadingOlder}>
                          {loadingOlder ? <LoadingIcon size={14} /> : null}
                          {t(loadingOlder ? "sf.loadingOlderSessions" : "sf.loadOlderSessions")}
                        </button>
                      </div>
                    ) : null}
                  </>
                )}
              </section>
            )
          })}
        </div>

        {loaded && records.length > 0 && filteredGroups.length === 0 ? (
          <div className="hr-native-home-empty compact">
            <SearchIcon size={18} /><span>{t("sf.noMatch")}</span>
            <button type="button" className="tdw-button secondary" onClick={() => {
              setQuery("")
              clearListFilters()
            }}>{t("sf.clearSessionFilters")}</button>
          </div>
        ) : null}

        {loaded && !loading && !discoveryError && records.length === 0 && sources.length === 0 ? (
          <div className="hr-native-home-empty"><ChatIcon size={18} /><span>{t("sf.addMachineHint")}</span></div>
        ) : null}
          </>
        )}
      </div>
    </section>
  )
}
