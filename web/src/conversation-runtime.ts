import type { ModelSelection } from "./types"

export type ConversationTurn = {
  id?: string
  sequence?: number
  agentId?: string
  model?: ModelSelection | null
  role?: string
  clientRequestId?: string
  sessionId?: string | null
  sessionID?: string | null
  status?: string
  transport?: string | null
  directory?: string
  prompt?: string
  outcome?: string
  startedAt?: string
  finishedAt?: string
  error?: { message?: string } | string | null
}

export type ConversationRuntime = {
  id: string
  machineId: string
  title?: string
  agentId: string
  initialPrompt: string
  model?: ModelSelection | null
  status: string
  /** Short-lived harness lifecycle detail, for example OpenCode's current retry reason. */
  activityDetail?: string | null
  /** Native bridge status detail: `listening` background task count / `busy` quiet-since epoch ms. */
  backgroundWork?: number | null
  quietSince?: number | null
  directory: string
  currentTurn: ConversationTurn | null
  turns: ConversationTurn[]
  error?: { message?: string } | null
  finishedAt?: string | null
  createdAt: string
  updatedAt: string
}

export function conversationTurns(conversation: ConversationRuntime): ConversationTurn[] {
  const turns = conversation.turns.length
    ? conversation.turns
    : conversation.currentTurn ? [conversation.currentTurn] : []
  return [...turns].sort((left, right) => {
    const sequence = (Number(left.sequence) || 0) - (Number(right.sequence) || 0)
    if (sequence) return sequence
    return Date.parse(left.startedAt || "") - Date.parse(right.startedAt || "")
  })
}

export function conversationTurnSessionID(turn?: ConversationTurn | null): string | null {
  return turn?.sessionId || turn?.sessionID || null
}
