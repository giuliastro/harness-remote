import type { MessagePart } from "./types"

export type ConversationPartGroup =
  | { kind: "content"; parts: MessagePart[] }
  | { kind: "activity"; parts: MessagePart[]; status: "running" | "completed" | "error" }

export type ConversationGroupingOptions = {
  /** The turn is still running: its Activity reads as Working whatever its parts say, and a turn
   *  that has produced only text so far still gets a (Working) Activity header above it. */
  live?: boolean
}

export function isConversationActivityPart(part: MessagePart): boolean {
  return part.type === "reasoning" || part.type === "tool"
}

/**
 * The wire states that mean a tool call is still open. This is deliberately an allow-list: reading
 * "anything that is not completed or error" as running let a single state the harness never closes —
 * or the `incomplete` the bridge stamps on a call its turn abandoned — keep one Activity section on
 * Working forever, in a Session that had long finished.
 */
const LIVE_TOOL_STATUSES = new Set(["pending", "running", "in_progress"])

function activityStatus(parts: MessagePart[], forceRunning = false): "running" | "completed" | "error" {
  // A failed tool call is local technical activity, not the state of the whole assistant turn.
  // While the native Run is alive the Activity stays visibly Working; once the Run ends, the
  // individual tool card retains its error while the Activity itself can complete normally.
  // A real turn failure is rendered separately from message.info.error by TaskDeskMessageContent.
  if (forceRunning) return "running"
  if (parts.some((part) => part.type === "tool" && LIVE_TOOL_STATUSES.has(part.state?.status ?? ""))) return "running"
  if (parts.some((part) => part.type === "reasoning" && part.time?.start && !part.time.end)) return "running"
  return "completed"
}

/**
 * Preserve native wire order while keeping the visible conversation turn-based.
 *
 * Every text fragment before the turn's last reasoning/tool part is working narration and stays
 * inside Activity; only the text after it is normal assistant dialogue. The rule is the same while
 * the turn runs and once it has finished, so nothing is moved when it ends: the answer streams in
 * the body, where it will stay. If the agent goes back to work after writing, that text becomes
 * narration, and it does so in place - it sat directly under the Activity section and becomes that
 * section's newest note.
 */
export function groupConversationParts(parts: MessagePart[], options: ConversationGroupingOptions = {}): ConversationPartGroup[] {
  const groups: ConversationPartGroup[] = []
  const activityIndexes = parts.flatMap((part, index) => isConversationActivityPart(part) ? [index] : [])
  const lastActivity = activityIndexes.length ? activityIndexes[activityIndexes.length - 1] : -1

  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]
    const finalText = part.type === "text" && part.final === true
    const workingText = part.type === "text" && lastActivity >= 0 && index < lastActivity
    const kind = !finalText && (isConversationActivityPart(part) || workingText) ? "activity" : "content"
    const previous = groups[groups.length - 1]

    if (previous?.kind === kind) {
      previous.parts.push(part)
      if (previous.kind === "activity") previous.status = activityStatus(previous.parts, options.live)
      continue
    }

    if (kind === "activity") groups.push({ kind, parts: [part], status: activityStatus([part], options.live) })
    else groups.push({ kind, parts: [part] })
  }

  // A live turn always carries a Working header: before its first tool or thought, the header is the
  // only thing that says the reply is still being written.
  const hasText = parts.some((part) => part.type === "text" && Boolean(part.text?.trim()))
  if (options.live && hasText && !groups.some((group) => group.kind === "activity")) {
    groups.unshift({ kind: "activity", parts: [], status: "running" })
  }

  return groups
}
