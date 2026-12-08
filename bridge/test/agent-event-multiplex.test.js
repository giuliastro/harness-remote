import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import test from "node:test"
import { serveAgentEventMultiplex } from "../src/agent-event-multiplex.js"
import { MAX_SSE_HARD_BUFFERED_BYTES } from "../src/http-policy.js"

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function mockStream({ writableLength = 0 } = {}) {
  const request = new EventEmitter()
  const response = new EventEmitter()
  response.destroyed = false
  response.writableEnded = false
  response.writableLength = writableLength
  response.chunks = []
  response.writeHead = () => {}
  response.write = (chunk) => {
    response.chunks.push(String(chunk))
    return true
  }
  response.destroy = () => {
    if (response.destroyed) return
    response.destroyed = true
    response.emit("close")
  }
  return { request, response }
}

test("destroys a multiplex client that stops draining instead of buffering the stream in memory", async () => {
  const { request, response } = mockStream({ writableLength: MAX_SSE_HARD_BUFFERED_BYTES + 1 })
  const close = serveAgentEventMultiplex({
    request,
    response,
    agentIDs: [],
    upstream: { host: "127.0.0.1", port: 4097 },
    heartbeatMs: 10
  })
  try {
    await wait(50)
    assert.equal(response.destroyed, true, "the overloaded client socket is destroyed so its queued bytes are dropped")
  } finally {
    close()
  }
})

test("a draining multiplex client receives heartbeats and is left alone", async () => {
  const { request, response } = mockStream()
  const close = serveAgentEventMultiplex({
    request,
    response,
    agentIDs: [],
    upstream: { host: "127.0.0.1", port: 4097 },
    heartbeatMs: 10
  })
  try {
    await wait(50)
    assert.equal(response.destroyed, false)
    assert.ok(response.chunks.some((chunk) => chunk.includes(": daemon ping")), "heartbeats keep flowing")
    close()
    const count = response.chunks.length
    await wait(30)
    assert.equal(response.chunks.length, count, "close stops the heartbeat")
  } finally {
    close()
  }
})
