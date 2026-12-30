import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import {
  buildActivityTimeline, describeTool, unwrapShell, formatSpan, liveStep, reasoningHeading, summarizeActivity, textValue, toolKind
} from "./activity-model.ts"

const tool = (id, extra) => ({ id, type: "tool", ...extra })
const text = (id, value) => ({ id, type: "text", text: value })
const reasoning = (id, value, time = { start: 1, end: 2 }) => ({ id, type: "reasoning", text: value, time })

test("a turn regroups into notes, thinking stretches and runs of steps, in wire order", () => {
  const items = buildActivityTimeline([
    reasoning("r1", "Look at the tests."),
    reasoning("r2", "Then the build."),
    tool("t1", { tool: "bash", state: { status: "completed", input: { command: "npm test" } } }),
    tool("t2", { tool: "read", state: { status: "completed", input: { filePath: "src/a.ts" } } }),
    { id: "s", type: "step-finish" },
    text("n1", "Tests fail on Windows; checking the path handling."),
    tool("t3", { tool: "edit", state: { status: "running", input: { filePath: "src/a.ts" } } }),
    text("empty", "   ")
  ])
  assert.deepEqual(items.map((item) => item.kind), ["thought", "steps", "note", "steps"])
  assert.deepEqual(items[0].parts.map((part) => part.id), ["r1", "r2"])
  assert.deepEqual(items[1].parts.map((part) => part.id), ["t1", "t2"])
})

test("a closed reasoning chunk with no text is dropped, an open one is kept as the live thought", () => {
  assert.equal(buildActivityTimeline([reasoning("r", "", { start: 1, end: 2 })]).length, 0)
  assert.equal(buildActivityTimeline([reasoning("r", "", { start: 1 })]).length, 1)
})

test("the kind comes from ACP first, then a real tool name, then the input, and only last a title", () => {
  // Claude's shell call: the title is the command line, which mentions `cat` and `ls`.
  const shell = tool("a", { tool: "git diff | cat; ls", state: { status: "completed", title: "git diff | cat; ls", input: { command: "git diff | cat; ls" } } })
  assert.equal(toolKind(shell), "run")
  assert.equal(toolKind({ ...shell, kind: "read" }), "read")
  assert.equal(toolKind(tool("b", { tool: "Grep", state: { status: "completed" } })), "search")
  assert.equal(toolKind(tool("c", { tool: "TodoWrite", state: { status: "completed" } })), "todo")
  assert.equal(toolKind(tool("d", { tool: "mcp__fs__read_file", state: { status: "completed" } })), "read")
  assert.equal(toolKind(tool("e", { tool: "Task", kind: "think", state: { status: "completed" } })), "task")
  assert.equal(toolKind(tool("f", { tool: "Something", state: { status: "completed", title: "Something", input: { file_path: "x", old_string: "a", new_string: "b" } } })), "edit")
})

test("a call is described by what it acted on", () => {
  const run = describeTool(tool("a", { tool: "Bash", state: { status: "completed", input: { command: "npm test\nnpm run build" } } }))
  assert.equal(run.kind, "run")
  assert.equal(run.target, "npm test")
  assert.equal(run.command, "npm test\nnpm run build")

  const codex = describeTool(tool("b", { tool: "exec", state: { status: "completed", input: { command: ["git", "status"] } } }))
  assert.equal(codex.target, "git status")
  assert.equal(codex.command, "git status")

  const search = describeTool(tool("c", { tool: "grep", state: { status: "completed", input: { pattern: "TODO", path: "src" } } }))
  assert.equal(search.target, "TODO  ·  src")

  const edit = describeTool(tool("d", { tool: "Edit", state: { status: "completed", input: { file_path: "a.ts", old_string: "x", new_string: "y" } } }))
  assert.deepEqual(edit.edits, [{ before: "x", after: "y" }])

  // No structured input: the ACP title is the description, unless it only repeats the tool name.
  assert.equal(describeTool(tool("e", { tool: "Read", state: { status: "completed", title: "Read `src/app.ts`" } })).target, "src/app.ts")
  const codexRead = tool("r", { tool: "exec_command", kind: "read", state: { status: "completed", title: "Read file 'src/app.ts'" } })
  assert.equal(describeTool(codexRead).target, "src/app.ts")
  const codexSearch = describeTool(tool("s", { tool: "exec_command", kind: "search", state: { status: "completed", title: "Search for 'x' in src" } }))
  assert.deepEqual([codexSearch.titleOnly, codexSearch.name], [true, "Search for 'x' in src"])
  assert.equal(describeTool(tool("f", { tool: "Read", state: { status: "completed", title: "Read" } })).target, "")
  // A harness with no tool name sends a sentence; it is shown as it is rather than behind a verb.
  assert.equal(describeTool(tool("g", { tool: "Run the linter", state: { status: "completed", title: "Run the linter" } })).titleOnly, true)
})

test("the summary counts steps by kind, failed ones included, and spans the turn's clock", () => {
  const summary = summarizeActivity([
    tool("a", { tool: "bash", state: { status: "completed", input: { command: "a" }, time: { start: 1_000, end: 2_000 } } }),
    tool("b", { tool: "bash", state: { status: "error", input: { command: "b" }, time: { start: 2_000, end: 9_000 } } }),
    tool("c", { tool: "read", state: { status: "completed", input: { filePath: "x" } } }),
    text("n", "note"),
    reasoning("r", "why", { start: 500, end: 900 })
  ])
  assert.deepEqual(summary.counts, { run: 2, read: 1 })
  assert.equal(summary.notes, 1)
  assert.equal(summary.durationMs, 8_500)
})

test("the live step is whatever is still open at the end of the turn, with the parts it is made of", () => {
  const done = tool("a", { tool: "bash", state: { status: "completed" } })
  const running = tool("b", { tool: "bash", state: { status: "running", input: { command: "npm run build" } } })
  assert.deepEqual(liveStep([text("n1", "First."), done, text("n2", "Now the build."), running]), { kind: "tools", parts: [running] })
  // Parallel calls: one that is still running counts even when the last one has already finished.
  assert.deepEqual(liveStep([running, done]), { kind: "tools", parts: [running] })
  const thought = [reasoning("r1", "hm", { start: 5, end: 6 }), reasoning("r2", "so", { start: 6 })]
  assert.deepEqual(liveStep([done, ...thought]), { kind: "thinking", parts: thought })
  assert.equal(liveStep([done, text("t", "The answer")])?.kind, "writing")
})

test("between two steps nothing is in progress", () => {
  assert.equal(liveStep([]), null)
  assert.equal(liveStep([tool("c", { tool: "bash", state: { status: "completed" } })]), null)
  assert.equal(liveStep([reasoning("r", "done", { start: 1, end: 2 })]), null)
})

test("reasoning titles label a thought: the newest while it runs, the first once it is done", () => {
  const summary = "**Inspecting the journal**\n\nI will read it.\n\n**Resuming PI**\n\nThen restart."
  assert.equal(reasoningHeading(summary), "Resuming PI")
  assert.equal(reasoningHeading(summary, "first"), "Inspecting the journal")
  assert.equal(reasoningHeading("## Planning the fix\nbody"), "Planning the fix")
  assert.equal(reasoningHeading("No title, just **some bold** words."), "")
  assert.equal(reasoningHeading("**Still stream"), "", "a title without its closing marker is not a title yet")
})

test("durations stay quiet below a second and carry rounded seconds into minutes", () => {
  assert.equal(formatSpan(400), "")
  assert.equal(formatSpan(999), "")
  assert.equal(formatSpan(-1), "")
  assert.equal(formatSpan(4_200), "4.2s")
  assert.equal(formatSpan(9_999), "10.0s")
  assert.equal(formatSpan(42_000), "42s")
  assert.equal(formatSpan(59_499), "59s")
  assert.equal(formatSpan(59_500), "1m")
  assert.equal(formatSpan(119_499), "1m 59s")
  assert.equal(formatSpan(119_500), "2m")
  assert.equal(formatSpan(119_999), "2m")
  assert.equal(formatSpan(134_000), "2m 14s")
  assert.equal(formatSpan(120_000), "2m")
  assert.equal(formatSpan(3_599_999), "60m")
  assert.equal(formatSpan(86_400_000), "1440m")
  assert.equal(formatSpan(172_800_000), "2880m")
})

test("a structured harness failure becomes its message instead of reaching a string method", () => {
  // OpenCode 2 exports a failed edit as `{ type: "tool.execution", message: "..." }`.
  assert.equal(
    textValue({ type: "tool.execution", message: "Could not find oldString in bridge/src/harness-profiles.js." }),
    "Could not find oldString in bridge/src/harness-profiles.js."
  )
  assert.equal(textValue({ data: { message: "nested provider detail" } }), "nested provider detail")
  assert.equal(textValue([{ message: "first" }, "second"]), "first\nsecond")
  assert.equal(textValue(new Error("boom")), "boom")
  assert.equal(textValue(undefined), "")
  assert.equal(textValue({}), "{}")
  assert.equal(textValue(42), "42")
})

test("the Activity tool row coerces a harness error before rendering it", () => {
  const source = readFileSync(new URL("./components/activity-timeline.tsx", import.meta.url), "utf8")
  assert.match(source, /textValue\(part\.state\?\.error\)/)
  assert.match(source, /const output = \(textValue\(part\.state\?\.error\) \|\| textValue\(part\.state\?\.output\)\)/)
  assert.doesNotMatch(source, /= (part\.)?state\?\.error \|\| /)
})

test("every harness's file change opens as the same diff", () => {
  const pi = describeTool(tool("pi", { tool: "edit", state: { status: "completed", input: { path: "a.ts", edits: [{ oldText: "x", newText: "y" }] } } }))
  assert.deepEqual([pi.path, pi.edits], ["a.ts", [{ before: "x", after: "y" }]])
  const codex = describeTool(tool("cx", {
    tool: "Edit files", kind: "edit",
    state: { status: "completed", title: "Edit files", diffs: [{ path: "a.ts", before: "x", after: "y" }, { path: "b.ts", before: "", after: "z" }] }
  }))
  assert.equal(codex.target, "a.ts, b.ts")
  assert.equal(codex.edits.length, 2)
})

test("a command is shown without the shell the harness ran it through", () => {
  assert.equal(unwrapShell('"C:\\Program Files\\PowerShell\\pwsh.exe" -Command "git log --format=\\"%h\\""'), 'git log --format="%h"')
  assert.equal(unwrapShell("/bin/bash -lc 'npm test'"), "npm test")
  assert.equal(unwrapShell("bash scripts/run.sh -c 3"), "bash scripts/run.sh -c 3")
  assert.equal(unwrapShell("git push -c x"), "git push -c x")
  assert.equal(unwrapShell("./build.sh -c Release"), "./build.sh -c Release", "a script is the command, not a shell around it")
  assert.equal(unwrapShell("build.cmd /c Release"), "build.cmd /c Release")
  assert.equal(unwrapShell('"C:\\my tools\\build.cmd" /c Release'), '"C:\\my tools\\build.cmd" /c Release')
  assert.equal(unwrapShell("C:\\Windows\\System32\\cmd.exe /c dir"), "dir")
  assert.equal(unwrapShell("sh -c 'a b'"), "a b")
})

test("Codex's MCP calls, permission reviews and subagent events are named for what they are", () => {
  const mcp = tool("m", { tool: "docs: search", kind: "execute", state: { status: "completed", title: "docs: search", input: { server: "docs", tool: "search", arguments: { query: "tls" } } } })
  assert.deepEqual([toolKind(mcp), describeTool(mcp).name, describeTool(mcp).target], ["tool", "search", "tls"])
  const review = tool("g", { tool: "Guardian Review", kind: "think", state: { status: "completed", title: "Guardian Review", input: { reviewId: "r", review: { status: "approved" } } } })
  assert.equal(toolKind(review), "tool")
  const agent = (id, thread, activityKind) => tool(id, { tool: "x", kind: "other", state: { status: "completed", input: { agentThreadId: thread, activityKind } } })
  const summary = summarizeActivity([agent("1", "a", "started"), agent("2", "b", "started"), agent("3", "a", "interacted"), agent("4", "a", "completed")])
  assert.equal(summary.counts.task, 2, "one subagent is one, however many events it has")
})

test("a harness notice is its own item and never decides what the turn is doing", () => {
  const notice = { id: "n", type: "notice", title: "Stop hook", severity: "warning" }
  assert.deepEqual(buildActivityTimeline([notice]).map((item) => item.kind), ["notice"])
  const running = tool("t", { tool: "bash", state: { status: "running", input: { command: "a" } } })
  assert.equal(liveStep([running, notice])?.kind, "tools")
})
