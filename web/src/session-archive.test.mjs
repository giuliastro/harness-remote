import assert from "node:assert/strict"
import test from "node:test"
import { createServer } from "vite"

const vite = await createServer({ server: { middlewareMode: true, hmr: false, ws: false }, appType: "custom", logLevel: "error" })
const { api } = await vite.ssrLoadModule("/src/api.ts")
const archive = await vite.ssrLoadModule("/src/session-archive.ts")
test.after(() => vite.close())
const shown = () => [...(archive.archiveSnapshot().get("m") ?? [])].sort()
const answer = (...ids) => ({ machineID: "m", sessions: ids.map((sessionID) => ({ agentID: "claude", sessionID })) })
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b }); return { promise, resolve, reject } }

test("a change shows before the machine answers, survives another answer, and is undone on failure", async () => {
  api.setSessionArchived = async () => answer("old")
  await archive.setSessionArchived({}, "m", "claude", "old", true)
  assert.deepEqual(shown(), ["m:claude:old"])

  const slow = deferred(); const quick = deferred()
  api.setSessionArchived = (_config, change) => (change.sessionID === "slow" ? slow : quick).promise
  const first = archive.setSessionArchived({}, "m", "claude", "slow", true)
  assert.deepEqual(shown(), ["m:claude:old", "m:claude:slow"])
  const second = archive.setSessionArchived({}, "m", "claude", "quick", true)
  quick.resolve(answer("old", "quick")); await second
  assert.deepEqual(shown(), ["m:claude:old", "m:claude:quick", "m:claude:slow"])
  slow.reject(new Error("offline")); await assert.rejects(first)
  assert.deepEqual(shown(), ["m:claude:old", "m:claude:quick"])

  const a = deferred(); const b = deferred()
  api.setSessionArchived = (_config, change) => (change.sessionID === "a" ? a : b).promise
  const saveA = archive.setSessionArchived({}, "m", "claude", "a", true)
  const saveB = archive.setSessionArchived({}, "m", "claude", "b", true)
  b.resolve(answer("old", "quick", "a", "b")); await saveB
  a.resolve(answer("old", "quick", "a")); await saveA
  assert.deepEqual(shown(), ["m:claude:a", "m:claude:b", "m:claude:old", "m:claude:quick"])
})
