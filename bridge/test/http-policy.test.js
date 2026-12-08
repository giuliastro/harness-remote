import assert from "node:assert/strict"
import test from "node:test"
import { parseConfig } from "../src/config.js"
import { MAX_SSE_BUFFERED_BYTES, MAX_SSE_HARD_BUFFERED_BYTES, SSE_STALL_MS, allowedOrigin, applyCorsHeaders, matchesCredentials, normalizeCorsOrigin, writeSSEChunk } from "../src/http-policy.js"

function request(origin, extraHeaders = {}) {
  return { headers: { origin, ...extraHeaders } }
}

function response() {
  const headers = new Map()
  return {
    headers,
    setHeader(name, value) { headers.set(name, value) }
  }
}

test("normalizes a browser-copied trailing slash in a CORS origin", () => {
  assert.equal(normalizeCorsOrigin(" http://localhost:5173/ "), "http://localhost:5173")
  assert.equal(
    allowedOrigin(request("http://localhost:5173"), parseConfig(["--cors", "http://localhost:5173/"], {})),
    "http://localhost:5173"
  )
})

test("emits credentialed CORS headers for a normalized origin", () => {
  const result = response()
  applyCorsHeaders(request("http://localhost:5173"), result, { corsOrigins: ["http://localhost:5173/"] })
  assert.equal(result.headers.get("Access-Control-Allow-Origin"), "http://localhost:5173")
  assert.equal(result.headers.get("Access-Control-Allow-Credentials"), "true")
})

const noAuth = { username: "", password: "", corsOrigins: [] }
const basicAuth = { username: "omp", password: "secret", corsOrigins: [] }
const basic = (value) => `Basic ${Buffer.from(value).toString("base64")}`

test("unauthenticated loopback mode accepts local callers", () => {
  for (const host of ["127.0.0.1:4097", "localhost:4097", "LOCALHOST:4097", "[::1]:4097", "127.0.0.1"]) {
    assert.equal(matchesCredentials({ headers: { host } }, noAuth), true, host)
  }
  // No Origin from native/non-browser clients, loopback Origin from a local dev page.
  assert.equal(matchesCredentials({ headers: { host: "127.0.0.1:4097", origin: "http://localhost:5173" } }, noAuth), true)
  assert.equal(matchesCredentials({ headers: { host: "127.0.0.1:4097", origin: "http://127.0.0.1:5173" } }, noAuth), true)
})

test("unauthenticated loopback mode rejects DNS-rebinding and cross-origin pages", () => {
  for (const host of ["evil.example:4097", "localhost.evil.example:4097", "127.0.0.1.evil.example:4097", "127.0.0.1@evil.example:4097", ""]) {
    assert.equal(matchesCredentials({ headers: { host } }, noAuth), false, host)
  }
  assert.equal(matchesCredentials({ headers: {} }, noAuth), false, "a missing Host is not a loopback caller")
  // Same-origin after a rebind: the Origin matches the rebound name, the Host gives it away.
  assert.equal(matchesCredentials({ headers: { host: "evil.example:4097", origin: "http://evil.example:4097" } }, noAuth), false)
  // Direct cross-origin call to the loopback address: Host looks local, Origin does not.
  assert.equal(matchesCredentials({ headers: { host: "127.0.0.1:4097", origin: "https://evil.example" } }, noAuth), false)
  assert.equal(matchesCredentials({ headers: { host: "127.0.0.1:4097", origin: "null" } }, noAuth), false)
})

test("unauthenticated loopback mode keeps an explicitly trusted --cors origin working", () => {
  const config = { ...noAuth, corsOrigins: ["https://app.example"] }
  assert.equal(matchesCredentials({ headers: { host: "127.0.0.1:4097", origin: "https://app.example" } }, config), true)
  assert.equal(matchesCredentials({ headers: { host: "127.0.0.1:4097", origin: "https://evil.example" } }, config), false)
})

test("authenticated mode is unaffected by Host or Origin", () => {
  const headers = { host: "192.168.1.64:4097", origin: "https://evil.example", authorization: basic("omp:secret") }
  assert.equal(matchesCredentials({ headers }, basicAuth), true)
  assert.equal(matchesCredentials({ headers: { authorization: basic("omp:secret") } }, basicAuth), true)
  assert.equal(matchesCredentials({ headers: { host: "127.0.0.1:4097", authorization: basic("omp:wrong") } }, basicAuth), false)
})

function sseResponse({ writableLength = 0, writeError } = {}) {
  return {
    destroyed: false,
    writableEnded: false,
    writableLength,
    chunks: [],
    destroyCalls: 0,
    write(chunk) {
      if (writeError) throw writeError
      this.chunks.push(String(chunk))
      return true
    },
    destroy() {
      this.destroyCalls += 1
      this.destroyed = true
    }
  }
}

test("writes SSE chunks to a draining client without touching its socket", () => {
  const response = sseResponse()
  assert.equal(writeSSEChunk(response, ": ping\n\n"), true)
  assert.deepEqual(response.chunks, [": ping\n\n"])
  assert.equal(response.destroyCalls, 0)
})

test("a backlog over the soft bound only starts a clock: a slow client that is still draining keeps its stream", () => {
  const response = sseResponse({ writableLength: MAX_SSE_BUFFERED_BYTES + 1 })
  assert.equal(writeSSEChunk(response, "a", { now: 1_000 }), true)
  assert.equal(writeSSEChunk(response, "b", { now: 1_000 + SSE_STALL_MS - 1 }), true)
  assert.equal(response.destroyCalls, 0)
  assert.deepEqual(response.chunks, ["a", "b"])
})

test("destroys an SSE client whose backlog stays over the soft bound for the stall window, so a sleeping phone cannot buffer a whole turn", () => {
  const response = sseResponse({ writableLength: MAX_SSE_BUFFERED_BYTES + 1 })
  assert.equal(writeSSEChunk(response, "a", { now: 1_000 }), true)
  assert.equal(writeSSEChunk(response, "event: message.updated\n\n", { now: 1_000 + SSE_STALL_MS }), false)
  assert.equal(response.destroyCalls, 1)
  assert.deepEqual(response.chunks, ["a"], "nothing more is queued behind the stalled backlog")
})

test("falling back under the soft bound restarts the stall clock", () => {
  const response = sseResponse({ writableLength: MAX_SSE_BUFFERED_BYTES + 1 })
  assert.equal(writeSSEChunk(response, "a", { now: 0 }), true)
  response.writableLength = 10
  assert.equal(writeSSEChunk(response, "b", { now: SSE_STALL_MS - 10 }), true)
  response.writableLength = MAX_SSE_BUFFERED_BYTES + 1
  assert.equal(writeSSEChunk(response, "c", { now: SSE_STALL_MS }), true, "a new stall starts its own window")
  assert.equal(response.destroyCalls, 0)
})

test("a drain event restarts the stall clock even if the next write finds a new backlog", () => {
  const response = sseResponse({ writableLength: MAX_SSE_BUFFERED_BYTES + 1 })
  const listeners = {}
  response.once = (name, listener) => { listeners[name] = listener }
  assert.equal(writeSSEChunk(response, "a", { now: 0 }), true)
  listeners.drain()
  assert.equal(writeSSEChunk(response, "b", { now: SSE_STALL_MS + 5 }), true)
  assert.equal(response.destroyCalls, 0)
})

test("destroys at once past the hard backlog ceiling, whatever the clock says", () => {
  const response = sseResponse({ writableLength: MAX_SSE_HARD_BUFFERED_BYTES + 1 })
  assert.equal(writeSSEChunk(response, "event: message.updated\n\n", { now: 0 }), false)
  assert.equal(response.destroyCalls, 1)
  assert.deepEqual(response.chunks, [])
})

test("one event larger than the bound does not destroy a client that was draining when it arrived", () => {
  const response = sseResponse()
  const write = response.write.bind(response)
  // Model a real stream: the write lands in the buffer synchronously, so after the write the
  // queued length includes this (oversized) chunk itself.
  response.write = (chunk) => {
    const written = write(chunk)
    response.writableLength = Buffer.byteLength(String(chunk))
    return written
  }
  const bigEvent = "x".repeat(MAX_SSE_BUFFERED_BYTES + 1)
  assert.equal(writeSSEChunk(response, bigEvent), true)
  assert.equal(response.destroyCalls, 0)
  assert.deepEqual(response.chunks, [bigEvent])
})

test("treats a missing writableLength (test doubles) as drained, not overloaded", () => {
  const response = sseResponse()
  delete response.writableLength
  assert.equal(writeSSEChunk(response, ": ping\n\n"), true)
  assert.equal(response.destroyCalls, 0)
})

test("skips a destroyed SSE response without writing", () => {
  const response = sseResponse()
  response.destroyed = true
  assert.equal(writeSSEChunk(response, ": ping\n\n"), false)
  assert.deepEqual(response.chunks, [])
  assert.equal(response.destroyCalls, 0)
})

test("contains a throwing SSE write by destroying that client instead of propagating into the publisher", () => {
  const response = sseResponse({ writeError: new Error("socket gone") })
  assert.equal(writeSSEChunk(response, ": ping\n\n"), false)
  assert.equal(response.destroyCalls, 1)
})

test("does not turn a path into an allowed origin", () => {
  assert.equal(
    allowedOrigin(request("http://localhost:5173"), { corsOrigins: ["http://localhost:5173/app/"] }),
    undefined
  )
})
