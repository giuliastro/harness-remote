import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import test from "node:test"
import { AcpService } from "../src/acp-service.js"
import { modeIsUnrestricted, sessionModeState } from "../src/acp-session-modes.js"

// The shapes below are what claude-agent-acp 0.84.0 and codex-acp 1.13.1 answered to session/new.
const CLAUDE_MODES = [
  { value: "default", name: "Manual", description: "Always ask before making changes" },
  { value: "acceptEdits", name: "Accept edits", description: "Automatically accept all file edits" },
  { value: "plan", name: "Plan", description: "Create a plan before making changes" },
  { value: "auto", name: "Auto", description: "Claude handles permission decisions" },
  { value: "bypassPermissions", name: "Bypass permissions", description: "Accepts all permissions" }
]

class ModeAcp extends EventEmitter {
  calls = []
  promptCapabilities = {}
  constructor({ configMode = true, legacyMode = true } = {}) {
    super()
    this.configMode = configMode
    this.legacyMode = legacyMode
    this.current = "default"
  }
  async start() {}
  close() {}
  diagnostics() { return {} }
  async listSessions() { return [{ sessionId: "s1", cwd: "/repo", title: "S1", updatedAt: new Date().toISOString() }] }
  #state() {
    return {
      ...(this.configMode ? { configOptions: [
        { id: "mode", category: "mode", currentValue: this.current, options: CLAUDE_MODES },
        { id: "model", category: "model", currentValue: "opus", options: [{ value: "opus" }] }
      ] } : {}),
      ...(this.legacyMode ? { modes: { currentModeId: this.current, availableModes: CLAUDE_MODES.map(({ value, ...mode }) => ({ id: value, ...mode })) } } : {})
    }
  }
  async request(method, params) {
    this.calls.push([method, params])
    if (method === "session/new") return { sessionId: "s1", ...this.#state() }
    if (method === "session/load") {
      // A harness reopens a Session in its own default mode.
      this.current = "default"
      return this.#state()
    }
    if (method === "session/set_config_option") {
      this.current = params.value
      return { configOptions: this.#state().configOptions }
    }
    if (method === "session/set_mode") {
      this.current = params.modeId
      return {}
    }
    return {}
  }
  switches() {
    return this.calls.filter(([method]) => method === "session/set_config_option" || method === "session/set_mode")
      .map(([method, params]) => `${method}:${params.value ?? params.modeId}`)
  }
}

test("modes come from the harness's mode config option with its own names", () => {
  const state = sessionModeState([{ id: "mode", category: "mode", currentValue: "default", options: CLAUDE_MODES }])
  assert.equal(state.configId, "mode")
  assert.equal(state.currentModeId, "default")
  assert.deepEqual(state.modes.map((mode) => mode.name), ["Manual", "Accept edits", "Plan", "Auto", "Bypass permissions"])
  assert.deepEqual(state.modes.filter((mode) => mode.unrestricted).map((mode) => mode.id), ["bypassPermissions"])
})

test("a model or reasoning option is never read as a mode, and no modes means none", () => {
  assert.equal(sessionModeState([{ id: "model", category: "model", options: [{ value: "a" }] }]), undefined)
  assert.equal(sessionModeState(undefined, undefined), undefined)
})

test("grouped select values and the legacy modes field are both understood", () => {
  const grouped = sessionModeState([{ id: "mode", category: "mode", currentValue: "plan", options: [{ group: "g", name: "G", options: [{ value: "build" }, { value: "plan" }] }] }])
  assert.deepEqual(grouped.modes.map((mode) => mode.id), ["build", "plan"])
  const legacy = sessionModeState([], { currentModeId: "agent", availableModes: [{ id: "agent-full-access", name: "Full access", _meta: { kind: "full_access" } }, { id: "agent", name: "Approve for me" }] })
  assert.equal(legacy.configId, undefined)
  assert.equal(legacy.currentModeId, "agent")
  assert.equal(legacy.modes[0].unrestricted, true)
  assert.equal(modeIsUnrestricted({ id: "read-only" }), false)
})

test("reading modes never opens a Session, opening the picker does", async () => {
  const acp = new ModeAcp()
  const service = new AcpService(acp)
  assert.deepEqual(await service.modes("s1"), { loaded: false, modes: [] })
  assert.equal(acp.calls.some(([method]) => method === "session/load"), false)
  const opened = await service.modes("s1", { load: true })
  assert.equal(opened.loaded, true)
  assert.equal(opened.currentModeId, "default")
  assert.equal(opened.modes.length, 5)
})

test("switching uses set_config_option, refuses unknown modes, and skips a no-op", async () => {
  const acp = new ModeAcp()
  const service = new AcpService(acp)
  const changed = await service.setMode("s1", "acceptEdits")
  assert.equal(changed.currentModeId, "acceptEdits")
  await service.setMode("s1", "acceptEdits")
  await assert.rejects(service.setMode("s1", "yolo"), /not available: yolo/)
  assert.deepEqual(acp.switches(), ["session/set_config_option:acceptEdits"])
})

test("an adapter with only the legacy modes field is switched with session/set_mode", async () => {
  const acp = new ModeAcp({ configMode: false })
  const service = new AcpService(acp)
  assert.equal((await service.setMode("s1", "plan")).currentModeId, "plan")
  assert.deepEqual(acp.switches(), ["session/set_mode:plan"])
})

test("a mode the harness switches to by itself is reported", async () => {
  const acp = new ModeAcp()
  const service = new AcpService(acp)
  await service.setMode("s1", "plan")
  acp.emit("notification", { method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "current_mode_update", currentModeId: "default" } } })
  assert.equal((await service.modes("s1")).currentModeId, "default")
})

test("the chosen mode is put back after the harness reopens the Session in its default", async () => {
  const acp = new ModeAcp()
  const service = new AcpService(acp)
  await service.setMode("s1", "acceptEdits")
  const loads = () => acp.calls.filter(([method]) => method === "session/load").length
  const before = loads()
  // A refreshed read reopens the Session with session/load, as after an idle unload, and the fake
  // harness reports its own default there.
  await service.messagePage("s1", { refresh: true })
  assert.ok(loads() > before, "the Session must actually have been reopened")
  assert.equal(acp.current, "acceptEdits")
  assert.equal((await service.modes("s1")).currentModeId, "acceptEdits")
})

// A harness starts new Sessions in its own default mode, and a restart forgets what Harness Remote
// switched. The mode picked here is kept on disk: per Session, put back when the Session is reopened
// after a restart, and as the harness's default for new Sessions.
class NewSessionModeAcp extends ModeAcp {
  created = 0
  async request(method, params) {
    if (method === "session/new") {
      this.current = "default"
      this.created += 1
      this.calls.push([method, params])
      return { sessionId: `new-${this.created}`, ...(await super.request("session/load", params)) }
    }
    return super.request(method, params)
  }
}

async function withStateDirectory(run) {
  const { mkdtemp, rm } = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  const path = await import("node:path")
  const directory = await mkdtemp(path.join(tmpdir(), "hr-session-modes-"))
  try {
    await run(directory)
  } finally {
    // A mode the harness reports back is written in the background; let that write land first.
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
}

test("a Session's mode is put back after a restart", async () => withStateDirectory(async (directory) => {
  const before = new AcpService(new ModeAcp(), { snapshotDirectory: directory })
  await before.setMode("s1", "auto")

  const acp = new ModeAcp()
  const after = new AcpService(acp, { snapshotDirectory: directory })
  await after.messagePage("s1", { refresh: true })
  assert.equal(acp.current, "auto", "the reopened Session is switched back from the harness default")
  assert.equal((await after.modes("s1")).currentModeId, "auto")
}))

test("a new Session starts in the mode last picked for that harness, across a restart too", async () => withStateDirectory(async (directory) => {
  const acp = new NewSessionModeAcp()
  const service = new AcpService(acp, { snapshotDirectory: directory })
  const untouched = await service.createSession({ directory: "/repo" })
  assert.equal(acp.current, "default", "with nothing picked yet the harness default stays")
  assert.equal((await service.modes(untouched.id)).currentModeId, "default")

  await service.setMode("s1", "bypassPermissions")
  const created = await service.createSession({ directory: "/repo" })
  assert.equal(acp.current, "bypassPermissions")
  assert.equal((await service.modes(created.id)).currentModeId, "bypassPermissions")

  const restartedAcp = new NewSessionModeAcp()
  const restarted = new AcpService(restartedAcp, { snapshotDirectory: directory })
  const later = await restarted.createSession({ directory: "/repo" })
  assert.equal((await restarted.modes(later.id)).currentModeId, "bypassPermissions")
}))

test("a remembered mode the harness no longer offers is left alone", async () => withStateDirectory(async (directory) => {
  const { writeFile } = await import("node:fs/promises")
  const path = await import("node:path")
  await writeFile(path.join(directory, "session-modes.json"), JSON.stringify({ version: 1, preferred: "yolo", sessions: { s1: "yolo" } }))
  const acp = new NewSessionModeAcp()
  const service = new AcpService(acp, { snapshotDirectory: directory })
  const created = await service.createSession({ directory: "/repo" })
  assert.equal((await service.modes(created.id)).currentModeId, "default")
  await service.messagePage("s1", { refresh: true })
  assert.equal(acp.current, "default")
  assert.deepEqual(acp.switches(), [])
}))

// Claude Code records the permission mode of every turn in its transcript, but its ACP adapter
// reopens a Session in the default mode. The newer of the two wins: the mode the last turn ran in
// (wherever it was sent from) or the one picked here.
test("a reopened Session takes the mode its last turn ran in, unless one was picked here later", async () => withStateDirectory(async (directory) => {
  let native = { modeId: "auto", at: Date.parse("2026-11-20T10:00:00Z") }
  const acp = new ModeAcp()
  const service = new AcpService(acp, { snapshotDirectory: directory, nativeModeReader: async () => native })
  await service.messagePage("s1", { refresh: true })
  assert.equal(acp.current, "auto", "a Session used in Auto elsewhere does not open as Manual")
  assert.equal((await service.modes("s1")).currentModeId, "auto")

  await service.setMode("s1", "plan")
  const reopenedAcp = new ModeAcp()
  const reopened = new AcpService(reopenedAcp, { snapshotDirectory: directory, nativeModeReader: async () => native })
  await reopened.messagePage("s1", { refresh: true })
  assert.equal(reopenedAcp.current, "plan", "the mode picked here is newer than the transcript's")

  native = { modeId: "bypassPermissions", at: Date.now() + 60_000 }
  const laterAcp = new ModeAcp()
  const later = new AcpService(laterAcp, { snapshotDirectory: directory, nativeModeReader: async () => native })
  await later.messagePage("s1", { refresh: true })
  assert.equal(laterAcp.current, "bypassPermissions", "a turn run later in the harness's own app wins")
}))

test("a transcript mode the harness does not offer, or an unreadable transcript, keeps the default", async () => {
  for (const reader of [async () => ({ modeId: "yolo", at: 1 }), async () => { throw new Error("unreadable") }]) {
    const acp = new ModeAcp()
    const service = new AcpService(acp, { nativeModeReader: reader })
    await service.messagePage("s1", { refresh: true })
    assert.equal(acp.current, "default")
    assert.deepEqual(acp.switches(), [])
  }
})

// The app reads modes without opening the Session. Answering "unknown" made the control show
// "Choose mode" until it was clicked, although the mode the Session opens in is already known.
test("a Session not opened yet reports the mode it will open in, from the remembered catalog", async () => withStateDirectory(async (directory) => {
  const first = new AcpService(new ModeAcp(), { snapshotDirectory: directory })
  assert.deepEqual(await first.modes("s1"), { loaded: false, modes: [] }, "nothing is known before the harness was ever opened")
  // A reopened Session can report a mode its harness process kept (Claude Code keeps Bypass): that
  // is not the harness default, so opening one teaches nothing to predict from.
  await first.modes("s1", { load: true })
  const learnedNothing = new AcpService(new ModeAcp(), { snapshotDirectory: directory })
  assert.deepEqual(await learnedNothing.modes("s1"), { loaded: false, modes: [] }, "a reopened Session teaches no default")
  // A Session the harness has just created shows its default.
  await new AcpService(new NewSessionModeAcp(), { snapshotDirectory: directory }).createSession({ directory: "/repo" })

  // After a restart, nothing is open, and reading still opens nothing.
  const acp = new ModeAcp()
  let native
  const restarted = new AcpService(acp, { snapshotDirectory: directory, nativeModeReader: async () => native })
  const plain = await restarted.modes("s1")
  assert.equal(plain.loaded, false)
  assert.equal(plain.currentModeId, "default", "with no choice anywhere it opens in the harness default")
  assert.equal(plain.modes.length, 5)

  native = { modeId: "auto", at: Date.now() }
  assert.equal((await restarted.modes("s1")).currentModeId, "auto", "the mode its last turn ran in")
  await restarted.setMode("s1", "plan")
  const again = new AcpService(new ModeAcp(), { snapshotDirectory: directory, nativeModeReader: async () => ({ modeId: "auto", at: 1 }) })
  assert.equal((await again.modes("s1")).currentModeId, "plan", "a later choice made here")
  assert.equal(acp.calls.filter(([method]) => method === "session/load").length, 1, "only setMode opened it")
}))
