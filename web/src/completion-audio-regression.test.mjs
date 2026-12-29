import assert from "node:assert/strict"

// The completion sound went silent when the prompt route was renamed, and never worked on desktop,
// while tests that read the module's source kept passing. So this drives the real senders, the real
// status read and the real Stop over each transport, and counts what the audio element plays.
const played = []
globalThis.window ??= globalThis
globalThis.Audio = class {
  muted = false
  currentTime = 0
  play() {
    played.push(this.muted ? "primed" : "sound")
    return Promise.resolve()
  }
  pause() {}
}

const { Capacitor } = await import("@capacitor/core")
const { api } = await import("./api.ts")
const { syncDesktopProfiles } = await import("./desktopBridge.ts")
const { sendNativeSessionPrompt, sendNativeSessionCommand } = await import("./native-session-prompt.ts")
const { sendCrossMachineFirstPrompt } = await import("./cross-machine-first-prompt.ts")
const { stopNativeSession } = await import("./native-session-stop.ts")
const { resetCompletionAudioForTests } = await import("./completion-audio.ts")
const { loadNotificationPreferences, saveNotificationPreferences } = await import("./notification-preferences.ts")

const config = { backend: "claude", agentId: "claude", host: "http://machine.test", port: 4097, username: "harness", password: "pw" }
const target = { machineID: "machine", agentID: "claude", backend: "claude", sessionID: "ses_1", directory: "/repo", config }

let status = "idle"
let refuse = false
/** The daemon, whatever transport reaches it. */
function daemon(method, path) {
  if (method === "GET") {
    assert.match(path, /\/session\/status$/)
    return { status: 200, data: { ses_1: { type: status } } }
  }
  return refuse ? { status: 409, data: { error: "refused" } } : { status: 200, data: { status: "accepted" } }
}

const originalFetch = globalThis.fetch
const originalIsNativePlatform = Capacitor.isNativePlatform
const overHTTP = async (input, init = {}) => {
  const reply = daemon(init.method ?? "GET", new URL(String(input)).pathname)
  return new Response(JSON.stringify(reply.data), { status: reply.status, headers: { "content-type": "application/json" } })
}

const transports = {
  web: async () => { globalThis.fetch = overHTTP },
  android: async () => {
    globalThis.fetch = overHTTP
    Capacitor.isNativePlatform = () => true
  },
  desktop: async () => {
    globalThis.fetch = async () => { throw new Error("desktop requests must not use fetch") }
    window.harnessDesktop = {
      platform: { isDesktop: true },
      replaceProfiles: async (_profiles, revision) => ({ revision }),
      request: async (_profileID, request) => {
        const reply = daemon(request.method ?? "GET", request.path)
        return reply.status < 400
          ? { ok: true, response: { ...reply, headers: {} } }
          : { ok: false, error: { code: "http", status: reply.status, message: "refused" } }
      }
    }
    await syncDesktopProfiles([{ id: "machine", config }])
  }
}

const senders = {
  prompt: () => sendNativeSessionPrompt(target, "Fix the parser"),
  command: () => sendNativeSessionCommand(target, "compact"),
  "first prompt on another machine": () =>
    sendCrossMachineFirstPrompt({ target, clientRequestId: "request-1", text: "Continue", transferredContext: "" })
}

const sounds = () => played.filter((entry) => entry === "sound").length
async function read(next) {
  status = next
  await api.listStatuses(config)
}

try {
  for (const [transport, connect] of Object.entries(transports)) {
    await connect()
    for (const [name, send] of Object.entries(senders)) {
      const label = `${name} over ${transport}`
      resetCompletionAudioForTests()
      played.length = 0
      refuse = false

      await send()
      assert.deepEqual(played, ["primed"], `${label}: Send must unlock the audio element, silently`)
      await read("idle")
      assert.equal(sounds(), 0, `${label}: an idle read before the harness starts is not the end`)
      await read("busy")
      assert.equal(sounds(), 0, `${label}: a working turn makes no sound`)
      await read("idle")
      assert.equal(sounds(), 1, `${label}: the end of the turn must play the sound`)
      await read("idle")
      assert.equal(sounds(), 1, `${label}: later reads must not repeat it`)

      await send()
      await read("busy")
      await stopNativeSession(target, "turn-1")
      await read("idle")
      assert.equal(sounds(), 1, `${label}: a turn the user stopped plays nothing`)

      // A refused second prompt must not take the sound away from the turn still running.
      await send()
      await read("busy")
      refuse = true
      await assert.rejects(send(), /refused/)
      await read("idle")
      assert.equal(sounds(), 2, `${label}: the running turn still ends with its sound`)

      await assert.rejects(send(), /refused/)
      await read("busy")
      await read("idle")
      assert.equal(sounds(), 2, `${label}: a refused prompt never plays`)
    }
  }

  // Settings → Notifications → Completion sound.
  const preferences = loadNotificationPreferences()
  refuse = false
  played.length = 0
  saveNotificationPreferences({ ...preferences, sound: false })
  await senders.prompt()
  await read("busy")
  await read("idle")
  assert.deepEqual(played, [], "with the sound off, nothing plays, not even the silent unlock")

  await senders.prompt()
  await read("busy")
  saveNotificationPreferences({ ...preferences, enabled: false, sound: true })
  await read("idle")
  assert.equal(sounds(), 1, "turning it on applies to the running turn, and needs no notifications")
} finally {
  globalThis.fetch = originalFetch
  Capacitor.isNativePlatform = originalIsNativePlatform
  delete window.harnessDesktop
}

console.log("completion audio wiring tests passed")
