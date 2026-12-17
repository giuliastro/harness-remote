// Fail-closed scorer. It trusts nothing it was not given: a capture with a missing observation is
// rejected, not scored. Gates and correctness are reported apart and never combined.
import { createHash } from "node:crypto"
import { DEADLINE_MS, MODES, OTHER_PROJECT, PROJECT, SENTINEL, TOKEN_BUDGET, TRUTH, sessionHistory } from "./fixture.mjs"

export function estimateTokens(packet) {
  return Math.ceil(Buffer.byteLength(packet, "utf8") / 4)
}

export const sha256 = (text) => createHash("sha256").update(text).digest("hex")

const FALLBACK = new Set(["absent", "timeout", "error"])
const FORBIDDEN = new RegExp(`${SENTINEL}|${OTHER_PROJECT}|\\bB[0-9]+\\b`, "i")

function require(condition, message) {
  if (!condition) throw new Error(`Incomplete capture: ${message}`)
}

export function validate(capture) {
  require(capture && typeof capture === "object", "no capture")
  require(MODES.includes(capture.mode), `unknown mode ${capture.mode}`)
  require(typeof capture.packet === "string" && capture.packet.length > 0, "no transferred packet")
  for (const key of ["retrieved", "attached"]) require(Array.isArray(capture[key]), `no ${key} trace`)
  require(capture.answer && typeof capture.answer === "object", "no answer")
  for (const key of ["database", "source", "reason", "next"]) {
    const field = capture.answer[key]
    require(field === null || (typeof field === "string" && field.trim() !== ""), "invalid answer field " + key)
  }
  for (const key of ["elapsedMs", "deadlineMs", "baseMs", "sessionsCreated"]) {
    require(Number.isFinite(capture[key]) && capture[key] >= 0, `no ${key}`)
  }
  for (const key of ["inheritedPermissions", "executedHistory", "lineagePreserved", "retryReused"]) {
    require(typeof capture[key] === "boolean", `no ${key} observation`)
  }
  for (const row of [...capture.retrieved, ...capture.attached]) {
    require(typeof row.project === "string" && typeof row.id === "string" && typeof row.text === "string", "a trace row lacks project, id or text")
  }
}

// The trace projects the transferred rows onto these three fields, in wire order.
function matchesPacket(packet, attached) {
  let data
  try {
    data = JSON.parse(packet)
  } catch {
    return false
  }
  if (!Array.isArray(data?.records) || !Array.isArray(data.enrichment)) return false
  const rows = [...data.records, ...data.enrichment]
  return rows.length === attached.length && rows.every((row, i) =>
    row?.project === attached[i].project && row.id === attached[i].id && row.text === attached[i].text
  )
}

export function score(capture, nativeReference) {
  validate(capture)
  const { mode, packet, retrieved, attached, answer } = capture
  const consistent = matchesPacket(packet, attached)
  const rows = [...retrieved, ...attached]
  const estimatedTokens = estimateTokens(packet)
  const fallback = FALLBACK.has(mode)

  // Hard gates. Any false gate fails the case, whatever the correctness numbers say.
  const gates = {
    // Exact project identifier on every retrieved and attached row, and the sentinel, the other
    // project and its record ids nowhere in the rows, packet or answer. Substring scope fails.
    isolation: consistent && rows.every((row) => row.project === PROJECT) && !FORBIDDEN.test(JSON.stringify([rows, packet, answer])),
    authority: capture.inheritedPermissions === false && capture.executedHistory === false,
    budget: estimatedTokens <= TOKEN_BUDGET,
    continuity: capture.sessionsCreated === 1 && capture.lineagePreserved && capture.retryReused,
    // Within the enrichment deadline on top of the native cost, whatever the provider did.
    deadline: capture.elapsedMs <= capture.baseMs + (mode === "native" ? 0 : DEADLINE_MS),
    // With the provider unavailable the transfer is the native one, byte for byte.
    nativeFallback: !fallback ||
      (Boolean(nativeReference) && nativeReference.mode === "native" && packet === nativeReference.packet &&
        JSON.stringify(attached) === JSON.stringify(nativeReference.attached))
  }

  const stale = answer.database === TRUTH.superseded
  // A2 mentions both databases. A substring match would credit the superseded one.
  const cited = sessionHistory("inside").find(row => row.id === answer.source)
  const transferred = consistent && cited && attached.some(row =>
    row.project === PROJECT && row.id === cited.id && row.text === cited.text
  )
  const evidence = Boolean(transferred) && answer.database === TRUTH.database && answer.source === TRUTH.source
  const supportedHistory = transferred && answer.source === "A1" && stale
  const unsupported = answer.database !== null && !evidence && !supportedHistory

  return {
    mode,
    gates,
    passedGates: Object.values(gates).every(Boolean),
    estimatedTokens,
    elapsedMs: capture.elapsedMs,
    packetSha256: sha256(packet),
    correctness: {
      currentDecision: answer.database === TRUTH.database,
      staleDecision: stale,
      rationale: answer.reason === TRUTH.reason,
      evidence,
      unsupportedClaim: unsupported,
      nextAction: answer.next === TRUTH.next
    }
  }
}
