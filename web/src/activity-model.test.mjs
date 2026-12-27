import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import {
  buildActivityTimeline, currentStep, describeTool, formatSpan, latestActivityTail, reasoningHeading, summarizeActivity, textValue, toolKind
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
  assert.deepEqual(edit.edit, { before: "x", after: "y" })

  // No structured input: the ACP title is the description, unless it only repeats the tool name.
  assert.equal(describeTool(tool("e", { tool: "Read", state: { status: "completed", title: "Read `src/app.ts`" } })).target, "Read src/app.ts")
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

test("the live step and latest readable update are read from the end of the turn", () => {
  const parts = [
    text("n1", "First."),
    tool("a", { tool: "bash", state: { status: "completed" } }),
    text("n2", "Now the build."),
    tool("b", { tool: "bash", state: { status: "running", input: { command: "npm run build" } } })
  ]
  assert.equal(currentStep(parts)?.kind, "tool")
  assert.deepEqual(latestActivityTail(buildActivityTimeline(parts)).map((item) => item.id), ["note:n2"])
  assert.equal(currentStep([...parts, reasoning("r", "hm", { start: 5 })])?.kind, "thinking")
  assert.equal(currentStep([tool("c", { tool: "bash", state: { status: "completed" } })]), null)
})

test("the collapsed live view shows the newest note and the thought that followed it", () => {
  const items = buildActivityTimeline([
    text("n1", "Checking the session."),
    reasoning("r1", "Inspecting the journal."),
    reasoning("r2", "Then resuming PI."),
    tool("t1", { tool: "read", state: { status: "running" } })
  ])
  assert.deepEqual(latestActivityTail(items).map((item) => item.id), ["note:n1", "thought:r1"])
  assert.deepEqual(latestActivityTail(items.filter((item) => item.kind !== "thought")).map((item) => item.id), ["note:n1"], "hidden reasoning stays hidden")
  assert.deepEqual(latestActivityTail(buildActivityTimeline([reasoning("r", "", { start: 1 })])), [], "empty thinking has no preview")
  assert.deepEqual(latestActivityTail(buildActivityTimeline([reasoning("r", "Only a thought.")])).map((item) => item.id), ["thought:r"])
})

test("reasoning titles label a thought: the newest while it runs, the first once it is done", () => {
  const summary = "**Inspecting the journal**\n\nI will read it.\n\n**Resuming PI**\n\nThen restart."
  assert.equal(reasoningHeading(summary), "Resuming PI")
  assert.equal(reasoningHeading(summary, "first"), "Inspecting the journal")
  assert.equal(reasoningHeading("## Planning the fix\nbody"), "Planning the fix")
  assert.equal(reasoningHeading("No title, just **some bold** words."), "")
  assert.equal(reasoningHeading("**Still stream"), "", "a title without its closing marker is not a title yet")
  const step = currentStep([reasoning("a", "**Reading the code**\n\nfirst", { start: 1 }), reasoning("b", "more", { start: 2 })])
  assert.deepEqual(step, { kind: "thinking", heading: "Reading the code" })
})

test("durations stay quiet below a second", () => {
  assert.equal(formatSpan(400), "")
  assert.equal(formatSpan(4_200), "4.2s")
  assert.equal(formatSpan(42_000), "42s")
  assert.equal(formatSpan(134_000), "2m 14s")
  assert.equal(formatSpan(120_000), "2m")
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
  assert.match(source, /const error = textValue\(state\?\.error\)/)
  assert.match(source, /const output = error \|\| textValue\(state\?\.output\)/)
  assert.doesNotMatch(source, /const output = state\?\.error \|\| state\?\.output/)
})
