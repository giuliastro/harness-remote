import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import test from "node:test"
import { AcpService } from "../src/acp-service.js"

/**
 * A harness whose adapter keeps an open Session in memory, like Claude Code's: session/load on a
 * Session it still holds replays its own copy, and only a closed Session is read again from the
 * transcript ("journal") that other clients append to.
 */
class TranscriptAcp extends EventEmitter {
  journal = [["user", "first"], ["assistant", "one"]]
  journalAt = 1_000
  calls = []
  #open = new Map()
  promptCapabilities = {}
  async start() {}
  close() {}
  diagnostics() { return { pendingRequests: [] } }
  async listSessions() { return [{ sessionId: "c1", cwd: "/repo", title: "Claude", updatedAt: new Date().toISOString() }] }
  async request(method, params) {
    this.calls.push(method)
    if (method === "session/load") {
      if (!this.#open.has(params.sessionId)) this.#open.set(params.sessionId, [...this.journal])
      for (const [role, text] of this.#open.get(params.sessionId)) {
        this.emit("notification", { method: "session/update", params: { sessionId: params.sessionId, update: {
          sessionUpdate: role === "user" ? "user_message_chunk" : "agent_message_chunk", content: { type: "text", text }, messageId: `${role}-${text}`
        } } })
      }
      return {}
    }
    if (method === "session/close") { this.#open.delete(params.sessionId); return {} }
    if (method === "session/prompt") {
      this.emit("notification", { method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "bridge reply" } } } })
      this.journal.push(["user", params.prompt?.[0]?.text ?? ""], ["assistant", "bridge reply"])
      this.journalAt += 1_000
      return { stopReason: "end_turn" }
    }
    return {}
  }
  // Another client (Claude Desktop, the CLI) runs a turn: only the transcript changes.
  writeElsewhere(prompt, reply) {
    this.journal.push(["user", prompt], ["assistant", reply])
    this.journalAt += 60_000
  }
}

const texts = async (service) => (await service.messagePage("c1", { limit: 20 })).messages.map((message) => message.parts.map((part) => part.text).join(""))

test("an open Session shows a turn another client wrote to its transcript", async () => {
  const acp = new TranscriptAcp()
  const service = new AcpService(acp, { nativeActivityReader: async () => acp.journalAt, canUnloadIdleSession: async () => true })
  assert.deepEqual(await texts(service), ["first", "one"])

  acp.writeElsewhere("from the phone", "phone reply")
  assert.deepEqual(await texts(service), ["first", "one", "from the phone", "phone reply"], "the next read reopens the Session from its transcript")
  assert.equal(acp.calls.filter((method) => method === "session/close").length, 1)

  // Nothing new: reads stay on the copy in memory.
  const loads = acp.calls.filter((method) => method === "session/load").length
  await texts(service)
  await texts(service)
  assert.equal(acp.calls.filter((method) => method === "session/load").length, loads, "an unchanged transcript reopens nothing")
})

test("a turn this bridge ran itself does not reopen the Session", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const acp = new TranscriptAcp()
  const service = new AcpService(acp, { nativeActivityReader: async () => acp.journalAt, canUnloadIdleSession: async () => true })
  await texts(service)
  await service.promptAndWait("c1", "from here")
  // The harness flushes the turn; the bridge reads where its transcript ends once it has.
  t.mock.timers.tick(60_000)
  await new Promise((resolve) => setImmediate(resolve))
  await texts(service)
  assert.equal(acp.calls.filter((method) => method === "session/close").length, 0)
})

test("a harness without a transcript reader never reopens on its own", async () => {
  const acp = new TranscriptAcp()
  const service = new AcpService(acp, { canUnloadIdleSession: async () => true })
  await texts(service)
  acp.writeElsewhere("elsewhere", "reply")
  await texts(service)
  assert.equal(acp.calls.filter((method) => method === "session/close").length, 0)
})

test("while the other client still holds the Session, nothing is replayed until it lets go", async () => {
  const acp = new TranscriptAcp()
  let otherClientBusy = false
  const service = new AcpService(acp, { nativeActivityReader: async () => acp.journalAt, canUnloadIdleSession: async () => !otherClientBusy })
  await texts(service)
  const loads = () => acp.calls.filter((method) => method === "session/load").length
  const before = loads()

  otherClientBusy = true
  acp.writeElsewhere("still working", "partial")
  await texts(service)
  await texts(service)
  assert.equal(loads(), before, "replaying the adapter's own memory would bring nothing new, at the cost of the whole transcript")

  otherClientBusy = false
  assert.deepEqual(await texts(service), ["first", "one", "still working", "partial"], "the next read after it lets go reopens the Session")
})
