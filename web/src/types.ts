/** The harnesses this client ships with. A machine daemon may also host one installed outside the
 * Harness Remote repository (bridge/src/external-acp-providers.js), under an id this list does not
 * and cannot know, so this is not the set of valid backend ids: `isBackendKind` decides that. */
export const BACKEND_KINDS = ["opencode", "opencode2", "omp", "pi", "claude", "codex", "copilot", "mimo", "deepseek", "antigravity"] as const

export type BuiltinBackendKind = (typeof BACKEND_KINDS)[number]

/** Any backend id: a harness this client ships with, or one a daemon advertises. */
export type BackendKind = BuiltinBackendKind | (string & {})

const BACKEND_ID = /^[a-z0-9][a-z0-9-]{0,63}$/

/** Whether a value can be a backend id at all. The daemon is the authority on which ids exist. */
export function isBackendKind(value: unknown): value is BackendKind {
  return typeof value === "string" && BACKEND_ID.test(value)
}

export type ServerConfig = {
  backend: BackendKind
  host: string
  port: number
  username: string
  password: string
  /** Present when this profile targets one agent exposed by a Harness machine daemon. */
  agentId?: string
}

export type HarnessCapabilities = {
  sessions: boolean
  prompt: boolean
  abort: boolean
  streaming: boolean
  models: boolean
  agents: boolean
  todos: boolean
  diff: boolean
  filesystemBrowser: boolean
  questions: boolean
  permissions: boolean
  commands: boolean
  actions: boolean
  sessionRename: boolean
  sessionDelete: boolean
  attachments: boolean
  /** What happens to a prompt sent while a reply is already streaming: "steer" forwards it into the
   * live turn (the agent reads it immediately), "queue" holds it behind the running turn. */
  midTurnPrompt?: "steer" | "queue"
  /** Native ACP modes, or bridge-managed permission modes when none are advertised. */
  sessionModes?: boolean
}

/** One mode exactly as the harness advertised it (Claude Code "Accept edits", Codex "Full access"…). */
export type SessionMode = {
  id: string
  name: string
  description?: string
  /** The mode removes the harness's approval prompts altogether; switching into it asks first. */
  unrestricted?: boolean
}

/**
 * `loaded: false` means the bridge has not opened the Session yet. Its modes may still be given: the
 * harness's known modes and the one opening the Session would put it in.
 */
export type SessionModeState = {
  loaded: boolean
  currentModeId?: string
  modes: SessionMode[]
  /** The bridge-managed Ask/Auto policy that answers ACP tool permission requests. It is present
   * only for harnesses with native modes; otherwise Ask/Auto is itself the `modes` list. */
  permission?: {
    currentModeId?: string
    modes: SessionMode[]
  }
}

export type HarnessCapabilityContract = {
  version: number
  protocol: string
  transport: {
    control: string
    events: string
  }
  toolCalls: {
    representation: string
  }
  models: {
    source: string
    cacheScope: string
    variants: string
    variantConfigIDs: string[]
  }
  /** Session-first capability dimensions are deliberately separate: listing a native Session does
   * not imply that opening it is lock-free, and reading its transcript does not imply that Harness
   * Remote may take over its writer. Values are descriptive adapter contracts, not UI labels. */
  sessions?: {
    authority: string
    discovery: string
    transcript: string
    externalWriterObservation: string
    continuation: string
    writerOwnership: string
    stop: string
  }
  lifecycle: {
    sessionAuthority: string
    create: string
    resume: string
    stop: string
    reconnect: string
  }
}

export type MachineAgentHost = {
  id: string
  label: string
  backend: string
  transport: string
  managed: boolean
  state: "configured" | "available" | "unavailable" | string
  capabilities: Partial<HarnessCapabilities> & Record<string, unknown>
  contract?: HarnessCapabilityContract
  processID?: number
}

export type MachineSnapshot = {
  machine: {
    id: string
    name: string
    createdAt?: string
  }
  agents: MachineAgentHost[]
}

export type HealthResponse = {
  healthy: boolean
  version: string
  backend?: BackendKind
}

export type ModelSelection = {
  providerID: string
  modelID: string
  variant?: string
}

export type AgentOption = {
  id: string
  name: string
  description?: string
  mode: "primary" | "subagent" | "all"
  hidden?: boolean
}

export type ModelOption = ModelSelection & {
  providerName: string
  modelName: string
  /** Present when the harness describes its models, as the ACP adapters do; OpenCode does not. */
  description?: string
  status?: string
  contextLimit?: number
  outputLimit?: number
  tools?: boolean
  attachments?: boolean
  isDefault?: boolean
  /** Catalog-advertised group ordering; lower values sort first when provided. */
  sortPriority?: number
  /** Exact harness-native model value for a variant, when the adapter provides one. */
  variantValue?: string
  /** Pricing metadata is optional because not every harness advertises it. Costs follow the
   * provider catalog's token-pricing units. `isFree` is set only when the catalog explicitly says
   * so or all advertised token costs are exactly zero; Harness Remote never guesses from a model name. */
  isFree?: boolean
  inputCost?: number
  outputCost?: number
}

export type Session = {
  id: string
  title: string
  directory: string
  time: {
    created: number
    updated: number
  }
  summary?: {
    additions: number
    deletions: number
    files: number
  }
  model?: {
    id: string
    providerID: string
    variant?: string
  }
  project?: {
    id: string
    name?: string
    worktree: string
  } | null
  /** Directory evidence from the machine that owns the session. */
  projectDirectory?: {
    kind: "git" | "directory" | "worktree" | "temporary" | "missing" | "unknown"
    root?: string
  }
  revert?: {
    messageID: string
    partID?: string
  }
  external?: boolean
  parentID?: string
  cost?: number
  tokens?: {
    input?: number
    output?: number
    reasoning?: number
    cache?: {
      read?: number
      write?: number
    }
  }
  agent?: string
  permission?: Array<{
    permission?: string
    pattern?: string
    action?: string
  }>
  /** Lightweight native discovery includes status on each page so loading older Sessions does not
   * require a second full-index status request. */
  status?: SessionStatus
}

export type SessionStatus = {
  type: string
  attempt?: number
  message?: string
  next?: number
  /** Bridge: background tasks a `listening` Session is waiting on. */
  background?: number
  /** Bridge: epoch ms since which a `busy` Session has produced no updates. */
  quietSince?: number
  source?: string
}

export type ToolState = {
  status: string
  /** File changes a harness reports beside the call's input rather than in it. */
  diffs?: Array<{ path: string; before: string; after: string }>
  input?: Record<string, unknown>
  title?: string
  output?: string
  error?: string
  time?: { start: number; end?: number }
  metadata?: { answers?: string[][] }
}

export type MessagePart = {
  id: string
  messageID?: string
  type: string
  text?: string
  /** Assistant dialogue already confirmed by its native turn. */
  final?: boolean
  tool?: string
  /** ACP's classification of a tool call (read, edit, execute, search, fetch, think, other). */
  kind?: string
  callID?: string
  state?: ToolState
  /** A `notice` part: what the harness itself reports about the turn. Its detail is `text`. */
  title?: string
  severity?: string
  hash?: string
  files?: string[]
  mime?: string
  url?: string
  filename?: string
  time?: { start: number; end?: number }
}

export type MessageEnvelope = {
  info: {
    id: string
    role: string
    sessionID: string
    time: {
      created: number
      completed?: number
    }
    /** Present when the turn ended in a provider or harness failure instead of a reply. OpenCode
     * nests the readable sentence under `data.message`, often as a JSON string of its own. */
    error?: { name?: string; message?: string; data?: { message?: string } }
    /** The turn was stopped before it finished: a Stop, or a message sent while it was running. */
    interrupted?: boolean
    /** A user prompt the daemon holds behind the running turn. It is not a turn of the conversation
     * until the flag clears, which is when the daemon hands it to the harness. */
    queued?: boolean
  }
  parts: MessagePart[]
}

export type TodoItem = {
  content: string
  status: string
  priority: string
  id: string
}

export type QuestionOption = {
  label: string
  description: string
}

export type QuestionInfo = {
  question: string
  header: string
  options: QuestionOption[]
  multiple?: boolean
  custom?: boolean
}

export type QuestionRequest = {
  id: string
  sessionID: string
  questions: QuestionInfo[]
  tool?: {
    messageID: string
    callID: string
  }
}

export type PermissionRequest = {
  id: string
  sessionID: string
  permission: string
  patterns: string[]
  metadata: Record<string, unknown>
  always: string[]
  tool?: {
    messageID: string
    callID: string
  }
}

export type DiffFile = {
  file: string
  additions: number
  deletions: number
  patch?: string
  status?: "added" | "deleted" | "modified"
}

export type ProjectCurrent = Record<string, unknown> & {
  name?: string
  path?: string
  directory?: string
  root?: string
}

export type VcsStatus = Record<string, unknown> & {
  branch?: string
  status?: string
  ahead?: number
  behind?: number
}

export type FileStatusEntry = Record<string, unknown> & {
  path?: string
  file?: string
  status?: string
}

export type FileEntry = {
  name: string
  path: string
  absolute: string
  type: "file" | "directory"
  ignored?: boolean
}

export type PathInfo = {
  home: string
  state: string
  config: string
  worktree: string
  directory: string
}

export type ProjectDashboard = {
  project: ProjectCurrent | null
  vcs: VcsStatus | null
  files: FileStatusEntry[]
}

export type SessionView = {
  id: string
  title: string
  directory: string
  updated: number
  status: string
  files: number
  additions: number
  deletions: number
  model?: ModelSelection
  revertMessageID?: string
  external?: boolean
}

export type CommandInfo = {
  name: string
  description?: string
  source?: "command" | "mcp" | "skill"
}

export type HarnessAction = {
  id: string
  source?: string
  enabled: boolean
}

export type HarnessActionResult = {
  action: string
  applied: boolean | null
  actions: HarnessAction[]
  sessionRevision?: string
}
