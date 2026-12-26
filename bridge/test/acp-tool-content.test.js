import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import test from "node:test"
import { AcpService } from "../src/acp-service.js"
import { toolDiffs, toolOutput } from "../src/acp-tool-content.js"

const SESSION = "01a02000-0000-7000-8000-0000000000ab"

class ScriptedAcp extends EventEmitter {
  constructor(updates) {
    super()
    this.updates = updates
  }

  async listSessions() {
    return [{ sessionId: SESSION, cwd: process.cwd(), title: "Codex", updatedAt: new Date().toISOString() }]
  }

  async request(method) {
    if (method === "session/load") return { configOptions: [] }
    for (const update of this.updates) this.emit("notification", { method: "session/update", params: { sessionId: SESSION, update } })
    return { stopReason: "end_turn" }
  }

  notify() {}
}

async function partsAfter(updates) {
  const service = new AcpService(new ScriptedAcp(updates))
  await service.prompt(SESSION, "go")
  await new Promise((resolve) => setTimeout(resolve, 20))
  return (await service.messages(SESSION)).filter((message) => message.info.role === "assistant").flatMap((message) => message.parts)
}

const text = (value) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } })

test("a Codex command keeps the output it streamed, whatever its last update carries", async () => {
  const chunk = (data) => ({ sessionUpdate: "tool_call_update", toolCallId: "c", _meta: { terminal_output_delta: { data, terminal_id: "c" } } })
  const [command] = await partsAfter([
    { sessionUpdate: "tool_call", toolCallId: "c", kind: "execute", title: "git status", status: "in_progress", rawInput: { command: "git status" }, content: [{ type: "terminal", terminalId: "c" }] },
    chunk("on branch "), chunk("main\n"),
    { sessionUpdate: "tool_call_update", toolCallId: "c", status: "completed", rawOutput: { exit_code: 0 } },
    text("Clean.")
  ])
  assert.equal(command.state.output, "on branch main\n")
  assert.equal(command.state.status, "completed")
})

test("a file change reported as diff blocks keeps its files and edits", async () => {
  const [change] = await partsAfter([
    { sessionUpdate: "tool_call", toolCallId: "f", kind: "edit", title: "Edit files", status: "in_progress", content: [{ type: "diff", path: "a.py", oldText: "x", newText: "y" }, { type: "diff", path: "b.py", oldText: null, newText: "z" }] },
    { sessionUpdate: "tool_call_update", toolCallId: "f", status: "completed" },
    text("Done.")
  ])
  assert.deepEqual(change.state.diffs, [{ path: "a.py", before: "x", after: "y" }, { path: "b.py", before: "", after: "z" }])
})

test("a harness notice is a part of its own and does not cut the text it lands in", async () => {
  const parts = await partsAfter([
    text("Checking the "),
    { sessionUpdate: "notice", severity: "warning", title: "Stop hook", description: "details" },
    text("tests.")
  ])
  assert.deepEqual(parts.map((part) => [part.type, part.title ?? part.text]), [["notice", "Stop hook"], ["text", "Checking the tests."]])
  assert.equal(parts[0].text, "details")
})

test("a result is read from whichever field its harness wraps it in", () => {
  assert.equal(toolOutput({ rawOutput: "plain" }), "plain")
  assert.equal(toolOutput({ rawOutput: { output: "opencode", metadata: {} } }), "opencode")
  assert.equal(toolOutput({ rawOutput: { result: { content: [{ type: "text", text: "mcp" }] }, error: null } }), "mcp")
  assert.equal(toolOutput({ rawOutput: { reviewId: "r" }, content: [{ type: "content", content: { type: "text", text: "Status: Approved" } }] }), "Status: Approved")
  assert.equal(toolOutput({ rawOutput: { metadata: { truncated: false } }, content: [{ type: "content", content: { type: "text", text: "1: x" } }] }), "1: x")
  assert.equal(toolOutput({ rawOutput: { exit_code: 0 } }), "")
  assert.equal(toolOutput({ rawOutput: { rows: 3 } }), '{"rows":3}')
})

test("a diff that carries the whole file is cut to the change and its surroundings", () => {
  const file = Array.from({ length: 5_000 }, (_, index) => `line ${index} of a long file`)
  const edited = file.map((line, index) => index === 4_000 ? "changed" : line)
  const [diff] = toolDiffs({ content: [{ type: "diff", path: "a", oldText: file.join("\n"), newText: edited.join("\n") }] })
  assert.equal(diff.before.split("\n").length, 7)
  assert.equal(diff.after.split("\n")[3], "changed")
})

test("a command's description is not its output", async () => {
  const [command] = await partsAfter([
    { sessionUpdate: "tool_call", toolCallId: "b", kind: "execute", title: "Terminal", status: "pending", rawInput: {} },
    { sessionUpdate: "tool_call_update", toolCallId: "b", rawInput: { command: "mkdir x", description: "Create a folder" }, content: [{ type: "content", content: { type: "text", text: "Create a folder" } }] },
    { sessionUpdate: "tool_call_update", toolCallId: "b", status: "completed", rawOutput: "" },
    text("Done.")
  ])
  assert.equal(command.state.output, undefined)
})
