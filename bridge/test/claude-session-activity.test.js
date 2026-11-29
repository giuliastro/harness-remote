import assert from "node:assert/strict"
import { appendFile, mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { createClaudeSessionActivityReader } from "../src/claude-session-activity.js"

const lines = (records) => records.map((record) => JSON.stringify(record)).join("\n") + "\n"

test("Claude activity is the newest message, not bookkeeping Claude Desktop appends later", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "harness-claude-activity-"))
  const cwd = "C:\\Work\\app"
  const directory = path.join(root, cwd.replace(/[^A-Za-z0-9]/g, "-"))
  await mkdir(directory, { recursive: true })
  const sessionID = "6f3c2f0e-1111-4222-8333-944455556666"
  const file = path.join(directory, `${sessionID}.jsonl`)
  await writeFile(file, lines([
    { type: "user", timestamp: "2026-05-18T08:27:00.000Z", message: { role: "user", content: "Look at this app" } },
    { type: "assistant", timestamp: "2026-05-18T08:27:30.000Z", message: { role: "assistant", content: [] } },
    // Opening the Session in Claude Desktop months later only appends these.
    { type: "last-prompt", lastPrompt: "Look at this app", sessionId: sessionID },
    { type: "cost-state", sessionId: sessionID, totalCostUSD: 0.1 },
    { type: "ai-title", aiTitle: "App review", sessionId: sessionID, timestamp: "2026-11-20T07:49:00.000Z" }
  ]))
  const read = createClaudeSessionActivityReader({ projectsRoot: root })
  assert.equal(await read(sessionID, cwd), Date.parse("2026-05-18T08:27:30.000Z"))

  // A new turn moves it forward; the cached answer is not reused once the file changes.
  await appendFile(file, lines([{ type: "user", timestamp: "2026-11-29T09:00:00.000Z", message: { role: "user", content: "Again" } }]))
  assert.equal(await read(sessionID, cwd), Date.parse("2026-11-29T09:00:00.000Z"))
})

test("Claude activity finds a transcript outside the direct path and ignores unsafe ids", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "harness-claude-activity-"))
  const directory = path.join(root, "shortened-long-path")
  await mkdir(directory, { recursive: true })
  const sessionID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
  await writeFile(path.join(directory, `${sessionID}.jsonl`), lines([
    { type: "assistant", timestamp: "2026-10-01T10:00:00.000Z", message: { role: "assistant", content: [] } }
  ]))
  const read = createClaudeSessionActivityReader({ projectsRoot: root })
  assert.equal(await read(sessionID, "C:\\Some\\Very\\Long\\Path"), Date.parse("2026-10-01T10:00:00.000Z"))
  assert.equal(await read("../escape", "C:\\x"), undefined)
  assert.equal(await read("bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee", "C:\\x"), undefined)
})
