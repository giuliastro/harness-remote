import type { MessageEnvelope } from "./types"

export function messageText(message: MessageEnvelope): string {
  return message.parts
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text || "")
    .join("\n")
    .trim()
}
