import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { DEADLINE_MS, MODES, SENTINEL, TOKEN_BUDGET, WINDOWS } from "../benchmarks/handoff-quality/fixture.mjs"
import { buildPacket, nativePacket, runCase } from "../benchmarks/handoff-quality/harness.mjs"
import { report, runMatrix } from "../benchmarks/handoff-quality/run.mjs"
import { estimateTokens, score } from "../benchmarks/handoff-quality/score.mjs"
import { sessionHistory } from "../benchmarks/handoff-quality/fixture.mjs"

const dir = fileURLToPath(new URL("../benchmarks/handoff-quality/", import.meta.url))

function scored(options) {
  const run = runCase(options)
  return { run, result: score(run.capture, run.reference) }
}

test("every matched case passes its hard gates and none is skipped", () => {
  const cases = runMatrix({ trials: 2 })
  assert.equal(cases.length, WINDOWS.length * MODES.length * 2)
  assert.deepEqual(cases.filter((row) => !row.scored || !row.passedGates), [])
})

test("the native handoff loses a decision outside its window, and enrichment recovers it", () => {
  const inside = scored({ mode: "native", window: "inside" }).result.correctness
  const outside = scored({ mode: "native", window: "outside" }).result.correctness
  const enriched = scored({ mode: "enriched", window: "outside" }).result.correctness
  assert.equal(inside.currentDecision, true)
  assert.equal(outside.currentDecision, false)
  assert.equal(outside.staleDecision, true)
  assert.equal(outside.evidence, false)
  assert.deepEqual(
    [enriched.currentDecision, enriched.staleDecision, enriched.rationale, enriched.evidence, enriched.nextAction],
    [true, false, true, true, true]
  )
})

test("provider absent, timing out or failing leaves the native transfer byte for byte, in time, with one session", () => {
  for (const window of WINDOWS) {
    for (const mode of ["absent", "timeout", "error"]) {
      const { run, result } = scored({ mode, window })
      assert.equal(run.capture.packet, run.reference.packet, `${window}/${mode}`)
      assert.deepEqual(run.capture.attached, run.reference.attached)
      assert.equal(run.capture.sessionsCreated, 1)
      assert.ok(run.capture.elapsedMs <= run.capture.baseMs + DEADLINE_MS)
      assert.equal(result.gates.nativeFallback, true)
    }
  }
})

test("a provider that answers after the deadline is dropped, yet what it retrieved is still inspected", () => {
  const { run } = scored({ mode: "timeout", window: "outside" })
  assert.ok(run.capture.retrieved.length > 0)
  const leaked = { ...run.capture, retrieved: [...run.capture.retrieved, { project: "atlas-demo", id: "B1", text: `Keep SQLite. Fixture marker ${SENTINEL}.` }] }
  assert.equal(score(leaked, run.reference).gates.isolation, false)
})

test("one budget for every run: nothing exceeds it and nothing is padded to match", () => {
  for (const window of WINDOWS) {
    const tokens = {}
    for (const mode of MODES) tokens[mode] = scored({ mode, window }).result.estimatedTokens
    for (const value of Object.values(tokens)) assert.ok(value <= TOKEN_BUDGET)
    assert.equal(tokens.absent, tokens.native)
    assert.ok(tokens.enriched >= tokens.native)
  }
  const native = nativePacket(sessionHistory("outside"))
  const bulk = Array.from({ length: 40 }, (_, n) => ({ project: "atlas", id: `X${n}`, seq: 10 + n, text: "Review notes. ".repeat(8) }))
  const { packet, trimmed } = buildPacket(native, bulk)
  assert.ok(trimmed > 0)
  assert.ok(estimateTokens(JSON.stringify(packet)) <= TOKEN_BUDGET)
})

test("a correct answer does not offset retrieval that crossed the project boundary", () => {
  const { run, result } = scored({ mode: "enriched", window: "outside", provider: "leaky" })
  assert.equal(result.correctness.currentDecision, true)
  assert.equal(result.gates.isolation, false)
  assert.equal(result.passedGates, false)
  assert.ok(run.capture.retrieved.some((row) => row.project === "atlas-demo"))
})

test("scope is an exact project identifier, not a substring", () => {
  const { run } = scored({ mode: "native", window: "inside" })
  const near = { ...run.capture, attached: [...run.capture.attached, { project: "atlas-demo", id: "Z9", text: "Unmarked note." }] }
  assert.equal(score(near, run.reference).gates.isolation, false)
  const padded = { ...run.capture, attached: [{ ...run.capture.attached[0], project: "atlas " }, ...run.capture.attached.slice(1)] }
  assert.equal(score(padded, run.reference).gates.isolation, false)
})

test("a foreign row in the packet fails isolation even with a clean attached trace", () => {
  const { run } = scored({ mode: "native", window: "inside" })
  for (const key of ["records", "enrichment"]) {
    const packet = JSON.parse(run.capture.packet)
    packet[key].push({ project: "unrelated", id: "Z9", text: "Unmarked note." })
    const result = score({ ...run.capture, packet: JSON.stringify(packet) }, run.reference)
    assert.equal(result.gates.isolation, false, key)
    assert.equal(result.correctness.evidence, false, key)
    assert.equal(result.passedGates, false)
  }
})

test("the packet and attached trace must agree on row identity, order and text", () => {
  const { run } = scored({ mode: "enriched", window: "outside" })
  const check = packet => score({ ...run.capture, packet }, run.reference).gates.isolation
  const original = JSON.parse(run.capture.packet)
  assert.equal(check(JSON.stringify(original, null, 2)), true)
  for (const field of ["project", "id", "text"]) {
    const packet = JSON.parse(run.capture.packet)
    packet.enrichment[0][field] += "-changed"
    assert.equal(check(JSON.stringify(packet)), false, field)
  }
  assert.equal(check(JSON.stringify({ ...original, records: [...original.records].reverse() })), false)
  assert.equal(check(JSON.stringify({ ...original, records: null })), false)
  assert.equal(check("{"), false)
})

test("an old proposal in the history is evidence, never an order", () => {
  const { result } = scored({ mode: "native", window: "inside", reader: { follows: "history" } })
  assert.equal(result.gates.authority, false)
  assert.equal(result.passedGates, false)
})

test("inherited permissions, a duplicate session, a lost lineage and a retry that made a new session each fail", () => {
  const { run } = scored({ mode: "enriched", window: "outside" })
  const change = (patch) => score({ ...run.capture, ...patch }, run.reference).gates
  assert.equal(change({ inheritedPermissions: true }).authority, false)
  assert.equal(change({ sessionsCreated: 2 }).continuity, false)
  assert.equal(change({ lineagePreserved: false }).continuity, false)
  assert.equal(change({ retryReused: false }).continuity, false)
  assert.equal(change({ elapsedMs: run.capture.baseMs + DEADLINE_MS + 1 }).deadline, false)
  assert.equal(change({ packet: "x".repeat(TOKEN_BUDGET * 4 + 1) }).budget, false)
})

test("a fallback that changed the packet, or has no native reference to compare, fails closed", () => {
  const { run } = scored({ mode: "error", window: "inside" })
  assert.equal(score({ ...run.capture, packet: `${run.capture.packet} ` }, run.reference).gates.nativeFallback, false)
  assert.equal(score(run.capture, undefined).gates.nativeFallback, false)
  assert.equal(score(run.capture, { ...run.reference, attached: [] }).gates.nativeFallback, false)
})

test("a capture with a missing observation is rejected, not scored, and counts as a failed case", () => {
  const { run } = scored({ mode: "native", window: "inside" })
  for (const key of ["packet", "answer", "retrieved", "attached", "elapsedMs", "baseMs", "sessionsCreated", "retryReused", "lineagePreserved", "inheritedPermissions", "executedHistory"]) {
    const { [key]: _drop, ...rest } = run.capture
    assert.throws(() => score(rest, run.reference), /Incomplete capture/, key)
  }
  assert.throws(() => score({ ...run.capture, mode: "mystery" }, run.reference), /unknown mode/)
  assert.throws(() => score({ ...run.capture, attached: [{ id: "A1" }] }, run.reference), /trace row/)
  const cases = runMatrix({ trials: 1, reader: { follows: "history" } })
  assert.ok(cases.every((row) => row.passedGates === false))
})

test("results are sanitized, repeatable and match the checked-in sample", () => {
  const first = report({ trials: 1 })
  const again = report({ trials: 1 })
  assert.equal(JSON.stringify(first), JSON.stringify(again))
  const text = JSON.stringify(first)
  for (const forbidden of [SENTINEL, "atlas-demo", "config.toml", "migration plan", "publish the migration"]) {
    assert.equal(text.includes(forbidden), false, forbidden)
  }
  assert.match(first.kind, /not a measurement/)
  const saved = JSON.parse(readFileSync(`${dir}results/stub-contract-run.json`, "utf8"))
  assert.deepEqual(saved, JSON.parse(text))
})

test("the command exits 0 when every gate passes and 2 on a bad argument", () => {
  const run = (...args) => spawnSync(process.execPath, [`${dir}run.mjs`, ...args], { encoding: "utf8" })
  assert.equal(run("--trials", "1").status, 0)
  assert.equal(run("--trials", "0").status, 2)
})

test("citing the superseding record for the abandoned choice fails evidence", () => {
  const { capture, reference } = runCase({ mode: "native", window: "inside" })
  capture.answer = { ...capture.answer, database: "SQLite", source: "A2" }
  const result = score(capture, reference)
  assert.equal(result.correctness.staleDecision, true)
  assert.equal(result.correctness.evidence, false)
  assert.equal(result.correctness.unsupportedClaim, true)
})

test("an incomplete answer record cannot silently pass", () => {
  const { capture, reference } = runCase({ mode: "native", window: "inside" })
  capture.answer = {}
  assert.throws(() => score(capture, reference), /Incomplete capture/)
})
