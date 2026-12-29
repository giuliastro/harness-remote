/** Normalize a daemon payload: native transports can deliver it as text or wrapped in `data`. */
export function unwrapPayload(value: unknown): unknown {
  let candidate = value
  for (let pass = 0; pass < 3; pass += 1) {
    if (typeof candidate === "string") {
      const text = candidate.replace(/^\uFEFF/, "").trim()
      if (!text) return candidate
      try {
        candidate = JSON.parse(text)
        continue
      } catch {
        return candidate
      }
    }
    if (candidate && typeof candidate === "object" && "data" in candidate) {
      candidate = (candidate as { data?: unknown }).data
      continue
    }
    break
  }
  return candidate
}
