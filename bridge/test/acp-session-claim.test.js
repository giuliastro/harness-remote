import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { AcpService } from "../src/acp-service.js"

class FakeAcp extends EventEmitter {
  constructor() {
    super()
    this.requests = []
    this.notifications = []
    this.failLoads = 0
    this.promptCapabilities = { image: false }
  }

  async start() {}

  async listSessions() {
    return [{
      sessionId: "native-1",
      cwd: "/repo",
      title: "Native Session",
      updatedAt: "2026-08-24T10:00:00.000Z"
    }]
  }

  async request(method, params) {
    this.requests.push([method, params])
    if (method === "session/load") {
      if (this.failLoads > 0) {
        this.failLoads -= 1
        throw new Error("session is already active in another writer")
      }
      return {
        configOptions: [{
          id: "model",
          currentValue: "model-a",
          options: [{ value: "model-a", name: "Model A" }]
        }]
      }
    }
    return {}
  }

  notify(method, params) {
    this.notifications.push([method, params])
  }
}

function persistedAssistantMessage() {
  return {
    info: {
      id: "persisted-assistant",
      role: "assistant",
      sessionID: "native-1",
      time: { created: 1 }
    },
    parts: [{ id: "persisted-text", type: "text", text: "Existing native history" }]
  }
}

function journalLoader() {
  const loader = async () => [persistedAssistantMessage()]
  loader.claimOnLoad = false
  return loader
}

function loadRequests(acp) {
  return acp.requests.filter(([method]) => method === "session/load")
}

test("journal observation stays read-only until explicit claim, then prompt reuses the acquired writer", async () => {
  const acp = new FakeAcp()
  const service = new AcpService(acp, { historyLoader: journalLoader() })

  const observed = await service.messages("native-1")
  assert.equal(observed.length, 1)
  assert.equal(loadRequests(acp).length, 0, "reading native journal history must not acquire the ACP writer")
  assert.equal((await service.listSessions())[0].external, true)

  assert.equal(await service.claimSession("native-1"), true)
  assert.equal(loadRequests(acp).length, 1)
  assert.equal((await service.listSessions())[0].external, undefined)

  assert.equal(await service.claimSession("native-1"), true)
  assert.equal(loadRequests(acp).length, 1, "repeated explicit claim must be idempotent")

  await service.prompt("native-1", "Continue in this exact Session")
  assert.equal(loadRequests(acp).length, 1, "the first prompt after claim must not acquire the writer again")
  assert.equal(acp.requests.filter(([method]) => method === "session/prompt").length, 1)
})

test("failed writer acquisition does not leave phantom ownership and can be retried", async () => {
  const acp = new FakeAcp()
  acp.failLoads = 1
  const service = new AcpService(acp, { historyLoader: journalLoader() })

  await service.messages("native-1")
  await assert.rejects(
    () => service.claimSession("native-1"),
    /active in another writer/
  )
  assert.equal(loadRequests(acp).length, 1)
  assert.equal((await service.listSessions())[0].external, true)
  assert.throws(() => service.abort("native-1"), /not active in the app/)

  assert.equal(await service.claimSession("native-1"), true)
  assert.equal(loadRequests(acp).length, 2)
  assert.doesNotThrow(() => service.abort("native-1"))
  assert.deepEqual(acp.notifications.at(-1), ["session/cancel", { sessionId: "native-1" }])
})

test("compatibility adoption never substitutes for a real Session-first writer claim", async () => {
  const acp = new FakeAcp()
  const service = new AcpService(acp, { historyLoader: journalLoader() })

  assert.equal(await service.adoptTaskSession("native-1"), true)
  assert.equal(loadRequests(acp).length, 0)

  assert.equal(await service.claimSession("native-1"), true)
  assert.equal(loadRequests(acp).length, 1, "an adopted Task session must still perform native session/load when explicitly claimed")
})

test("an ACP Session already opened successfully by this daemon can be claimed without a second load", async () => {
  const acp = new FakeAcp()
  const service = new AcpService(acp)

  await service.messages("native-1")
  assert.equal(loadRequests(acp).length, 1)
  assert.equal(await service.claimSession("native-1"), true)
  assert.equal(loadRequests(acp).length, 1)
})

test("an existing PI-style authoritative journal resumes without the adapter's failing replay", async () => {
  const acp = new FakeAcp()
  acp.sessionCapabilities = { resume: {} }
  const request = acp.request.bind(acp)
  acp.request = async (method, params) => {
    if (method === "session/load") throw new Error("Internal error: internal error")
    if (method === "session/resume") {
      acp.requests.push([method, params])
      return { configOptions: [] }
    }
    return request(method, params)
  }
  const loader = journalLoader()
  loader.authoritativeHistory = true
  loader.claimOnLoad = true
  const service = new AcpService(acp, { historyLoader: loader })

  assert.equal((await service.messages("native-1"))[0].info.id, "persisted-assistant")
  assert.deepEqual(acp.requests, [], "reading the journal does not open the ACP Session")
  await service.prompt("native-1", "Continue from PI")
  assert.equal(acp.requests.filter(([method]) => method === "session/resume").length, 1)
  assert.equal(loadRequests(acp).length, 0)
  assert.equal(acp.requests.filter(([method]) => method === "session/prompt").length, 1)
  assert.equal((await service.listSessions())[0].external, undefined)
})

test("a deleted authoritative-journal Session can no longer be read, even after a restart", async () => {
  const snapshotDirectory = await mkdtemp(path.join(tmpdir(), "harness-remote-deleted-read-"))
  try {
    const makeService = () => {
      const loader = journalLoader()
      loader.authoritativeHistory = true
      loader.page = async () => ({ messages: [persistedAssistantMessage()], before: null, hasMore: false })
      return new AcpService(new FakeAcp(), { historyLoader: loader, snapshotDirectory })
    }
    const service = makeService()
    assert.equal((await service.messages("native-1")).length, 1)
    assert.equal((await service.messagePage("native-1")).messages.length, 1)
    await service.deleteSession("native-1")
    await service.flushSnapshots()

    for (const reader of [service, makeService()]) {
      await assert.rejects(() => reader.messages("native-1"), /Harness session not found/)
      await assert.rejects(() => reader.messagePage("native-1"), /Harness session not found/)
    }
  } finally {
    await rm(snapshotDirectory, { recursive: true, force: true })
  }
})

test("a Session deleted only in its legacy snapshot is unreadable from the first read after a restart", async () => {
  const snapshotDirectory = await mkdtemp(path.join(tmpdir(), "harness-remote-legacy-deleted-read-"))
  try {
    // A pre-index release wrote no deleted-sessions.json; the tombstone lives only in the snapshot.
    await writeFile(path.join(snapshotDirectory, `${Buffer.from("native-1").toString("base64url")}.json`), JSON.stringify({
      version: 1, messages: [], todos: [], title: "Deleted earlier", deleted: true
    }))
    const reader = () => {
      const loader = journalLoader()
      loader.authoritativeHistory = true
      loader.page = async () => ({ messages: [persistedAssistantMessage()], before: null, hasMore: false })
      return new AcpService(new FakeAcp(), { historyLoader: loader, snapshotDirectory })
    }
    await assert.rejects(() => reader().messages("native-1"), /Harness session not found/)
    await assert.rejects(() => reader().messagePage("native-1"), /Harness session not found/)
  } finally {
    await rm(snapshotDirectory, { recursive: true, force: true })
  }
})

test("claim refuses a native Session that no longer exists", async () => {
  const acp = new FakeAcp()
  acp.listSessions = async () => []
  const service = new AcpService(acp)
  await assert.rejects(() => service.claimSession("missing"), /Harness session not found/)
  assert.equal(loadRequests(acp).length, 0)
})
