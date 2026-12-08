import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import test from "node:test"
import { ManagedEventFanout } from "../src/managed-event-fanout.js"

function mockClient() {
  const request = new EventEmitter()
  const response = new EventEmitter()
  response.destroyed = false
  response.writableEnded = false
  response.chunks = []
  response.writeHead = () => {}
  response.write = (chunk) => {
    response.chunks.push(String(chunk))
    return true
  }
  response.destroy = () => {
    response.destroyed = true
  }
  return { request, response }
}

function mockUpstream() {
  const calls = []
  const requestImpl = (_options, onResponse) => {
    const request = new EventEmitter()
    request.destroyed = false
    request.end = () => {}
    request.destroy = () => {
      request.destroyed = true
    }
    const response = new EventEmitter()
    response.statusCode = 200
    response.destroy = () => {}
    calls.push({ request, response, onResponse })
    return request
  }
  return { calls, requestImpl }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate() && Date.now() < deadline) await wait(5)
  assert.ok(predicate())
}

test("a reconnect inside the idle grace reuses the upstream, and the fanout closes once the grace expires with no clients", async () => {
  const { calls, requestImpl } = mockUpstream()
  let idleCloses = 0
  const fanout = new ManagedEventFanout({
    host: {},
    path: "/global/event",
    requestImpl,
    heartbeatMs: 60_000,
    idleCloseMs: 30,
    onIdleClose: () => {
      idleCloses += 1
    }
  })
  try {
    const first = mockClient()
    const removeFirst = fanout.subscribe(first.request, first.response)
    await tick()
    assert.equal(calls.length, 1)
    calls[0].onResponse(calls[0].response)
    calls[0].response.emit("data", "event: message.updated\n\n")
    assert.ok(first.response.chunks.some((chunk) => chunk.includes("message.updated")))

    const extra = mockClient()
    const removeExtra = fanout.subscribe(extra.request, extra.response)
    removeFirst()
    await wait(40)
    assert.equal(fanout.closed, false, "one client leaving while another remains starts no idle close")
    assert.equal(fanout.diagnostics().idleCloseScheduled, false)
    assert.equal(fanout.diagnostics().downstreamClients, 1)
    removeExtra()
    assert.equal(fanout.closed, false, "the grace period keeps the fanout open for a brief reconnect")
    assert.equal(fanout.diagnostics().idleCloseScheduled, true)

    const second = mockClient()
    const removeSecond = fanout.subscribe(second.request, second.response)
    await wait(60)
    assert.equal(fanout.closed, false, "resubscribing cancels the pending idle close")
    assert.equal(idleCloses, 0)
    assert.equal(calls.length, 1, "the reconnect reuses the same upstream subscription")
    assert.equal(calls[0].request.destroyed, false)

    removeSecond()
    await waitFor(() => fanout.closed)
    assert.equal(idleCloses, 1)
    assert.equal(calls[0].request.destroyed, true, "idle close releases the upstream connection")
    assert.equal(fanout.diagnostics().idleCloseScheduled, false)
    const late = mockClient()
    assert.throws(() => fanout.subscribe(late.request, late.response), /closed/)
  } finally {
    fanout.close()
  }
})

test("an upstream ending with no clients schedules no reconnect until a client subscribes", async () => {
  const { calls, requestImpl } = mockUpstream()
  const fanout = new ManagedEventFanout({
    host: {},
    path: "/global/event",
    requestImpl,
    heartbeatMs: 60_000,
    idleCloseMs: 60_000
  })
  try {
    const first = mockClient()
    const removeFirst = fanout.subscribe(first.request, first.response)
    await tick()
    assert.equal(calls.length, 1)
    calls[0].onResponse(calls[0].response)

    removeFirst()
    calls[0].response.emit("end")
    await wait(30)
    assert.equal(calls.length, 1, "no upstream attempt is made for nobody")
    assert.equal(fanout.diagnostics().reconnectScheduled, false)

    const second = mockClient()
    fanout.subscribe(second.request, second.response)
    await tick()
    assert.equal(calls.length, 2, "the next client re-establishes the upstream")
  } finally {
    fanout.close()
  }
})
