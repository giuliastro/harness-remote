import type { api } from "./api"
import type { AttachmentPart } from "./attachments"
import type { ConversationRuntime } from "./conversation-runtime"
import type { ModelSelection, ServerConfig } from "./types"

export type ConversationContinueInput = {
  prompt: string
  agentId?: string
  model?: ModelSelection | null
  attachments?: AttachmentPart[]
  command?: { name: string; arguments: string }
}

/**
 * Explicit I/O boundary used by the mature conversation UI.
 *
 * The UI speaks only in ConversationRuntime terms. Native Sessions implement this contract directly
 * and are never projected into MachineTask/Run.
 */
export type ConversationController = {
  loadMessagePage: typeof api.loadMessagePage
  refreshConversation: (config: ServerConfig, conversationId: string) => Promise<ConversationRuntime>
  continueConversation: (config: ServerConfig, conversationId: string, input: ConversationContinueInput) => Promise<ConversationRuntime>
  stopConversation: (config: ServerConfig, conversationId: string) => Promise<ConversationRuntime>
  /** Withdraw one prompt still waiting behind the running turn. Absent where nothing is queued. */
  cancelQueuedPrompt?: (config: ServerConfig, conversationId: string, messageID: string) => Promise<void>
}
