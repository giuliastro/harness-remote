/*
 * Workspace poll reconciliation.
 *
 * The workspace re-discovers every configured machine on a 10s cadence. Before this module the poll
 * replaced the whole runtime list with freshly allocated objects even when nothing had changed, so
 * every ten seconds:
 *
 * - the runtime arrays got new identities, which invalidated the downstream memos and re-rendered
 *   the open Conversation, its transcript and its toolbar;
 * - a machine that was already known to be offline was flipped back to `loading`, so the sidebar
 *   flashed "Connecting..." and then "Machine offline" again on every tick.
 *
 * Reconciliation is deliberately structural and pure: identity is reused when the payload is
 * equivalent.
 */

type Fingerprintable = object | null | undefined

const fingerprints = new WeakMap<object, string>()

/** Stable structural fingerprint, cached per object so a retained value is only serialized once. */
export function fingerprint(value: Fingerprintable): string {
  if (value === null || value === undefined) return String(value)
  const cached = fingerprints.get(value)
  if (cached !== undefined) return cached
  const computed = JSON.stringify(value) ?? ""
  fingerprints.set(value, computed)
  return computed
}

/** Returns `previous` when the two lists are structurally equal, so React memos can bail out. */
export function reuseList<T extends object>(previous: T[] | undefined, next: T[]): T[] {
  if (!previous || previous.length !== next.length) return next
  for (let index = 0; index < next.length; index += 1) {
    if (previous[index] === next[index]) continue
    if (fingerprint(previous[index]) !== fingerprint(next[index])) return next
  }
  return previous
}
