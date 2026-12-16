import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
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
  assert.equal(harnessProfile("opencode2").separatePermissionModes, true)
  assert.notEqual(harnessProfile("claude").separatePermissionModes, true)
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
        { id: "ask", name: "Ask", description: "Decide each permission request the harness sends" },
        { id: "auto", name: "Auto approve", description: "Approve the harness's permission requests automatically", unrestricted: true }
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

test("a harness with native modes keeps them and offers tool permissions as a separate choice", async () => {
  class NativeModesAcp extends PiLikeAcp {
    async listSessions() {
      return [{ sessionId: "native-session", title: "OpenCode", cwd: process.cwd(), updatedAt: "2026-12-11T00:00:00.000Z" }]
    }
    async request(method) {
      if (method === "session/load") {
        this.loads += 1
        return {
          sessionId: "native-session",
          configOptions: [{
            id: "mode",
            category: "mode",
            currentValue: "build",
            options: [
              { value: "build", name: "Build" },
              { value: "plan", name: "Plan" }
            ]
          }]
        }
      }
      return {}
    }
  }
  const acp = new NativeModesAcp()
  const config = { backend: "opencode2", username: "", password: "", corsOrigins: [], roots: [process.cwd()] }
  const server = createBridgeServer({ config, acp })
  const base = await listen(server)
  try {
    const opened = await fetch(`${base}/session/native-session/mode?load=1`)
    assert.equal(opened.status, 200)
    const state = await opened.json()
    assert.deepEqual(state.modes.map((mode) => mode.id), ["build", "plan"])
    assert.equal(state.currentModeId, "build")
    assert.deepEqual(state.permission, {
      currentModeId: "ask",
      modes: [
        { id: "ask", name: "Ask", description: "Decide each permission request the harness sends" },
        { id: "auto", name: "Auto approve", description: "Approve the harness's permission requests automatically", unrestricted: true }
      ]
    })
    assert.equal(acp.permissionModes.get("native-session"), "prompt", "opening the Session restores the default Ask policy")

    const changed = await fetch(`${base}/session/native-session/permission`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ modeId: "auto" })
    })
    assert.equal(changed.status, 200)
    const after = await changed.json()
    assert.equal(after.currentModeId, "build", "tool permissions must not replace the native mode")
    assert.equal(after.permission.currentModeId, "auto")
    assert.equal(acp.permissionModes.get("native-session"), "allow")

    const reread = await (await fetch(`${base}/session/native-session/mode`)).json()
    assert.equal(reread.permission.currentModeId, "auto", "the permission choice persists for the Session")
  } finally {
    await close(server)
  }
})

test("OpenCode 2 tool permission choice survives a bridge restart and is restored on load", async () => {
  class NativeModesAcp extends PiLikeAcp {
    async listSessions() {
      return [{ sessionId: "restart-session", title: "OpenCode", cwd: process.cwd(), updatedAt: "2026-12-11T00:00:00.000Z" }]
    }
    async request(method) {
      if (method === "session/load") {
        this.loads += 1
        return {
          sessionId: "restart-session",
          configOptions: [{
            id: "mode",
            category: "mode",
            currentValue: "build",
            options: [
              { value: "build", name: "Build" },
              { value: "plan", name: "Plan" }
            ]
          }]
        }
      }
      return {}
    }
  }
  const stateDirectory = await mkdtemp(path.join(os.tmpdir(), "hr-permission-restart-"))
  const config = {
    backend: "opencode2",
    username: "",
    password: "",
    corsOrigins: [],
    roots: [process.cwd()],
    stateDirectory
  }
  const serviceOptions = { snapshotDirectory: path.join(stateDirectory, "opencode2") }
  const firstAcp = new NativeModesAcp()
  const first = createBridgeServer({ config, acp: firstAcp, serviceOptions })
  const firstBase = await listen(first)
  try {
    const changed = await fetch(`${firstBase}/session/restart-session/permission`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ modeId: "auto" })
    })
    assert.equal(changed.status, 200)
    assert.equal(firstAcp.permissionModes.get("restart-session"), "allow")
  } finally {
    await close(first)
    // Snapshot writes outlive the HTTP response; the restart must read what the first server finished.
    await first.acpService.flushSnapshots()
  }

  const secondAcp = new NativeModesAcp()
  const second = createBridgeServer({ config, acp: secondAcp, serviceOptions })
  const secondBase = await listen(second)
  try {
    const opened = await fetch(`${secondBase}/session/restart-session/mode?load=1`)
    assert.equal(opened.status, 200)
    const state = await opened.json()
    assert.equal(state.permission.currentModeId, "auto")
    assert.equal(secondAcp.permissionModes.get("restart-session"), "allow", "opening the Session reapplies the stored policy")
  } finally {
    await close(second)
    // A snapshot write still landing in the directory makes rm fail with ENOTEMPTY on Windows.
    await second.acpService.flushSnapshots()
    await rm(stateDirectory, { recursive: true, force: true })
  }
})
