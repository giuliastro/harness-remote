import assert from "node:assert/strict"
import http from "node:http"
import test from "node:test"
import { createAgentModelServer } from "../src/agent-model-server.js"

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  return `http://127.0.0.1:${address.port}`
}
function close(server) { return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())) }
function config() { return { username: "harness", password: "secret", corsOrigins: [] } }
function auth() { return { Authorization: `Basic ${Buffer.from("harness:secret").toString("base64")}` } }

test("GET agent models returns daemon refresh result", async () => {
  const calls = []
  const daemon = {
    async listModels(agentID, options) {
      calls.push({ agentID, options })
      return { models: [{ providerID: "openai", providerName: "OpenAI", modelID: "gpt-x", modelName: "GPT X", isDefault: true }], stale: false, refreshedAt: "2026-08-14T20:00:00.000Z" }
    }
  }
  const innerServer = http.createServer((_request, response) => { response.writeHead(500); response.end("should not be reached") })
  const server = createAgentModelServer({ innerServer, config: config(), daemon })
  const base = await listen(server)
  try {
    const response = await fetch(`${base}/v1/agents/pi/models`, { headers: auth() })
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.deepEqual(body.models.map((model) => model.modelID), ["gpt-x"])
    assert.deepEqual(calls, [{ agentID: "pi", options: { allowStale: true, refresh: false } }])
  } finally { await close(server) }
})

test("cold ACP catalog returns loading without waiting for discovery to settle", { timeout: 10_000 }, async () => {
  let release
  let discoverySettled = false
  const pending = new Promise((resolve) => {
    release = (value) => {
      discoverySettled = true
      resolve(value)
    }
  })
  let calls = 0
  const daemon = {
    listModels() {
      calls += 1
      return pending
    },
    modelDiagnostics() {
      return { source: "acp-config-options", inFlight: true, refreshedAt: null, lastError: null }
    }
  }
  const innerServer = http.createServer((_request, response) => { response.writeHead(500); response.end("should not be reached") })
  const server = createAgentModelServer({ innerServer, config: config(), daemon })
  const base = await listen(server)
  try {
    const response = await fetch(`${base}/v1/agents/pi/models?waitMs=15`, { headers: auth() })
    assert.equal(response.status, 202)
    // The response itself proves the bounded wait won the race: this test deliberately does not
    // settle model discovery until cleanup. Avoid asserting scheduler wall time here; a loaded CI
    // runner may pause the process for seconds without changing the server's contract.
    assert.equal(discoverySettled, false)
    assert.equal(response.headers.get("retry-after"), "1")
    const body = await response.json()
    assert.equal(body.loading, true)
    assert.equal(body.source, "acp-config-options")
    assert.equal(calls, 1)
  } finally {
    release({ models: [], stale: false, refreshedAt: null })
    await close(server)
  }
})

test("model read with waitMs=0 does not leave a failed discovery unhandled", async () => {
  let fail
  const daemon = {
    listModels() { return new Promise((_resolve, reject) => { fail = reject }) }
  }
  const innerServer = http.createServer((_request, response) => { response.writeHead(500); response.end("should not be reached") })
  const server = createAgentModelServer({ innerServer, config: config(), daemon })
  const base = await listen(server)
  try {
    const response = await fetch(`${base}/v1/agents/codex/models?waitMs=0`, { headers: auth() })
    assert.equal(response.status, 202)
    fail(new Error("Authentication required"))
    await new Promise((resolve) => setImmediate(resolve))
  } finally { await close(server) }
})