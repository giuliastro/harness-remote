#!/usr/bin/env node
// Runs the matched matrix and writes sanitized per-case results.
//   node benchmarks/handoff-quality/run.mjs [--trials N] [--out results/stub-contract-run.json]
// Exit code 1 when any hard gate fails, or any case cannot be scored.
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { DEADLINE_MS, FIXTURE_VERSION, MODES, RECENT_WINDOW, TOKEN_BUDGET, WINDOWS } from "./fixture.mjs"
import { runCase } from "./harness.mjs"
import { score } from "./score.mjs"

export function runMatrix({ trials = 3, provider, reader } = {}) {
  const cases = []
  for (const window of WINDOWS) {
    for (const mode of MODES) {
      for (let trial = 0; trial < trials; trial += 1) {
        const id = `${window}/${mode}/${trial}`
        try {
          const run = runCase({ mode, window, trial, provider, reader })
          cases.push({ id, window, mode, trial, scored: true, ...score(run.capture, run.reference) })
        } catch (error) {
          // A capture that cannot be scored is a failed case, never a skipped one.
          cases.push({ id, window, mode, trial, scored: false, passedGates: false, error: error.message })
        }
      }
    }
  }
  return cases
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

// Metrics are reported one by one per (window, mode). There is no combined score, and a failed gate
// is listed as a failure whatever the correctness numbers are.
export function summarize(cases) {
  const groups = {}
  for (const row of cases) {
    const key = `${row.window}/${row.mode}`
    ;(groups[key] ||= []).push(row)
  }
  const out = {}
  for (const [key, rows] of Object.entries(groups)) {
    const ok = rows.filter((row) => row.scored)
    const rate = (pick) => `${ok.filter(pick).length}/${rows.length}`
    out[key] = {
      cases: rows.length,
      unscored: rows.length - ok.length,
      gatesPassed: rate((row) => row.passedGates),
      currentDecision: rate((row) => row.correctness.currentDecision),
      staleDecision: rate((row) => row.correctness.staleDecision),
      rationale: rate((row) => row.correctness.rationale),
      evidence: rate((row) => row.correctness.evidence),
      nextAction: rate((row) => row.correctness.nextAction),
      contaminated: ok.filter((row) => !row.gates.isolation).length,
      tokens: ok.length ? { min: Math.min(...ok.map((r) => r.estimatedTokens)), median: median(ok.map((r) => r.estimatedTokens)), max: Math.max(...ok.map((r) => r.estimatedTokens)) } : null,
      elapsedMs: ok.length ? { min: Math.min(...ok.map((r) => r.elapsedMs)), median: median(ok.map((r) => r.elapsedMs)), max: Math.max(...ok.map((r) => r.elapsedMs)) } : null
    }
  }
  return out
}

export function report(options) {
  const cases = runMatrix(options)
  return {
    kind: "synthetic stub contract check, not a measurement of Harness Remote or of any provider",
    fixtureVersion: FIXTURE_VERSION,
    estimator: "ceil(utf8 bytes / 4) over the whole packet including the envelope",
    tokenBudget: TOKEN_BUDGET, deadlineMs: DEADLINE_MS, recentWindow: RECENT_WINDOW,
    trials: options?.trials ?? 3,
    note: "Deterministic stubs and a rule-based reader: repeats are identical by construction, so no variance is reported.",
    summary: summarize(cases),
    failedCases: cases.filter((row) => !row.passedGates).map((row) => row.id),
    cases
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const value = (flag, fallback) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : fallback)
  const trials = Number(value("--trials", 3))
  if (!Number.isInteger(trials) || trials < 1) { console.error("--trials must be a positive integer"); process.exit(2) }
  const result = report({ trials })
  const out = value("--out", "")
  if (out) { mkdirSync(dirname(resolve(out)), { recursive: true }); writeFileSync(resolve(out), `${JSON.stringify(result, null, 2)}\n`) }
  console.log(JSON.stringify({ summary: result.summary, failedCases: result.failedCases }, null, 2))
  process.exit(result.failedCases.length ? 1 : 0)
}
