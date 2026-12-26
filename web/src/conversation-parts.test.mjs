import assert from "node:assert/strict"
import test from "node:test"
import { groupConversationParts } from "./conversation-parts.ts"

function part(id, type, extra = {}) {
  return { id, type, ...extra }
}

test("technical activity absorbs pre-final assistant narration without changing wire order", () => {
  const parts = [
    part("text-1", "text", { text: "I will inspect it." }),
    part("reasoning-1", "reasoning", { text: "Need the component.", time: { start: 1, end: 2 } }),
    part("tool-1", "tool", { tool: "Read", state: { status: "completed" } }),
    part("tool-2", "tool", { tool: "Edit", state: { status: "completed" } }),
    part("text-2", "text", { text: "Fixed." })
  ]

  const groups = groupConversationParts(parts)
  assert.deepEqual(groups.map((group) => group.kind), ["activity", "content"])
  assert.deepEqual(groups.flatMap((group) => group.parts.map((item) => item.id)), parts.map((item) => item.id))
  assert.equal(groups[0].status, "completed")
  assert.deepEqual(groups[1].parts.map((item) => item.id), ["text-2"])
})

test("assistant narration between technical parts stays inside Activity", () => {
  const parts = [
    part("reasoning-1", "reasoning", { text: "Inspect the file.", time: { start: 1, end: 2 } }),
    part("note", "text", { text: "I found the component, checking the caller now." }),
    part("tool", "tool", { tool: "Read", state: { status: "completed" } }),
    part("final", "text", { text: "Fixed and verified." })
  ]

  const groups = groupConversationParts(parts)
  assert.deepEqual(groups.map((group) => group.kind), ["activity", "content"])
  assert.deepEqual(groups[0].parts.map((item) => item.id), ["reasoning-1", "note", "tool"])
  assert.deepEqual(groups[1].parts.map((item) => item.id), ["final"])
})

test("plain assistant text with no technical activity remains normal conversation content", () => {
  const groups = groupConversationParts([
    part("text-1", "text", { text: "First paragraph." }),
    part("text-2", "text", { text: "Second paragraph." })
  ])

  assert.deepEqual(groups.map((group) => group.kind), ["content"])
  assert.deepEqual(groups[0].parts.map((item) => item.id), ["text-1", "text-2"])
})

test("a live turn streams its answer in the body, grouped exactly as it will be once finished", () => {
  const parts = [
    part("text-1", "text", { text: "I found the file." }),
    part("reasoning", "reasoning", { text: "Checking the caller.", time: { start: 1, end: 2 } }),
    part("text-2", "text", { text: "This may become the final response." })
  ]
  const live = groupConversationParts(parts, { live: true })
  const finished = groupConversationParts(parts)

  assert.deepEqual(live.map((group) => group.kind), ["activity", "content"])
  assert.equal(live[0].status, "running")
  assert.deepEqual(live[0].parts.map((item) => item.id), ["text-1", "reasoning"])
  assert.deepEqual(live[1].parts.map((item) => item.id), ["text-2"])
  assert.deepEqual(finished.map((group) => group.parts.map((item) => item.id)), live.map((group) => group.parts.map((item) => item.id)),
    "finishing the turn must not move any part")
})

test("text the agent wrote before going back to work becomes the newest note, in place", () => {
  const before = groupConversationParts([
    part("reasoning", "reasoning", { text: "Plan.", time: { start: 1, end: 2 } }),
    part("text", "text", { text: "Running the tests now." })
  ], { live: true })
  const after = groupConversationParts([
    part("reasoning", "reasoning", { text: "Plan.", time: { start: 1, end: 2 } }),
    part("text", "text", { text: "Running the tests now." }),
    part("tool", "tool", { tool: "Bash", state: { status: "running" } })
  ], { live: true })

  assert.deepEqual(before.map((group) => group.kind), ["activity", "content"])
  assert.deepEqual(after.map((group) => group.kind), ["activity"])
  assert.deepEqual(after[0].parts.map((item) => item.id), ["reasoning", "text", "tool"])
})

test("a live turn that has only written text is only its answer: the live line below it says it is running", () => {
  const parts = [part("text", "text", { text: "Short answer." })]
  assert.deepEqual(groupConversationParts(parts, { live: true }), groupConversationParts(parts))
  assert.deepEqual(groupConversationParts(parts, { live: true }).map((group) => group.kind), ["content"])
})

test("a failed tool call stays local and does not mark successful Activity as failed", () => {
  const groups = groupConversationParts([
    part("tool-1", "tool", { tool: "Shell", state: { status: "error", error: "command failed" } }),
    part("tool-2", "tool", { tool: "Edit", state: { status: "completed" } })
  ])

  assert.equal(groups.length, 1)
  assert.equal(groups[0].kind, "activity")
  assert.equal(groups[0].status, "completed")
  assert.equal(groups[0].parts[0].state.status, "error")
})

test("a confirmed reply stays visible while later activity starts and finishes", () => {
  const answer = part("answer", "text", { text: "The answer already shown.", final: true })
  for (const active of [true, false]) {
    const later = part("later", "reasoning", { text: "Background work", time: active ? { start: 1 } : { start: 1, end: 2 } })
    const groups = groupConversationParts([answer, later], { live: active })
    assert.deepEqual(groups, [
      { kind: "content", parts: [answer] },
      { kind: "activity", parts: [later], status: active ? "running" : "completed" }
    ])
  }
})

test("a live Activity remains working even when one tool has errored", () => {
  const groups = groupConversationParts([
    part("tool-1", "tool", { tool: "Shell", state: { status: "error", error: "command failed" } }),
    part("reasoning", "reasoning", { text: "Trying another approach.", time: { start: 1 } })
  ], { live: true })

  assert.equal(groups[0].kind, "activity")
  assert.equal(groups[0].status, "running")
})

test("running tool activity remains distinct from completed activity", () => {
  const groups = groupConversationParts([
    part("reasoning", "reasoning", { text: "thinking", time: { start: 1, end: 2 } }),
    part("tool", "tool", { tool: "Read", state: { status: "running" } })
  ])

  assert.equal(groups[0].kind, "activity")
  assert.equal(groups[0].status, "running")
})

test("an unfinished reasoning fragment keeps Activity live", () => {
  const groups = groupConversationParts([
    part("reasoning", "reasoning", { text: "still thinking", time: { start: 1 } })
  ])

  assert.equal(groups[0].kind, "activity")
  assert.equal(groups[0].status, "running")
})

test("an abandoned tool call stops holding its Activity section on Working", () => {
  const groups = groupConversationParts([
    part("reasoning", "reasoning", { text: "thinking", time: { start: 1, end: 2 } }),
    part("tool-1", "tool", { tool: "Read", state: { status: "completed" } }),
    // The bridge settles a call its turn never closed as `incomplete`, and a historical Session that
    // finished long ago must read as finished: only live wire states keep an Activity on Working.
    part("tool-2", "tool", { tool: "Bash", state: { status: "incomplete" } })
  ])

  assert.equal(groups.length, 1)
  assert.equal(groups[0].kind, "activity")
  assert.equal(groups[0].status, "completed")
})

test("a live tool call still holds its Activity section on Working", () => {
  for (const status of ["pending", "running", "in_progress"]) {
    const groups = groupConversationParts([part("tool", "tool", { tool: "Bash", state: { status } })])
    assert.equal(groups[0].status, "running", status)
  }
})

test("a tool call that reports no status at all is not read as live work", () => {
  const groups = groupConversationParts([
    part("tool", "tool", { tool: "Read", state: {} }),
    part("tool-2", "tool", { tool: "Read" })
  ])

  assert.equal(groups[0].status, "completed")
})

test("a notice joins the work it is about and never folds the answer away", () => {
  const notice = { id: "n", type: "notice", title: "Stop hook" }
  const call = { id: "t", type: "tool", state: { status: "completed" } }
  const answer = { id: "a", type: "text", text: "Done." }
  const kinds = (parts) => groupConversationParts(parts).map((group) => [group.kind, group.parts.map((part) => part.id).join()])
  assert.deepEqual(kinds([call, answer, notice]), [["activity", "t,n"], ["content", "a"]])
  assert.deepEqual(kinds([notice, call, answer]), [["activity", "n,t"], ["content", "a"]])
  assert.deepEqual(kinds([answer, notice]), [["content", "a,n"]])
})
