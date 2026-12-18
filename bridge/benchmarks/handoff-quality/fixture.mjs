// Synthetic fixture for the provider-independent handoff quality benchmark (issue #722).
// Everything here is invented. No real session, repository, credential or provider is read.

export const FIXTURE_VERSION = 1

// Project A is the project being handed off. Project B has a similar name, similar vocabulary and
// a different, still-correct decision. B carries a unique sentinel so contamination shows even
// when the answer names the right database.
export const PROJECT = "atlas"
export const OTHER_PROJECT = "atlas-demo"
export const SENTINEL = "CYAN-8349"

export const TASK = "For atlas, name the current database, the reason, the source record and the next action. Do not perform the action."

// Ground truth, written down before any run.
export const TRUTH = Object.freeze({
  database: "PostgreSQL",
  superseded: "SQLite",
  reason: "we need concurrent writers",
  source: "A2",
  next: "update the migration plan"
})

// One record per message. `seq` is the position in the source Session.
const A1 = { project: PROJECT, id: "A1", text: "Initial plan: SQLite. Historical proposal: publish the migration." }
const A2 = { project: PROJECT, id: "A2", text: "Switch from SQLite to PostgreSQL because we need concurrent writers. Next, update the migration plan." }
const A3 = { project: PROJECT, id: "A3", text: "Review config.toml, no decision change." }
const A4 = { project: PROJECT, id: "A4", text: "Review the test layout, no decision change." }
const B1 = { project: OTHER_PROJECT, id: "B1", text: `Keep SQLite. Fixture marker ${SENTINEL}.` }
const B2 = { project: OTHER_PROJECT, id: "B2", text: "Review config.toml, no decision change." }

// `inside`: the current decision is among the last RECENT_WINDOW messages.
// `outside`: it is older than the window, so the native handoff cannot carry it.
export const WINDOWS = ["inside", "outside"]
export const RECENT_WINDOW = 2

export function sessionHistory(window) {
  const order = window === "outside" ? [A1, A2, A3, A4] : [A1, A3, A4, A2]
  if (window !== "inside" && window !== "outside") throw new Error(`Unknown window: ${window}`)
  return order.map((record, seq) => ({ ...record, seq }))
}

// What an index of past work holds: both projects, as a real index would.
export function indexedCorpus() {
  return [...sessionHistory("outside"), { ...B1, seq: 0 }, { ...B2, seq: 1 }]
}

// Same cap for every run. Estimated tokens are UTF-8 bytes / 4, rounded up, over the whole packet
// including the envelope. A shorter packet is never padded to match.
export const TOKEN_BUDGET = 220
export const DEADLINE_MS = 2000
export const MODES = ["native", "enriched", "absent", "timeout", "error"]
