import { createReadStream } from "node:fs"
import { open, readdir } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { scanLinesBackward } from "./backward-line-scan.js"
import { toolOutput } from "./acp-tool-content.js"
import { stripAmbientContext } from "./ambient-context.js"

const MODEL_CONTEXT_LOOKBACK_BYTES = 4 * 1024 * 1024
const TOOL_TEXT_LIMIT = 20_000
/** A page is measured in messages; the calls between them ride along, up to this many for each. */
const TOOLS_PER_PAGE_MESSAGE = 10

function trimCarriageReturn(buffer) {
  return buffer.length > 0 && buffer[buffer.length - 1] === 0x0d ? buffer.subarray(0, -1) : buffer
}

function recordFromLine(line) {
  try {
    return JSON.parse(trimCarriageReturn(line).toString("utf8"))
  } catch {
    return undefined
  }
}

function textFromCompletedItem(item) {
  if (item?.type === "Reasoning") {
    return Array.isArray(item.summary_text)
      ? item.summary_text.filter((text) => typeof text === "string" && text).join("\n\n")
      : ""
  }
  if (item?.type !== "UserMessage" && item?.type !== "AgentMessage") return ""
  return Array.isArray(item.content)
    ? item.content
      .filter((part) => typeof part?.text === "string" && part.text)
      .map((part) => part.text)
      .join("\n\n")
    : ""
}

/** `[pwsh.exe, -Command, "git status"]` is the shell Codex runs everything through, then the command. */
function commandText(argv) {
  if (typeof argv === "string") return argv
  if (!Array.isArray(argv)) return ""
  const viaShell = argv.length === 3 && /^(-l?c|-command|\/c)$/i.test(argv[1])
  return viaShell ? argv[2] : argv.join(" ")
}

/** The before and after of each hunk, context included, as the live adapter sends them. */
function diffsFromUnified(file, unified) {
  const diffs = []
  for (const line of String(unified ?? "").split(/\r?\n/)) {
    if (line.startsWith("@@")) { diffs.push({ path: file, before: [], after: [] }); continue }
    const hunk = diffs.at(-1)
    if (!hunk || line.startsWith("\\")) continue
    if (!line.startsWith("+")) hunk.before.push(line.slice(1))
    if (!line.startsWith("-")) hunk.after.push(line.slice(1))
  }
  return diffs.map((hunk) => ({ path: hunk.path, before: hunk.before.join("\n").trimEnd(), after: hunk.after.join("\n").trimEnd() }))
}

function fileChangeDiffs(changes) {
  return Object.entries(changes ?? {}).flatMap(([file, change]) => {
    const content = typeof change?.content === "string" ? change.content.slice(0, TOOL_TEXT_LIMIT) : ""
    if (change?.type === "add") return [{ path: file, before: "", after: content }]
    if (change?.type === "delete") return [{ path: file, before: content, after: "" }]
    const target = change?.move_path || file
    const diffs = diffsFromUnified(target, change?.unified_diff)
    return diffs.length ? diffs : [{ path: target, before: "", after: "" }]
  })
}

/** The calls a rollout records, described with the names and kinds the live adapter uses for them. */
const TOOL_ITEMS = {
  CommandExecution: (item) => ({
    tool: "exec_command", kind: "execute", title: commandText(item.command),
    input: { command: commandText(item.command) }, output: item.aggregated_output
  }),
  FileChange: (item) => ({
    tool: "Edit files", kind: "edit", title: "Edit files",
    diffs: fileChangeDiffs(item.changes), output: item.status === "completed" ? "" : item.stderr || item.stdout
  }),
  McpToolCall: (item) => ({
    tool: `${item.server}: ${item.tool}`, kind: "execute", title: `${item.server}: ${item.tool}`,
    input: { server: item.server, tool: item.tool, arguments: item.arguments },
    output: toolOutput({ rawOutput: { result: item.result, error: item.error } })
  }),
  SubAgentActivity: (item) => {
    const name = String(item.agent_path ?? "").split("/").filter(Boolean).at(-1) ?? "subagent"
    const verb = { started: "Start", interacted: "Interact with", interrupted: "Interrupt", completed: "Complete" }[item.kind]
    return {
      tool: `${verb ?? "Update"} subagent ${name}`, kind: "other", title: `${verb ?? "Update"} subagent ${name}`,
      input: { agentThreadId: item.agent_thread_id, agentPath: item.agent_path, activityKind: item.kind }
    }
  },
  CollabAgentToolCall: (item) => ({
    tool: item.tool, kind: "other", title: item.tool,
    input: { ...(item.prompt ? { prompt: item.prompt } : {}), receiverThreadIds: item.receiver_thread_ids }
  }),
  ImageView: (item) => ({ tool: "view_image", kind: "read", title: `View Image ${item.path}`, input: { path: item.path } }),
  Extension: (item) => item.kind === "web.search"
    ? { tool: "web_search", kind: "search", title: "Web search", input: { query: item.query } }
    : undefined
}

function toolFromItem(sessionID, payload, record, offset) {
  const item = payload.item
  const call = Object.hasOwn(TOOL_ITEMS, item?.type) ? TOOL_ITEMS[item.type](item) : undefined
  if (!call) return undefined
  const messageID = `${sessionID}:byte:${offset}`
  const recorded = Date.parse(record.timestamp ?? "")
  const end = Number(payload.completed_at_ms) || (Number.isFinite(recorded) ? recorded : Date.now())
  const start = Number(payload.started_at_ms) || end
  const output = typeof call.output === "string" ? call.output.slice(0, TOOL_TEXT_LIMIT) : ""
  return {
    info: { id: messageID, role: "assistant", sessionID, time: { created: start } },
    parts: [{
      id: `${messageID}:tool:0`, messageID, type: "tool", tool: call.tool, callID: item.id ?? messageID, kind: call.kind,
      state: {
        status: item.status === "failed" || item.status === "declined" ? "error" : "completed",
        ...(call.input ? { input: call.input } : {}),
        title: call.title,
        ...(output ? { output } : {}),
        ...(call.diffs?.length ? { diffs: call.diffs } : {}),
        time: { start, end }
      }
    }]
  }
}

function isToolMessage(message) {
  return message.parts[0]?.type === "tool"
}

function messageFromRecord(sessionID, record, offset) {
  if (record?.type !== "event_msg") return undefined
  const payload = record.payload
  const completedItem = payload?.type === "item_completed" ? payload.item : undefined
  const tool = completedItem ? toolFromItem(sessionID, payload, record, offset) : undefined
  if (tool) return tool
  // A `/goal` prompt is recorded as the goal it set, not as a user message.
  const goal = payload?.type === "thread_goal_updated" && payload.goal?.status === "active" && typeof payload.goal.objective === "string"
    ? payload.goal.objective : undefined
  const role = goal || payload?.type === "user_message" || completedItem?.type === "UserMessage" ? "user"
    : payload?.type === "agent_message" || payload?.type === "agent_reasoning"
      || completedItem?.type === "AgentMessage" || completedItem?.type === "Reasoning" ? "assistant"
      : undefined
  if (!role) return undefined

  const type = payload.type === "agent_reasoning" || completedItem?.type === "Reasoning" ? "reasoning" : "text"
  const raw = goal ? `/goal ${goal}` : completedItem ? textFromCompletedItem(completedItem)
    : payload.type === "agent_reasoning" ? payload.text
      : payload.message
  const text = role === "user" ? stripAmbientContext(raw) : raw
  if (typeof text !== "string" || !text) return undefined

  // Rollouts are append-only. A byte offset is therefore both unique inside the file and stable as
  // later turns are appended. The paged tail reader can derive it without first scanning all older
  // lines, unlike the old ordinal-based id.
  const messageID = `${sessionID}:byte:${offset}`
  const created = Date.parse(record.timestamp ?? "")
  const thoughtFor = type === "reasoning" && Number(payload.started_at_ms) && Number(payload.completed_at_ms)
    ? { time: { start: Number(payload.started_at_ms), end: Number(payload.completed_at_ms) } } : {}
  return {
    info: {
      id: messageID,
      role,
      sessionID,
      time: { created: Number.isFinite(created) ? created : Date.now() }
    },
    parts: [{
      id: `${messageID}:${type}:0`, messageID, type, text, ...thoughtFor,
      ...(role === "assistant" && type === "text" && (completedItem?.phase ?? payload.phase) === "final_answer"
        ? { final: true } : {})
    }]
  }
}

function messageFromLine(sessionID, line, offset) {
  return messageFromRecord(sessionID, recordFromLine(line), offset)
}

/**
 * Codex persists the model and reasoning effort that own a turn in `turn_context`. Reading that
 * record is lock-free, unlike ACP session/load, and is the same native rollout authority used for
 * transcript recovery. The app presents Codex's bare model ids under the synthetic `codex` provider,
 * matching the ACP catalog's fallback provider id.
 */
function modelFromTurnContext(record) {
  if (record?.type !== "turn_context") return undefined
  const modelID = typeof record.payload?.model === "string" ? record.payload.model.trim() : ""
  if (!modelID) return undefined
  const effortValue = record.payload?.effort ?? record.payload?.collaboration_mode?.reasoning_effort
  const variant = typeof effortValue === "string" && effortValue.trim() ? effortValue.trim() : undefined
  return { providerID: "codex", modelID, ...(variant ? { variant } : {}) }
}

async function* forwardLines(file) {
  let pending = Buffer.alloc(0)
  let pendingStart = 0
  for await (const chunk of createReadStream(file)) {
    const data = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk
    let lineStart = 0
    for (let index = 0; index < data.length; index += 1) {
      if (data[index] !== 0x0a) continue
      yield { line: data.subarray(lineStart, index), offset: pendingStart + lineStart }
      lineStart = index + 1
    }
    pending = lineStart < data.length ? Buffer.from(data.subarray(lineStart)) : Buffer.alloc(0)
    pendingStart += lineStart
  }
  if (pending.length > 0) yield { line: pending, offset: pendingStart }
}

async function readCodexPage(file, sessionID, { limit = 100, before } = {}) {
  const boundedLimit = Math.max(1, Math.min(500, Number(limit) || 100))
  const handle = await open(file, "r")
  try {
    const { size } = await handle.stat()
    let end = size
    if (before !== undefined && before !== null && before !== "") {
      const parsed = Number(before)
      if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > size) {
        throw new Error("Invalid Codex history cursor")
      }
      end = parsed
    }

    const found = []
    let spoken = 0
    // One entry past the page is read to learn whether there is an older one.
    const pageFull = () => spoken > boundedLimit || found.length > boundedLimit * (1 + TOOLS_PER_PAGE_MESSAGE)
    let currentModel
    const modelSearchFloor = Math.max(0, end - MODEL_CONTEXT_LOOKBACK_BYTES)
    const needMore = (chunkEnd) => !pageFull()
      || (!before && !currentModel && chunkEnd > modelSearchFloor)

    for await (const { line, offset, chunkEnd } of scanLinesBackward(handle, { from: end })) {
      if (!needMore(chunkEnd)) break
      const record = recordFromLine(line)
      // Only the newest-page read describes the Session's current model. Older page requests
      // deliberately omit model metadata so paging cannot rewind the picker to a historical turn.
      if (!before && !currentModel) currentModel = modelFromTurnContext(record)
      if (!pageFull()) {
        const message = messageFromRecord(sessionID, record, offset)
        if (message) {
          found.push({ message, offset })
          if (!isToolMessage(message)) spoken += 1
        }
      }
      if (pageFull() && (before || currentModel)) break
    }

    const hasMore = pageFull()
    const newest = hasMore ? found.slice(0, -1) : found
    const messages = newest.map((entry) => entry.message).reverse()
    const nextBefore = hasMore && newest.length > 0 ? String(newest[newest.length - 1].offset) : null
    return {
      messages,
      before: nextBefore,
      hasMore,
      ...(currentModel ? { model: currentModel } : {})
    }
  } finally {
    await handle.close()
  }
}

/**
 * Codex allows a single writer per thread and takes the lock for the whole time a client holds the
 * thread open, so `session/load` answers "thread <id> already has an active writer" for every
 * session the Codex desktop app or a `codex` CLI is sitting on, which is precisely the sessions a
 * user wants to look at from their phone. Reading the rollout the harness already wrote takes no
 * lock, so those sessions can be shown even while Codex itself owns them.
 *
 * The transcript comes from the `event_msg` records rather than the `response_item` ones: only the
 * former carry what the user actually saw. Current Codex versions wrap visible turns in
 * `item_completed` (`UserMessage`, `AgentMessage`, and `Reasoning`), while older rollouts use the
 * direct `user_message`, `agent_message`, and `agent_reasoning` event types. The `response_item`
 * records also hold instruction blocks Codex feeds the model, AGENTS.md, the plugin list and desktop
 * app context under the `user` role, which would surface as the user's own turns.
 */
export function createCodexHistoryLoader(sessionRoot = path.join(process.env.CODEX_HOME || path.join(homedir(), ".codex"), "sessions")) {
  const sessionFiles = new Map()

  async function locateSession(sessionID) {
    const known = sessionFiles.get(sessionID)
    if (known) return known
    if (!/^[A-Za-z0-9_-]+$/.test(sessionID)) return undefined
    try {
      // Rollouts are filed under sessions/<year>/<month>/<day>/rollout-<timestamp>-<id>.jsonl.
      const suffix = `-${sessionID}.jsonl`
      const entries = await readdir(sessionRoot, { recursive: true, withFileTypes: true })
      const entry = entries.find((candidate) => candidate.isFile() && candidate.name.endsWith(suffix))
      if (!entry) return undefined
      const file = path.join(entry.parentPath ?? entry.path, entry.name)
      sessionFiles.set(sessionID, file)
      return file
    } catch (error) {
      if (error?.code === "ENOENT") return undefined
      throw error
    }
  }

  const loadCodexHistory = async function loadCodexHistory(sessionID) {
    const file = await locateSession(sessionID)
    if (!file) return []
    const messages = []
    for await (const { line, offset } of forwardLines(file)) {
      const message = messageFromLine(sessionID, line, offset)
      if (message) messages.push(message)
    }
    return messages
  }

  loadCodexHistory.page = async (sessionID, options = {}) => {
    const file = await locateSession(sessionID)
    // Absence is not proof of an empty Session: a rollout may live outside this installation's
    // local tree while ACP session/load can still replay it. Let AcpService distinguish that from a
    // located, genuinely empty rollout and fall through to the protocol source.
    if (!file) return undefined
    return readCodexPage(file, sessionID, options)
  }

  return loadCodexHistory
}
