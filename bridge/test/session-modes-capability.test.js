import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import test from "node:test"
import { harnessProfile } from "../src/harness-profiles.js"
import { createBridgeServer } from "../src/server.js"

// pi-acp 0.x crashes in its replay when some Sessions are reopened over ACP ("replayEntry is not a
// function"); this fake fails every session/load the same way to prove the bridge never asks.
class PiLikeAcp extends EventEmitter {
  agentInfo = { version: "test" }
  loads = 0
  permissionModes = new Map()
  async start() {}
  async listSessions() {
    return [{ sessionId: "pi-session", title: "PI", cwd: process.cwd(), updatedAt: "2026-11-28T00:00:00.000Z" }]
  }
  async request(method) {
    if (method === "session/load" || method === "session/resume") {
      this.loads += 1
      throw new Error("Internal error: internal error")
    }
    return {}
  }
  setPermissionMode(sessionID, mode) {
    this.permissionModes.set(sessionID, mode)
  }
  notify() {}
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`))
  })
}

function close(server) {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
}

test("PI declares permission modes", () => {
  assert.equal(harnessProfile("pi").capabilities.sessionModes, true)
  assert.equal(harnessProfile("claude").capabilities.sessionModes, true)
})

test("PI offers ask and auto without reopening the Session and applies each choice to that Session", async () => {
  const acp = new PiLikeAcp()
  const config = { backend: "pi", username: "", password: "", corsOrigins: [], roots: [process.cwd()] }
  const server = createBridgeServer({ config, acp })
  const base = await listen(server)
  try {
    const opened = await fetch(`${base}/session/pi-session/mode?load=1`)
    assert.equal(opened.status, 200)
    assert.deepEqual(await opened.json(), {
      loaded: true,
      currentModeId: "auto",
      modes: [
        { id: "ask", name: "Ask", description: "Ask before each ACP tool request" },
        { id: "auto", name: "Auto approve", description: "Approve ACP tool requests automatically", unrestricted: true }
      ]
    })
    assert.equal(acp.loads, 0, "opening the PI mode picker must not reopen the ACP Session")

    const invalid = await fetch(`${base}/session/pi-session/mode`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ modeId: "plan" })
    })
    assert.equal(invalid.ok, false)
    assert.match((await invalid.json()).error, /mode is not available: plan/i)
    assert.equal(acp.permissionModes.has("pi-session"), false)

    for (const [modeId, permissionMode] of [["ask", "prompt"], ["auto", "allow"], ["ask", "prompt"]]) {
      const changed = await fetch(`${base}/session/pi-session/mode`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ modeId })
      })
      assert.equal(changed.status, 200)
      assert.equal((await changed.json()).currentModeId, modeId)
      assert.equal(acp.permissionModes.get("pi-session"), permissionMode)
    }
    assert.equal((await (await fetch(`${base}/session/pi-session/mode`)).json()).currentModeId, "ask", "the chosen mode persists for the Session")
    assert.equal(acp.loads, 0, "the PI Session must not be reopened over ACP")
  } finally {
    await close(server)
  }
})

test("an ACP harness without native modes offers bridge permission modes after loading", async () => {
  class ModeLessAcp extends PiLikeAcp {
    async request(method) {
      if (method === "session/load") {
        this.loads += 1
        return { sessionId: "pi-session", configOptions: [], modes: null }
      }
      return {}
    }
  }
  const acp = new ModeLessAcp()
  const config = { backend: "copilot", username: "", password: "", corsOrigins: [], roots: [process.cwd()] }
  const server = createBridgeServer({ config, acp })
  const base = await listen(server)
  try {
    const opened = await fetch(`${base}/session/pi-session/mode?load=1`)
    assert.equal(opened.status, 200)
    const state = await opened.json()
    assert.equal(state.currentModeId, "ask")
    assert.deepEqual(state.modes.map((mode) => mode.id), ["ask", "auto"])
    const changed = await fetch(`${base}/session/pi-session/mode`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ modeId: "auto" })
    })
    assert.equal(changed.status, 200)
    assert.equal((await changed.json()).currentModeId, "auto")
    assert.equal(acp.permissionModes.get("pi-session"), "allow")
  } finally {
    await close(server)
  }
})
