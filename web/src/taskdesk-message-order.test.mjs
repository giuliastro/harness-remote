import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

test("TaskDesk renderer keeps Activity collapsed by default while retaining technical content", () => {
  const renderer = readFileSync(new URL("./components/taskdesk-message-content.tsx", import.meta.url), "utf8")
  const timeline = readFileSync(new URL("./components/activity-timeline.tsx", import.meta.url), "utf8")
  const model = readFileSync(new URL("./activity-model.ts", import.meta.url), "utf8")
  assert.match(renderer, /visibleParts = parts\.filter/)
  assert.match(renderer, /groupConversationParts\(visibleParts,/)
  assert.match(renderer, /groupConversationParts\(visibleParts, \{ live: liveAssistant \}\)/)
  assert.match(renderer, /group\.kind === "content"/)
  assert.match(renderer, /<ActivitySection\s+group=\{group\}/)
  assert.match(timeline, /hr-activity/)
  assert.match(model, /part\.type === "reasoning"/)
  assert.match(model, /part\.type === "text"/)
  assert.match(timeline, /failed \|\| preferences\.finished !== "collapsed"/)
  assert.match(timeline, /useState\(defaultOpen\)/)
  assert.match(timeline, /aria-expanded=\{expandable \? open : undefined\}/)
  assert.match(timeline, /\{open && expandable \? <WorkList items=\{items\}/)
  assert.match(model, /"step-start", "step-finish", "snapshot", "patch"/)
})

test("Work Thread keeps live state in compact chat chrome and forbids detached waiting rows", () => {
  const conversation = readFileSync(new URL("./components/work-thread-conversation.tsx", import.meta.url), "utf8")
  assert.doesNotMatch(conversation, /tdw-turn-working/)
  assert.doesNotMatch(conversation, /workingMessageID/)
  assert.match(conversation, /showWaitingIndicator=\{false\}/)
  assert.match(conversation, /ConversationStatePill/)
})
