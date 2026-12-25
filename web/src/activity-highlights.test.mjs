import assert from "node:assert/strict"
import test from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { LANGUAGE_STORAGE_KEY } from "./appPreferences.ts"
import { ActivitySection, LiveTurnStatus } from "./components/activity-timeline.tsx"

// The labels are asserted in English. An earlier test in the same run may have installed a
// localStorage, and without a saved language the translator follows the machine's locale.
if (globalThis.localStorage) globalThis.localStorage.setItem(LANGUAGE_STORAGE_KEY, "en")

const prefs = { live: "highlights", finished: "highlights", reasoning: "live" }
const reasoning = (id, text, time = { start: 1_000, end: 9_000 }) => ({ id, type: "reasoning", text, time })
const note = (id, text) => ({ id, type: "text", text })
const tool = (id, name, status = "completed", input = {}) => ({ id, type: "tool", tool: name, state: { status, input } })
const render = (parts, status, extra = {}) => renderToStaticMarkup(createElement(ActivitySection, { group: { kind: "activity", parts, status }, preferences: prefs, ...extra }))

test("a finished turn keeps its notes, shows lone thoughts as their titled line and folds tool runs into counted chips", () => {
  const html = render([
    reasoning("r1", "**Inspecting the renderer**\n\nbody"),
    note("n1", "Checking the stylesheet."),
    tool("t1", "read", "completed", { filePath: "a.ts" }),
    tool("t2", "bash", "completed", { command: "npm test" })
  ], "completed")
  assert.match(html, /Checking the stylesheet\./)
  assert.match(html, /hr-act-thought-preview is-heading">Inspecting the renderer</)
  assert.match(html, /class="hr-act-chip"[^>]*>.*1 command · 1 read/)
  assert.doesNotMatch(html, /hr-activity-counts/, "the chips already count the steps")
})

test("a live turn shows the thought it is on after the last note, open, and spins only a chip with a running call", () => {
  const html = render([
    note("n1", "Running the tests."),
    tool("t1", "bash", "completed", { command: "npm test" }),
    reasoning("r1", "**Reading the failure**\n\nThe snapshot changed.", { start: 2_000 })
  ], "running")
  assert.match(html, /hr-act-thought is-running is-open/)
  assert.match(html, /The snapshot changed\./)
  assert.doesNotMatch(html, /hr-act-chip"[^>]*><span class="hr-act-spinner"/, "the finished command does not spin")
  const runningTool = render([note("n1", "Running the tests."), tool("t1", "bash", "running", { command: "npm test" })], "running")
  assert.match(runningTool, /hr-act-chip"[^>]*><span class="hr-act-spinner"/)
})

test("a live Working header with only the answer after it says the agent is writing", () => {
  const html = render([], "running", { following: [note("answer", "Partial answer")] })
  assert.match(html, /hr-activity-step">[^<]*Writing/)
})

test("a chip opens only its own steps, starts closed, and the section has no expand-all control", () => {
  const html = render([note("n1", "Checking."), tool("t1", "bash", "completed", { command: "npm test" })], "completed")
  assert.match(html, /class="hr-act-group"><button type="button" class="hr-act-chip" aria-expanded="false"/)
  assert.doesNotMatch(html, /hr-act-tool-row/, "a closed chip renders no step rows")
  assert.doesNotMatch(html, /hr-activity-all|Expand all/)
})

const status = (props) => renderToStaticMarkup(createElement(LiveTurnStatus, { agentLabel: "Codex", awayFromTail: false, onJump() {}, parts: [], ...props }))

test("the status line says the agent is working, with the step it is on, and offers the way back when away", () => {
  const running = status({ live: true, parts: [tool("t1", "bash", "running", { command: "npm test" })] })
  assert.match(running, /hr-turn-status is-live/)
  assert.match(running, /<strong>Codex is working<\/strong>/)
  assert.match(running, /hr-turn-status-step">Running[^<]*npm test/)
  // Between two steps the turn is still live: no step, but still "working".
  const between = status({ live: true, parts: [tool("t1", "bash", "completed", { command: "npm test" })] })
  assert.match(between, /Codex is working/)
  assert.doesNotMatch(between, /hr-turn-status-step/)
  assert.match(status({ live: true, awayFromTail: true }), /hr-turn-status is-live is-away/)
  assert.equal(status({ live: false }), "", "an idle transcript has no status line")
})
