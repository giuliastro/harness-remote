import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import test from "node:test"
import { AcpService } from "../src/acp-service.js"

// session/prompt stays open until the test finishes it, so the turn is controllable.
class HangingPromptAcp extends EventEmitter {
  promptCapabilities = {}
  finishers = []

  async start() {}

  async listSessions() {
    return [{ sessionId: "session-1", cwd: process.cwd(), title: "t", updatedAt: "2026-08-20T08:00:00.000Z" }]
  }

  async request(method) {
    if (method === "session/new") return { sessionId: "session-1", configOptions: [] }
    if (method === "session/prompt") return new Promise((resolve) => this.finishers.push(() => resolve({ stopReason: "end_turn" })))
    return {}
  }

  notify() {}
}

async function setup() {
  const acp = new HangingPromptAcp()
  const service = new AcpService(acp)
  const session = await service.createSession({ directory: process.cwd(), title: "t" })
  return { acp, service, id: session.id }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 20))

test("promptAndWait rejects when its session is deleted mid-turn", async () => {
  const { service, id } = await setup()
  const waiting = service.promptAndWait(id, "run")
  await tick()
  await service.deleteSession(id)
  await assert.rejects(waiting, /deleted/)
})

test("promptAndWait rejects when Stop discards its queued prompt", async () => {
  const { service, id } = await setup()
  await service.prompt(id, "first")
  const waiting = service.promptAndWait(id, "queued")
  await tick()
  service.abort(id)
  await assert.rejects(waiting, /cancelled before it ran/)
})

test("promptAndWait rejects when its queued prompt is unqueued", async () => {
  const { acp, service, id } = await setup()
  await service.prompt(id, "first")
  const waiting = service.promptAndWait(id, "queued")
  await tick()
  const queued = (await service.messages(id)).find((message) => message.info.queued)
  assert.ok(service.unqueue(id, queued.info.id))
  acp.finishers.shift()()
  await assert.rejects(waiting, /cancelled before it ran/)
})

test("promptAndWait still resolves when its prompt runs to completion", async () => {
  const { acp, service, id } = await setup()
  const waiting = service.promptAndWait(id, "run")
  await tick()
  acp.finishers.shift()()
  await waiting
})
