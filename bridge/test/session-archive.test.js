import assert from "node:assert/strict"
import http from "node:http"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { createSessionArchiveServer } from "../src/session-archive-server.js"
import { SessionArchiveStore } from "../src/session-archive-store.js"

async function start(t) {
  const stateDirectory = await mkdtemp(path.join(tmpdir(), "hr-archive-"))
  const innerServer = http.createServer((_request, response) => response.end("inner"))
  const config = { username: "u", password: "p", corsOrigins: ["https://app.test"] }
  const server = createSessionArchiveServer({ innerServer, config, machineID: "m1", store: new SessionArchiveStore({ stateDirectory }) })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(async () => { server.close(); await rm(stateDirectory, { recursive: true, force: true }) })
  const base = `http://127.0.0.1:${server.address().port}`
  const headers = { Authorization: `Basic ${Buffer.from("u:p").toString("base64")}` }
  const post = (body) => fetch(`${base}/v1/session-archive`, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) })
  return { base, headers, post, stateDirectory }
}

test("archives, survives a restart and restores", async (t) => {
  const { base, headers, post, stateDirectory } = await start(t)
  assert.equal((await post({ agentID: "claude", sessionID: "a", archived: true })).status, 200)
  await post({ agentID: "codex", sessionID: "a", archived: true })
  const listed = await (await fetch(`${base}/v1/session-archive`, { headers })).json()
  assert.equal(listed.machineID, "m1")
  assert.deepEqual(listed.sessions.map((s) => s.agentID), ["claude", "codex"])
  assert.equal((await new SessionArchiveStore({ stateDirectory }).list()).length, 2)
  await post({ agentID: "claude", sessionID: "a", archived: false })
  assert.deepEqual((await new SessionArchiveStore({ stateDirectory }).list()).map((s) => s.agentID), ["codex"])
})

test("concurrent changes are all kept", async (t) => {
  const { post, stateDirectory } = await start(t)
  await Promise.all(Array.from({ length: 20 }, (_, i) => post({ agentID: "claude", sessionID: `s${i}`, archived: true })))
  assert.equal((await new SessionArchiveStore({ stateDirectory }).list()).length, 20)
})

test("needs the password, rejects bad input and leaves other routes alone", async (t) => {
  const { base, post } = await start(t)
  assert.equal((await fetch(`${base}/v1/session-archive`)).status, 401)
  assert.equal((await post("nope")).status, 400)
  assert.equal((await post({ agentID: "claude", archived: true })).status, 400)
  assert.equal((await post({ agentID: "claude", sessionID: "a", archived: "yes" })).status, 400)
  assert.equal(await (await fetch(`${base}/v1/machine`)).text(), "inner")
})
