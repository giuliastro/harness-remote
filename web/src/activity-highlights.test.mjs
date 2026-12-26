import assert from "node:assert/strict"
import test from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { LANGUAGE_STORAGE_KEY } from "./appPreferences.ts"
import { ActivitySection, LiveRow } from "./components/activity-timeline.tsx"

// The labels are asserted in English. An earlier test in the same run may have installed a
// localStorage, and without a saved language the translator follows the machine's locale.
if (globalThis.localStorage) globalThis.localStorage.setItem(LANGUAGE_STORAGE_KEY, "en")

const prefs = { live: "highlights", finished: "highlights", reasoning: "live" }
const reasoning = (id, text, time = { start: 1_000, end: 9_000 }) => ({ id, type: "reasoning", text, time })
const note = (id, text) => ({ id, type: "text", text })
const tool = (id, name, status = "completed", input = {}) => ({ id, type: "tool", tool: name, state: { status, input } })
const render = (parts, status, extra = {}) => renderToStaticMarkup(createElement(ActivitySection, { group: { kind: "activity", parts, status }, preferences: prefs, ...extra }))
const live = (step, reasoningMode = "live") => renderToStaticMarkup(createElement(LiveRow, { step, reasoning: reasoningMode }))

test("notes stay as prose, and what the agent did between two of them is one closed row", () => {
  const html = render([
    reasoning("r1", "**Inspecting the renderer**\n\nbody"),
    note("n1", "Checking the stylesheet."),
    tool("t1", "read", "completed", { filePath: "a.ts" }),
    tool("t2", "bash", "completed", { command: "npm test" })
  ], "running")
  assert.match(html, /Checking the stylesheet\./)
  assert.match(html, /hr-act-row-detail">Inspecting the renderer</, "a lone thought is its own row, under its title")
  assert.match(html, /hr-act-group-row" aria-expanded="false">.*1 command · 1 read/)
  assert.doesNotMatch(html, /hr-act-tool-row/, "a closed group renders no steps")
  assert.doesNotMatch(html, /hr-act-spinner|hr-activity-toggle/, "finished work neither moves nor carries a second header")
})

test("a single call between two notes is named, not hidden in a group of one", () => {
  const html = render([note("n1", "Testing."), tool("t1", "bash", "completed", { command: "npm test" })], "running")
  assert.match(html, /hr-act-tool-row/)
  assert.doesNotMatch(html, /hr-act-group-row/)
})

test("a finished turn folds to one summary row that opens the same list", () => {
  const parts = [note("n1", "Testing."), tool("t1", "bash", "completed", { command: "npm test" })]
  const closed = render(parts, "completed", { preferences: { ...prefs, finished: "collapsed" }, turnMs: 22_000 })
  assert.match(closed, /hr-activity-toggle" aria-expanded="false">.*Worked for 22s.*1 command/)
  assert.doesNotMatch(closed, /Testing\./)
  const open = render(parts, "completed")
  assert.match(open, /aria-expanded="true">.*Collapse/)
  assert.match(open, /Testing\./)
})

test("the live row names the step, and still says working between two steps", () => {
  const running = tool("t1", "bash", "running", { command: "npm test" })
  assert.match(live({ kind: "tools", parts: [running] }), /role="status">Running<.*npm test/)
  assert.match(live({ kind: "tools", parts: [tool("t0", "read", "running", { filePath: "a.ts" }), running] }), /npm test \+1/)
  assert.match(live({ kind: "writing", parts: [] }), /Writing…/)
  assert.match(live(null), /hr-act-spinner.*Working…/)
})

test("live reasoning opens under the row as the reader's setting says", () => {
  const step = { kind: "thinking", parts: [reasoning("r1", "**Reading the failure**\n\nThe snapshot changed.", { start: 2_000 })] }
  assert.match(live(step), /Thinking….*The snapshot changed\./)
  const folded = live(step, "collapsed")
  assert.match(folded, /aria-expanded="false".*Reading the failure/)
  assert.doesNotMatch(folded, /The snapshot changed/)
  assert.doesNotMatch(live(step, "hidden"), /Reading the failure|aria-expanded/)
})
