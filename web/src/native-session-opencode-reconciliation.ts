import type { MessageEnvelope } from "./types"

function assistantHasTerminalText(message: MessageEnvelope): boolean {
  for (let index = message.parts.length - 1; index >= 0; index -= 1) {
    const part = message.parts[index]
    if (part.type === "step-start" || part.type === "step-finish" || part.type === "snapshot" || part.type === "patch") continue
    if (part.type === "text") return Boolean(part.text?.trim())
    if (part.type === "reasoning" || part.type === "tool") return false
  }
  return false
}

/**
 * An OpenCode assistant envelope is message-level, not necessarily user-turn-level. Tool steps can
 * finish, and a provider/router can emit an interrupted/error envelope, while OpenCode immediately
 * continues the same user turn. A finish marker alone is not final-answer proof: real OpenCode can
 * persist `finish: "stop"` on a reasoning-only envelope before any user-visible answer exists. Treat
 * only a newest non-error assistant envelope that also contains terminal assistant text as transcript
 * proof that the user turn completed. Ambiguous no-final/error cases are settled from native Session
 * state instead of being projected as a successful Ready turn.
 */
export function openCodeAssistantProvesTurnCompleted(message: MessageEnvelope): boolean {
  if (message.info.role !== "assistant" || message.info.error) return false
  const info = message.info as MessageEnvelope["info"] & { finish?: unknown }
  if (typeof info.finish === "string" && info.finish.trim()) {
    const finish = info.finish.trim().toLowerCase()
    if (finish === "tool" || finish === "tool-call" || finish === "tool-calls" || finish === "tool_calls") return false
    return assistantHasTerminalText(message)
  }
  return Boolean(message.info.time?.completed) && assistantHasTerminalText(message)
}

// OpenCode's own text for a plain Deny and for a dismissed question. A Deny sent with feedback reads
// "...tool call with the following feedback: ..." instead, and OpenCode continues that turn.
const HALTING_REJECTION = /The user rejected permission to use this specific tool call\.|The user dismissed this question/

/**
 * The turn looks stopped without final text: a provider error, or a plain rejection, which halts the
 * turn on that tool step. Neither is proof, because OpenCode can retry a provider error and carry on
 * after a denial (`continue_loop_on_deny`), so callers must confirm it and let a busy edge retract it.
 */
export function openCodeAssistantLooksStopped(message: MessageEnvelope): boolean {
  if (message.info.role !== "assistant") return false
  if (message.info.error) return true
  return Boolean(message.info.time?.completed)
    && message.parts.some((part) => part.type === "tool"
      && part.state?.status === "error"
      && HALTING_REJECTION.test(part.state.error ?? ""))
}

export function openCodeAssistantHasActivity(message: MessageEnvelope): boolean {
  if (message.info.role !== "assistant") return false
  if (message.info.error) return true
  const info = message.info as MessageEnvelope["info"] & { finish?: unknown }
  return Boolean(
    message.parts.length
    || (typeof info.finish === "string" && info.finish.trim())
  )
}
