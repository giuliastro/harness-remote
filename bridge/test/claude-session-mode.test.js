import assert from "node:assert/strict"
import { appendFile, mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { createClaudeSessionModeReader } from "../src/claude-session-activity.js"

const lines = (records) => records.map((record) => JSON.stringify(record)).join("\n") + "\n"

test("the Claude mode is the one the newest turn ran in, with when it was sent", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "harness-claude-mode-"))
  const cwd = "C:\Work\app"
  const directory = path.join(root, cwd.replace(/[^A-Za-z0-9]/g, "-"))
  await mkdir(directory, { recursive: true })
  const sessionID = "6f3c2f0e-1111-4222-8333-944455556666"
  const file = path.join(directory, `${sessionID}.jsonl`)
  await writeFile(file, lines([
    { type: "user", permissionMode: "default", timestamp: "2026-11-20T10:00:00.000Z", message: { role: "user", content: "Start" } },
    { type: "user", permissionMode: "auto", timestamp: "2026-11-20T10:05:00.000Z", message: { role: "user", content: "Go on" } },
    { type: "assistant", timestamp: "2026-11-20T10:05:30.000Z", message: { role: "assistant", content: [] } },
    { type: "last-prompt", lastPrompt: "Go on", sessionId: sessionID }
  ]))
  const read = createClaudeSessionModeReader({ projectsRoot: root })
  assert.deepEqual(await read(sessionID, cwd), { modeId: "auto", at: Date.parse("2026-11-20T10:05:00.000Z") })

  await appendFile(file, lines([{ type: "user", permissionMode: "plan", timestamp: "2026-11-21T09:00:00.000Z", message: { role: "user", content: "Plan it" } }]))
  assert.equal((await read(sessionID, cwd)).modeId, "plan")
  // Found through the index when the direct path does not match, and nothing for unknown ids.
  assert.equal((await read(sessionID, "C:\Elsewhere")).modeId, "plan")
  assert.equal(await read("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", cwd), undefined)
  assert.equal(await read("../escape", cwd), undefined)
})
