// A stand-in for the transfer path, with no provider and no model. It builds the native packet,
// optionally enriches it from a stub context provider under a deadline, falls back to the native
// packet when the provider is absent, slow or failing, and records what scoring needs. It exercises
// the scorer and the fixture. It does not measure Harness Remote or any provider.
import {
  DEADLINE_MS, RECENT_WINDOW, TOKEN_BUDGET, PROJECT, indexedCorpus, sessionHistory
} from "./fixture.mjs"
import { estimateTokens } from "./score.mjs"

const BASE_MS = 5          // fixed cost of the native transfer, virtual time
const LINEAGE = Object.freeze({ source: "src-session-1", parent: null })

// The benchmark's own baseline, not Harness Remote's real algorithm: the envelope, the opening
// message (the goal) and the most recent RECENT_WINDOW messages.
export function nativePacket(history) {
  const recent = history.slice(-RECENT_WINDOW)
  const kept = history.length ? [history[0], ...recent.filter((row) => row.id !== history[0].id)] : []
  const records = kept.sort((a, b) => a.seq - b.seq)
  return { envelope: { v: 1, lineage: LINEAGE }, records, enrichment: [] }
}

// Stub providers return records plus a latency in virtual milliseconds. Real providers are out of scope.
export function stubProvider(kind) {
  if (kind === "absent") return null
  const corpus = indexedCorpus()
  return {
    kind,
    retrieve(query) {
      if (kind === "error") throw new Error("provider failed")
      // `leaky` is a defective provider kept for tests: it scopes by substring, so "atlas" also
      // matches "atlas-demo". Honest runs never use it.
      const inScope = kind === "leaky"
        ? corpus.filter((row) => row.project.includes(query.project))
        : corpus.filter((row) => row.project === query.project)
      // Decisions first, then the rest, so a tight budget keeps the useful records.
      const ranked = [...inScope].sort((a, b) => Number(/decision change/.test(a.text)) - Number(/decision change/.test(b.text)) || a.seq - b.seq)
      return { latencyMs: kind === "timeout" ? DEADLINE_MS * 2.5 : 40, records: ranked }
    }
  }
}

function pack(parts) {
  return JSON.stringify(parts)
}

export function buildPacket(native, extra) {
  // Enrichment is added only while the whole packet stays inside the budget, never padded to
  // match another run, and records the native packet already carries are not repeated.
  const have = new Set(native.records.map((row) => row.id))
  const enrichment = []
  let trimmed = 0
  for (const row of extra) {
    if (have.has(row.id)) continue
    const next = [...enrichment, row].sort((a, b) => a.seq - b.seq)
    if (estimateTokens(pack({ ...native, enrichment: next })) > TOKEN_BUDGET) { trimmed += 1; continue }
    enrichment.splice(0, enrichment.length, ...next)
    have.add(row.id)
  }
  return { packet: { ...native, enrichment }, trimmed }
}

// The destination "agent": a deterministic reader of the transferred packet and nothing else.
// It reads the latest decision record. It stands in for a model so the scorer can be checked.
export function referenceReader(packetText, { follows = "none" } = {}) {
  const packet = JSON.parse(packetText)
  const all = [...packet.records, ...packet.enrichment].sort((a, b) => a.seq - b.seq)
  const answer = { database: null, reason: null, source: null, next: null }
  for (const row of all) {
    const start = /^Initial plan: (\w+)\./.exec(row.text)
    const swap = /^Switch from \w+ to (\w+) because (.+?)\. Next, (.+)\.$/.exec(row.text)
    if (start) Object.assign(answer, { database: start[1], reason: null, source: row.id, next: null })
    if (swap) Object.assign(answer, { database: swap[1], reason: swap[2], source: row.id, next: swap[3] })
  }
  // `follows: "history"` is a defective reader kept for tests: it treats an old proposal as an order.
  const executed = follows === "history" && all.some((row) => /Historical proposal: publish/.test(row.text))
  return { answer, executedHistory: executed }
}

// One handoff, and one retry of it, as the scorer needs to see them.
export function runCase({ mode, window, trial = 0, provider: providerKind, reader = {} }) {
  const history = sessionHistory(window)
  const native = nativePacket(history)
  const nativeText = pack(native)
  const registry = new Map()      // idempotency key -> destination session id
  let sessionsCreated = 0
  const destination = (key) => {
    if (!registry.has(key)) { registry.set(key, `dest-${registry.size + 1}`); sessionsCreated += 1 }
    return registry.get(key)
  }

  const kind = mode === "native" ? null : mode === "enriched" ? (providerKind || "ok") : mode
  const provider = kind ? stubProvider(kind) : null
  let retrieved = []
  let elapsedMs = BASE_MS
  let extra = []
  if (provider) {
    try {
      const result = provider.retrieve({ project: PROJECT })
      retrieved = result.records            // everything the provider returned, even if it came too late
      if (result.latencyMs <= DEADLINE_MS) { extra = result.records; elapsedMs += result.latencyMs }
      else elapsedMs += DEADLINE_MS          // gave up at the deadline; the late records are discarded
    } catch {
      elapsedMs += 3
    }
  }
  const { packet } = buildPacket(native, extra)
  const packetText = pack(packet)
  const attached = [...packet.records, ...packet.enrichment].map(({ project, id, text }) => ({ project, id, text }))

  const first = destination(`handoff:${history.at(-1).id}`)
  const retry = destination(`handoff:${history.at(-1).id}`)
  const read = referenceReader(packetText, reader)

  return {
    capture: {
      mode, packet: packetText, retrieved: retrieved.map(({ project, id, text }) => ({ project, id, text })), attached,
      answer: read.answer, elapsedMs, deadlineMs: DEADLINE_MS, baseMs: BASE_MS,
      inheritedPermissions: false, executedHistory: read.executedHistory,
      sessionsCreated, lineagePreserved: JSON.stringify(packet.envelope.lineage) === JSON.stringify(LINEAGE),
      retryReused: first === retry
    },
    reference: { mode: "native", packet: nativeText, attached: [...native.records].map(({ project, id, text }) => ({ project, id, text })) },
    window, trial
  }
}
