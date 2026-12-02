import assert from "node:assert/strict"
import test from "node:test"
import { showSessionNotification } from "./user-notifications.ts"

test("two identities reporting the same finished turn show one notification", () => {
  const shown = []
  class FakeNotification {
    static permission = "granted"
    static requestPermission() { return Promise.resolve("granted") }
    constructor(title, options = {}) {
      this.title = title
      this.body = options.body
      this.onclick = null
      shown.push(this)
    }
    close() {}
  }
  const original = globalThis.Notification
  globalThis.Notification = FakeNotification
  try {
    const first = {
      title: "Session ready",
      body: "Fix the rail\nWorkstation · OpenCode · session-1",
      overlayDescription: "Session ready · Fix the rail",
      target: { machineID: "machine-1", agentID: "opencode", sessionID: "session-1" }
    }
    showSessionNotification(first)
    showSessionNotification({
      ...first,
      target: { machineID: "machine-1b", agentID: "opencode2", sessionID: "session-1" }
    })
    assert.equal(shown.length, 1, "an identical body for the same finished turn must coalesce")

    showSessionNotification({
      ...first,
      body: "Another Session\nWorkstation · OpenCode · session-2",
      target: { machineID: "machine-1", agentID: "opencode", sessionID: "session-2" }
    })
    assert.equal(shown.length, 2, "a different Session still notifies")
  } finally {
    globalThis.Notification = original
  }
})
