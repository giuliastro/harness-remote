import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { AcpService } from "../src/acp-service.js"

const SESSION = { sessionId: "claude-session", cwd: process.cwd(), title: "Long task" }

const update = (sessionUpdate, extra) => ({
  method: "session/update",
  params: { sessionId: SESSION.sessionId, update: { sessionUpdate, ...extra } }
})

/**
 * Behaves like claude-agent-acp in one process: it replays what it stored on session/load, refuses
 * a prompt for a Session it never opened, and is not restarted by a request once it has exited.
 */
class ClaudeLikeAcp extends EventEmitter {
  sessionCapabilities = {}
  promptCapabilities = {}
  running = false
  open = new Set()
  journal = [
    { role: "user", id: "u1", text: "first" },
    { role: "assistant", id: "msg_1", text: "FINISHED" }
  ]
  loads = 0
  replies = 0

  async start() { this.running = true }
  async listSessions() { return [SESSION] }
  notify() {}

  exit() {
    this.running = false
    this.open.clear()
    this.emit("exit", new Error("ACP adapter exited (1)"))
  }

  async request(method, params) {
    if (!this.running) throw new Error("ACP adapter is not running")
    if (method === "session/load") {
      this.loads += 1
      for (const entry of this.journal) {
        const kind = entry.role === "user" ? "user_message_chunk" : "agent_message_chunk"
        this.emit("notification", update(kind, { messageId: entry.id, content: { type: "text", text: entry.text } }))
      }
      this.open.add(params.sessionId)
      return {}
    }
    if (method === "session/prompt") {
      if (!this.open.has(params.sessionId)) throw new Error("Internal error: Session not found")
      const text = params.prompt.map((part) => part.text).join("")
      const id = `msg_reply_${++this.replies}`
      this.journal.push({ role: "user", id: `u_${id}`, text }, { role: "assistant", id, text: `re: ${text}` })
      this.emit("notification", update("agent_message_chunk", { messageId: id, content: { type: "text", text: `re: ${text}` } }))
      return { stopReason: "end_turn" }
    }
    return {}
  }
}

const transcript = (messages) => messages.map((message) => `${message.info.role}:${message.parts.map((part) => part.text).join("|")}`)

test("a prompt after the adapter exited reopens the Session before it is sent", async () => {
  const acp = new ClaudeLikeAcp()
  await acp.start()
  const service = new AcpService(acp, { recoverMissingSessionOnPrompt: true, replayAuthoritative: true })
  await service.messages(SESSION.sessionId)

  acp.exit()
  await service.promptAndWait(SESSION.sessionId, "next")

  assert.equal(acp.loads, 2)
  assert.deepEqual(transcript(await service.messages(SESSION.sessionId)), [
    "user:first", "assistant:FINISHED", "user:next", "assistant:re: next"
  ])
})

test("a Session the adapter lost keeps the prompt and gets its reply as a message of its own", async () => {
  const acp = new ClaudeLikeAcp()
  await acp.start()
  const service = new AcpService(acp, { recoverMissingSessionOnPrompt: true, replayAuthoritative: true })
  await service.messages(SESSION.sessionId)

  // The adapter forgot the Session without exiting, so only the prompt's refusal reveals it.
  acp.open.clear()
  await service.promptAndWait(SESSION.sessionId, "next")

  assert.equal(acp.loads, 2)
  assert.deepEqual(transcript(await service.messages(SESSION.sessionId)), [
    "user:first", "assistant:FINISHED", "user:next", "assistant:re: next"
  ])
})

test("Stop while a lost Session is reloading does not send the prompt again", async () => {
  const acp = new ClaudeLikeAcp()
  await acp.start()
  const service = new AcpService(acp, { recoverMissingSessionOnPrompt: true, replayAuthoritative: true })
  await service.messages(SESSION.sessionId)

  acp.open.clear()
  const request = acp.request.bind(acp)
  acp.request = async (method, params) => {
    if (method === "session/load") service.abort(SESSION.sessionId)
    return request(method, params)
  }
  await service.prompt(SESSION.sessionId, "next")
  await new Promise((resolve) => setTimeout(resolve, 20))

  assert.equal(acp.loads, 2)
  assert.equal(acp.replies, 0)
  assert.equal((await service.messages(SESSION.sessionId)).at(-1).info.interrupted, true)
})

test("an adapter that dies mid-turn leaves the turn failed, not quietly finished", async () => {
  const acp = new ClaudeLikeAcp()
  await acp.start()
  // The turn hangs until the adapter exits; its journal holds the prompt and nothing after it.
  let rejectPrompt
  const request = acp.request.bind(acp)
  acp.request = async (method, params) => {
    if (method !== "session/prompt") return request(method, params)
    if (!acp.open.has(params.sessionId)) throw new Error("Internal error: Session not found")
    acp.journal.push({ role: "user", id: "u_hang", text: "go" })
    return new Promise((resolve, reject) => { rejectPrompt = reject })
  }
  const service = new AcpService(acp, { recoverMissingSessionOnPrompt: true, replayAuthoritative: true })
  await service.messages(SESSION.sessionId)
  await service.prompt(SESSION.sessionId, "go")
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(service.status(SESSION.sessionId).type, "busy")

  rejectPrompt(new Error("ACP adapter exited (1)"))
  acp.exit()
  await acp.start()
  await new Promise((resolve) => setTimeout(resolve, 50))

  // Reading the Session reloads it from the adapter's replay, which has no record of the failure.
  const messages = await service.messages(SESSION.sessionId)
  assert.equal(service.status(SESSION.sessionId).type, "idle")
  assert.deepEqual(transcript(messages).slice(0, 3), ["user:first", "assistant:FINISHED", "user:go"])
  const failed = messages.at(-1)
  assert.equal(failed.info.role, "assistant")
  assert.match(failed.info.error?.message ?? "", /stopped unexpectedly during this turn \(exit 1\)/)
})

const CLAUDE_OPTIONS = { recoverMissingSessionOnPrompt: true, replayAuthoritative: true, promptSettleMs: 20 }

/** A turn that hangs until the adapter dies, so later prompts queue behind it. */
async function hungTurn(acp = new ClaudeLikeAcp(), options = CLAUDE_OPTIONS) {
  await acp.start()
  const request = acp.request.bind(acp)
  const sent = []
  let rejectPrompt
  acp.request = async (method, params) => {
    if (method !== "session/prompt") return request(method, params)
    sent.push(params.prompt[0].text)
    if (rejectPrompt) return request(method, params)
    acp.journal.push({ role: "user", id: "u_go", text: "go" })
    return new Promise((resolve, reject) => { rejectPrompt = reject })
  }
  const service = new AcpService(acp, options)
  await service.messages(SESSION.sessionId)
  await service.prompt(SESSION.sessionId, "go")
  await new Promise((resolve) => setImmediate(resolve))
  return {
    acp,
    service,
    sent,
    // Same order as AcpClient: pending requests are rejected, then "exit" is emitted.
    crash() {
      rejectPrompt(new Error("ACP adapter exited (1)"))
      acp.exit()
    },
    // The turn fails on its own; the adapter stays up.
    fail() {
      rejectPrompt(new Error("provider overloaded"))
    }
  }
}

/** Replaces one adapter method until the returned function restores it. */
function override(acp, method, replacement) {
  const request = acp.request.bind(acp)
  acp.request = async (name, params) => name === method ? replacement(() => request(name, params)) : request(name, params)
  return () => { acp.request = request }
}

/** Two queued prompts fail because the crashed Session cannot be reopened; afterwards it can be. */
async function failedQueue(options = CLAUDE_OPTIONS) {
  const turn = await hungTurn(new ClaudeLikeAcp(), options)
  await turn.service.prompt(SESSION.sessionId, "next")
  await turn.service.prompt(SESSION.sessionId, "after")
  const reopen = override(turn.acp, "session/load", () => { throw new Error("Sign in required") })
  turn.crash()
  await idle(turn.service)
  reopen()
  return turn
}

const withOptions = async (run) => {
  const result = await run()
  return { ...result, configOptions: [{ id: "model", currentValue: "a", options: [{ value: "a" }] }] }
}

async function idle(service) {
  for (let tries = 0; service.status(SESSION.sessionId).type !== "idle"; tries += 1) {
    assert.ok(tries < 200, "the Session never became idle")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  await new Promise((resolve) => setTimeout(resolve, 40))
}

const outcome = (messages) => messages.map((message) => {
  const text = message.parts.map((part) => part.text).join("|")
  return `${message.info.role}:${text}${message.info.error ? "!" : ""}${message.info.queued ? "?" : ""}`
})

const AFTER_CRASH = ["user:first", "assistant:FINISHED", "user:go", "assistant:!"]

test("queued prompts survive an adapter crash: the Session is reopened and each one runs", async () => {
  const { service, sent, crash } = await hungTurn()
  await service.prompt(SESSION.sessionId, "next")
  await service.prompt(SESSION.sessionId, "after")

  crash()
  // The app re-reads on the failure, which reloads the Session before the queue drains.
  assert.deepEqual(outcome(await service.messages(SESSION.sessionId)), [...AFTER_CRASH, "user:next?", "user:after?"])
  await idle(service)

  assert.deepEqual(sent, ["go", "next", "after"])
  assert.deepEqual(outcome(await service.messages(SESSION.sessionId)), [
    ...AFTER_CRASH, "user:next", "assistant:re: next", "user:after", "assistant:re: after"
  ])
})

test("a queued prompt with a model change keeps every queued row across the reload", async () => {
  const acp = new ClaudeLikeAcp()
  const request = acp.request.bind(acp)
  acp.request = async (method, params) => {
    const result = await request(method, params)
    if (method !== "session/load") return result
    return { configOptions: [{ id: "model", currentValue: "a", options: [{ value: "a" }, { value: "b" }] }] }
  }
  const { service, sent, crash } = await hungTurn(acp)
  await service.prompt(SESSION.sessionId, "next", "b")
  await service.prompt(SESSION.sessionId, "after")

  crash()
  await idle(service)

  assert.deepEqual(sent, ["go", "next", "after"])
  assert.deepEqual(outcome(await service.messages(SESSION.sessionId)), [
    ...AFTER_CRASH, "user:next", "assistant:re: next", "user:after", "assistant:re: after"
  ])
})

test("a journal read after the crash does not let a queued prompt skip reopening the Session", async () => {
  const acp = new ClaudeLikeAcp()
  acp.sessionCapabilities = { resume: {} }
  const request = acp.request.bind(acp)
  acp.request = async (method, params) => {
    if (method !== "session/resume") return request(method, params)
    if (!acp.running) throw new Error("ACP adapter is not running")
    acp.open.add(params.sessionId)
    return {}
  }
  const loader = async () => acp.journal.map((entry, index) => ({
    info: { id: entry.id, role: entry.role, sessionID: SESSION.sessionId, time: { created: index + 1 } },
    parts: [{ id: `${entry.id}:text`, type: "text", text: entry.text }]
  }))
  loader.authoritativeHistory = true
  loader.claimOnLoad = true
  const { service, sent, crash } = await hungTurn(acp, { historyLoader: loader, promptSettleMs: 20 })
  await service.prompt(SESSION.sessionId, "next")

  crash()
  await service.messages(SESSION.sessionId)
  await idle(service)

  assert.deepEqual(sent, ["go", "next"])
  assert.equal(acp.replies, 1)
})

const FAILED = [...AFTER_CRASH, "user:next", "assistant:!", "user:after", "assistant:!"]

test("prompts that failed before reaching the agent stay in place through later reloads", async () => {
  const { acp, service, sent } = await failedQueue()

  assert.deepEqual(sent, ["go"])
  assert.deepEqual(outcome(await service.messages(SESSION.sessionId)), FAILED)

  await service.promptAndWait(SESSION.sessionId, "again")
  const expected = [...FAILED, "user:again", "assistant:re: again"]
  assert.deepEqual(outcome(await service.messages(SESSION.sessionId)), expected)

  acp.exit()
  assert.deepEqual(outcome(await service.messages(SESSION.sessionId)), expected)
  assert.equal(acp.loads, 3)

  // A compacted history no longer holds the prompt they followed: they stay before the newer ones.
  acp.journal = acp.journal.filter((entry) => entry.text !== "go")
  acp.exit()
  assert.deepEqual(outcome(await service.messages(SESSION.sessionId)), [
    "user:first", "assistant:FINISHED", ...expected.slice(AFTER_CRASH.length)
  ])
})

test("a prompt the adapter was not running to receive is kept", async () => {
  const acp = new ClaudeLikeAcp()
  await acp.start()
  const service = new AcpService(acp, CLAUDE_OPTIONS)
  await service.messages(SESSION.sessionId)

  // Dead before the bridge heard of it, so nothing reopens the Session first.
  acp.running = false
  await service.prompt(SESSION.sessionId, "next")
  await idle(service)
  acp.exit()

  assert.deepEqual(outcome(await service.messages(SESSION.sessionId)), [
    "user:first", "assistant:FINISHED", "user:next", "assistant:!"
  ])
})

test("failed prompts outlive a bridge restart, and deleting the Session erases them", async () => {
  const snapshotDirectory = await mkdtemp(path.join(os.tmpdir(), "hr-undelivered-"))
  const options = { ...CLAUDE_OPTIONS, snapshotDirectory }
  try {
    const { acp, service } = await failedQueue(options)
    await service.flushSnapshots()
    const fresh = new ClaudeLikeAcp()
    fresh.journal = acp.journal
    const restarted = new AcpService(fresh, options)

    // The turn that was running had reached the agent, so only its own replay speaks for it.
    assert.deepEqual(outcome(await restarted.messages(SESSION.sessionId)).slice(3), FAILED.slice(3))

    await restarted.deleteSession(SESSION.sessionId)
    await restarted.flushSnapshots()
    const index = JSON.parse(await readFile(path.join(snapshotDirectory, "undelivered-prompts.json"), "utf8"))
    assert.deepEqual(index.sessions, {})
  } finally {
    await rm(snapshotDirectory, { recursive: true, force: true })
  }
})

test("journal reads and pages keep failed prompts and the journal's model", async () => {
  const acp = new ClaudeLikeAcp()
  acp.sessionCapabilities = { resume: {} }
  let locked = false
  override(acp, "session/resume", () => {
    if (locked) throw new Error("Sign in required")
    acp.open.add(SESSION.sessionId)
    return {}
  })
  const loader = async () => acp.journal.map((entry, index) => ({
    info: { id: entry.id, role: entry.role, sessionID: SESSION.sessionId, time: { created: index + 1 } },
    parts: [{ id: `${entry.id}:text`, type: "text", text: entry.text }]
  }))
  loader.authoritativeHistory = true
  loader.claimOnLoad = true
  const model = { providerID: "p", modelID: "m" }
  loader.page = async () => ({ messages: await loader(), before: null, hasMore: false, model })
  const { service, crash } = await hungTurn(acp, { historyLoader: loader, promptSettleMs: 20 })
  await service.prompt(SESSION.sessionId, "next")

  locked = true
  crash()
  await idle(service)

  const expected = [...AFTER_CRASH, "user:next", "assistant:!"]
  assert.deepEqual(outcome(await service.messages(SESSION.sessionId)), expected)
  const page = await service.messagePage(SESSION.sessionId, { limit: 2 })
  assert.deepEqual(outcome(page.messages), expected.slice(-2))
  assert.deepEqual(page.model, model)
  const older = await service.messagePage(SESSION.sessionId, { before: page.before })
  assert.deepEqual(outcome(older.messages), expected.slice(0, -2))
})

test("a prompt that fails while a reload is in flight is kept", async () => {
  const acp = new ClaudeLikeAcp()
  override(acp, "session/load", withOptions)
  const { service, fail } = await hungTurn(acp)
  await service.prompt(SESSION.sessionId, "next", "missing")
  let release
  const gate = new Promise((resolve) => { release = resolve })
  override(acp, "session/load", async (run) => {
    const result = await run()
    await gate
    return result
  })

  const reloading = service.commands(SESSION.sessionId)
  await new Promise((resolve) => setImmediate(resolve))
  fail()
  await new Promise((resolve) => setTimeout(resolve, 60))
  release()
  await reloading
  await idle(service)

  acp.exit()
  assert.deepEqual(outcome(await service.messages(SESSION.sessionId)).slice(-2), ["user:next", "assistant:!"])
})

test("a refused prompt is kept when its lost Session cannot be reopened", async () => {
  const acp = new ClaudeLikeAcp()
  await acp.start()
  const service = new AcpService(acp, CLAUDE_OPTIONS)
  await service.messages(SESSION.sessionId)
  acp.open.clear()
  const reopen = override(acp, "session/load", () => { throw new Error("Sign in required") })

  await service.prompt(SESSION.sessionId, "next")
  await idle(service)
  reopen()
  acp.exit()

  assert.deepEqual(outcome(await service.messages(SESSION.sessionId)), [
    "user:first", "assistant:FINISHED", "user:next", "assistant:!"
  ])
})

test("Stop or unqueue while the Session is reopened for a queued prompt never sends it", async () => {
  for (const withdraw of ["abort", "unqueue"]) {
    const { acp, service, sent, crash } = await hungTurn()
    const { messageID } = await service.prompt(SESSION.sessionId, "next")
    if (withdraw === "unqueue") await service.prompt(SESSION.sessionId, "after")
    const request = acp.request.bind(acp)
    acp.request = async (method, params) => {
      if (method === "session/load") service[withdraw](SESSION.sessionId, messageID)
      return request(method, params)
    }

    crash()
    await idle(service)

    assert.deepEqual(sent, withdraw === "abort" ? ["go"] : ["go", "after"], withdraw)
    assert.ok(!outcome(await service.messages(SESSION.sessionId)).some((row) => row.startsWith("user:next")), withdraw)
  }
})

test("Stop works on a queued prompt while the adapter is still down", async () => {
  const { acp, service, sent, crash } = await hungTurn()
  await service.prompt(SESSION.sessionId, "next")
  acp.notify = () => { if (!acp.running) throw new Error("ACP adapter is not running") }

  crash()
  service.abort(SESSION.sessionId)
  await idle(service)

  assert.deepEqual(sent, ["go"])
  assert.ok(!outcome(await service.messages(SESSION.sessionId)).some((row) => row.startsWith("user:next")))
})

test("reloading a lost Session keeps the running prompt above the queued ones", async () => {
  const acp = new ClaudeLikeAcp()
  await acp.start()
  const request = acp.request.bind(acp)
  let refuse
  acp.request = async (method, params) => {
    if (method !== "session/prompt" || refuse) return request(method, params)
    return new Promise((resolve, reject) => { refuse = reject })
  }
  const service = new AcpService(acp, CLAUDE_OPTIONS)
  await service.messages(SESSION.sessionId)
  await service.prompt(SESSION.sessionId, "go")
  await service.prompt(SESSION.sessionId, "next")

  refuse(new Error("Internal error: Session not found"))
  await idle(service)

  assert.deepEqual(outcome(await service.messages(SESSION.sessionId)), [
    "user:first", "assistant:FINISHED", "user:go", "assistant:re: go", "user:next", "assistant:re: next"
  ])
})
