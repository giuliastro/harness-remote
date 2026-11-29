import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import test from "node:test"
import { AcpService } from "../src/acp-service.js"
import { harnessProfile } from "../src/harness-profiles.js"

// A harness that names its own Sessions: its listing carries the name, and opening a Session replays
// a first prompt that reads differently.
class NamingAcp extends EventEmitter {
  promptCapabilities = {}
  async start() {}
  close() {}
  diagnostics() { return {} }
  async listSessions() {
    return [{ sessionId: "c1", cwd: "/repo", title: "Fix the release workflow", updatedAt: new Date().toISOString() }]
  }
  async request(method, params) {
    if (method === "session/load") {
      this.emit("notification", { method: "session/update", params: { sessionId: params.sessionId, update: {
        sessionUpdate: "user_message_chunk", content: { type: "text", text: "can you look at why the release job fails on tags?" }
      } } })
      return {}
    }
    return {}
  }
}

for (const backend of ["claude", "codex"]) {
  test(`${backend}: a Session keeps the harness's name once opened`, async () => {
    const acp = new NamingAcp()
    const service = new AcpService(acp, { preferListedTitles: harnessProfile(backend).preferListedTitles })
    assert.equal((await service.listSessions())[0].title, "Fix the release workflow")

    await service.messagePage("c1", { refresh: true })
    assert.equal((await service.listSessions())[0].title, "Fix the release workflow", "opening it does not rename it after its first prompt")
  })
}
