/**
 * Turns successive `/session/status` snapshots of one harness into turn outcomes.
 *
 * Only an observed edge counts: a Session must be seen working before it can be reported ready or
 * failed. The first snapshot of a harness is a baseline, so opening the app never announces the
 * Sessions that were already idle, and a Session absent from a snapshot is left alone rather than
 * read as finished. One turn produces at most one outcome, however many polls observe its end.
 */
export type SessionOutcome = { kind: "ready" | "failed"; sessionID: string }

type SessionStatusSnapshot = Record<string, { type?: string } | string | undefined>
type SessionTrace = { type: string; outcome?: "ready" | "failed" }

const WORKING = new Set(["busy", "retry", "starting", "working", "running", "listening"])
const FAILED = new Set(["error", "failed"])

export function sessionStatusType(value: SessionStatusSnapshot[string]): string {
  const raw = typeof value === "string" ? value : value?.type
  return typeof raw === "string" ? raw.trim().toLowerCase() : ""
}

export class SessionOutcomeTracker {
  private readonly scopes = new Map<string, Map<string, SessionTrace>>()

  /** Record a snapshot for one harness scope and return the turns that just ended in it. */
  observe(scope: string, snapshot: SessionStatusSnapshot): SessionOutcome[] {
    const previous = this.scopes.get(scope)
    const next = new Map<string, SessionTrace>()
    const outcomes: SessionOutcome[] = []
    for (const [sessionID, value] of Object.entries(snapshot)) {
      const status = sessionStatusType(value)
      if (!status) continue
      const before = previous?.get(sessionID)
      const beforeStatus = before?.type ?? ""
      let outcome = before?.outcome
      const working = WORKING.has(status)
      // Listening is a continuation of the turn that started the background work, not a new turn.
      // A real working edge clears the previous outcome so the next end is announced; listening
      // keeps it, so an idle edge that arrived just before the background work cannot post Ready
      // twice when the work finally ends.
      if (working && status !== "listening") outcome = undefined
      next.set(sessionID, { type: status, ...(outcome ? { outcome } : {}) })
      if (!beforeStatus || !WORKING.has(beforeStatus) || working) continue
      if (FAILED.has(status)) {
        outcomes.push({ kind: "failed", sessionID })
        next.set(sessionID, { type: status, outcome: "failed" })
        continue
      }
      if (outcome === "ready" && beforeStatus === "listening") continue
      outcomes.push({ kind: "ready", sessionID })
      next.set(sessionID, { type: status, outcome: "ready" })
    }
    // Keep a working Session that dropped out of this snapshot: a status list can omit a Session for
    // one read, and forgetting it would lose the end of its turn.
    if (previous) {
      for (const [sessionID, trace] of previous) {
        if (!next.has(sessionID) && WORKING.has(trace.type)) next.set(sessionID, trace)
      }
    }
    this.scopes.set(scope, next)
    return outcomes
  }

  /** Forget scopes that no longer exist (machine removed, harness gone). */
  retain(scopes: Iterable<string>): void {
    const keep = new Set(scopes)
    for (const scope of [...this.scopes.keys()]) if (!keep.has(scope)) this.scopes.delete(scope)
  }

  hasWork(scope: string): boolean {
    const statuses = this.scopes.get(scope)
    if (!statuses) return false
    for (const trace of statuses.values()) if (WORKING.has(trace.type)) return true
    return false
  }
}
