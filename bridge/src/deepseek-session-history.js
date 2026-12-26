import { open, readdir, readFile, stat } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import * as zlib from "node:zlib"
import { BoundedLru } from "./bounded-lru.js"
import { transcriptWeight } from "./transcript-cache.js"

const ZSTD_MAGIC = 0xfd2fb528
const SESSION_FILE = "session.v4.jsonl.zstd"
const ZSTD_FRAME_MARKER = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const ACTIVITY_EVENTS = new Set(["user/message", "assistant/message", "tool/result"])

async function readActivityAt(file) {
  if (typeof zlib.zstdDecompressSync !== "function") return undefined
  const handle = await open(file, "r")
  try {
    const { size } = await handle.stat()
    const tail = Buffer.allocUnsafe(Math.min(size, 256 * 1024))
    const { bytesRead } = await handle.read(tail, 0, tail.length, size - tail.length)
    const buffer = tail.subarray(0, bytesRead)
    let cursor = buffer.length
    while (cursor > 0) {
      const start = buffer.lastIndexOf(ZSTD_FRAME_MARKER, cursor - 1)
      if (start < 0) break
      const end = zstdFrameEnd(buffer, start)
      cursor = start
      if (!end) continue
      try {
        const record = JSON.parse(zlib.zstdDecompressSync(buffer.subarray(start, end), { maxOutputLength: 4 * 1024 * 1024 }))
        if (!ACTIVITY_EVENTS.has(record?.type) || !Number.isFinite(record.time) || record.time <= 0) continue
        if (record.type === "user/message" && record.data?.source?.kind !== "user") continue
        return record.time
      } catch {
        // The tail can start in the middle of a frame or end in a frame still being appended.
      }
    }
    return undefined
  } finally {
    await handle.close()
  }
}

function zstdFrameEnd(buffer, start) {
  if (start + 5 > buffer.length || buffer.readUInt32LE(start) !== ZSTD_MAGIC) return undefined
  let offset = start + 4
  const descriptor = buffer[offset++]
  const contentSizeFlag = (descriptor >> 6) & 3
  const singleSegment = (descriptor >> 5) & 1
  const checksum = (descriptor >> 2) & 1
  const dictionaryFlag = descriptor & 3
  if (!singleSegment) offset += 1
  offset += dictionaryFlag === 3 ? 4 : dictionaryFlag
  let contentSizeBytes = [0, 2, 4, 8][contentSizeFlag]
  if (contentSizeFlag === 0 && singleSegment) contentSizeBytes = 1
  offset += contentSizeBytes
  if (offset > buffer.length) return undefined
  while (true) {
    if (offset + 3 > buffer.length) return undefined
    const header = buffer[offset] | (buffer[offset + 1] << 8) | (buffer[offset + 2] << 16)
    offset += 3
    const last = header & 1
    const type = (header >> 1) & 3
    const size = header >> 3
    offset += type === 1 ? 1 : size
    if (offset > buffer.length) return undefined
    if (last) break
  }
  if (checksum) offset += 4
  return offset <= buffer.length ? offset : undefined
}

/**
 * DSH appends one complete JSON line per zstd frame. Node's zstd helpers decode only the first
 * frame, so walk the frame headers instead of guessing at magic-byte boundaries inside compressed
 * data. A file written by an older DSH version simply fails to parse and falls back to ACP replay.
 */
export function decodeDeepseekJournal(buffer) {
  if (typeof zlib.zstdDecompressSync !== "function" || buffer.length < 4 || buffer.readUInt32LE(0) !== ZSTD_MAGIC) return undefined
  const chunks = []
  let offset = 0
  while (offset < buffer.length) {
    const end = zstdFrameEnd(buffer, offset)
    if (!end || end <= offset) return undefined
    try {
      chunks.push(zlib.zstdDecompressSync(buffer.subarray(offset, end)))
    } catch {
      return undefined
    }
    offset = end
  }
  return Buffer.concat(chunks).toString("utf8")
}

function recordTime(record) {
  return Number.isFinite(record?.time) ? record.time : Date.now()
}

function contentParts(content, messageID, toolParts) {
  if (typeof content === "string") {
    return content ? [{ id: `${messageID}:text:0`, messageID, type: "text", text: content }] : []
  }
  if (!Array.isArray(content)) return []
  const parts = []
  content.forEach((item, index) => {
    if (item?.type === "text" && typeof item.text === "string" && item.text) {
      parts.push({ id: `${messageID}:text:${index}`, messageID, type: "text", text: item.text })
      return
    }
    if (item?.type === "reasoning" && typeof item.text === "string" && item.text) {
      parts.push({ id: `${messageID}:reasoning:${index}`, messageID, type: "reasoning", text: item.text })
      return
    }
    if (item?.type === "tool-call" && typeof item.id === "string" && item.id) {
      const part = {
        id: `${messageID}:tool:${index}`,
        messageID,
        type: "tool",
        tool: typeof item.name === "string" && item.name ? item.name : "tool",
        callID: item.id,
        state: {
          status: "incomplete",
          input: toolInput(item.arguments),
          title: typeof item.name === "string" ? item.name : undefined,
          time: {}
        }
      }
      toolParts.set(item.id, part)
      parts.push(part)
    }
  })
  return parts
}

/** The journal keeps a call's arguments as the JSON text the model wrote; the app reads fields. */
function toolInput(value) {
  if (typeof value !== "string") return value
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === "object" ? parsed : value
  } catch {
    return value
  }
}

function toolResultText(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .filter((item) => item?.type === "text" && typeof item.text === "string")
    .map((item) => item.text)
    .join("\n")
}

function modelFromAssistant(message) {
  const providerID = typeof message?.source?.provider === "string" ? message.source.provider : ""
  const modelID = typeof message?.source?.model === "string" ? message.source.model : ""
  return providerID && modelID ? { providerID, modelID } : undefined
}

/**
 * The DSH journal is append-only and records the visible conversation as `user/message`,
 * `assistant/message`, and `tool/result` entries. Context that DSH injects for itself (time,
 * skills, tool jobs, goals) is a user-role message with a different source kind; it must not open
 * a turn the user never wrote. Tool calls live inside the assistant message and their results
 * arrive later, so they are joined back into that message's Activity part.
 */
export function deepseekJournalMessages(text, sessionID) {
  const messages = []
  const toolParts = new Map()
  let model
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue
    let record
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    if (record?.type === "assistant/message") {
      const message = record.data?.message
      const messageID = typeof message?.id === "string" && message.id ? message.id : `${sessionID}:assistant:${record.seq}`
      const parts = contentParts(message?.content, messageID, toolParts)
      const created = recordTime(record)
      for (const part of parts) {
        if (part.type === "tool") part.state.time = { ...part.state.time, start: created }
      }
      const currentModel = modelFromAssistant(message)
      if (currentModel) model = currentModel
      if (parts.length === 0) continue
      messages.push({
        info: { id: messageID, role: "assistant", sessionID, time: { created } },
        parts
      })
      continue
    }
    if (record?.type === "tool/result") {
      const message = record.data?.message
      const part = toolParts.get(message?.toolCallId)
      if (!part) continue
      const output = toolResultText(message?.content)
      part.state.status = message?.isError === true ? "error" : "completed"
      if (output) part.state.output = output
      part.state.time = { ...part.state.time, end: recordTime(record) }
      continue
    }
    if (record?.type !== "user/message") continue
    if (record.data?.source?.kind !== "user") continue
    const messageID = typeof record.data?.id === "string" && record.data.id
      ? record.data.id
      : `${sessionID}:user:${record.seq}`
    const parts = contentParts(record.data?.content, messageID, toolParts)
    if (parts.length === 0) continue
    messages.push({
      info: { id: messageID, role: "user", sessionID, time: { created: recordTime(record) } },
      parts
    })
  }
  return { messages, model }
}

async function readJournal(file) {
  try {
    return decodeDeepseekJournal(await readFile(file))
  } catch (error) {
    if (error?.code === "ENOENT") return undefined
    throw error
  }
}

function defaultSessionRoot() {
  return path.join(process.env.DSH_HOME || path.join(homedir(), ".dsh"), "sessions")
}

// Parsed journals are the resident cost: the weight budget governs (same 24MB as TranscriptCache,
// weighed with the same helper) and the entry cap only stops a flood of tiny journals. Eviction is
// safe - a miss re-reads and re-parses the journal, and a caller holding the old array keeps it.
// The file index holds only an id and a path, so it gets live-session-status's generous cap; a miss
// there just rescans. When one scan discovers more sessions than the cap holds, the index is known
// to be incomplete: the scan hands its discovered paths to the locates already waiting on it (so an
// entry evicted later in that same scan is still found), and it leaves indexedAt at 0 so the next
// miss rescans immediately instead of being throttled into a spurious empty history for 1s.
const DEFAULT_MAX_CACHE_ENTRIES = 64
const DEFAULT_MAX_CACHE_WEIGHT = 24 * 1024 * 1024
const MAX_SESSION_FILES = 32_768

export function createDeepseekHistoryLoader(
  sessionRoot = defaultSessionRoot(),
  {
    maxEntries = DEFAULT_MAX_CACHE_ENTRIES,
    maxWeight = DEFAULT_MAX_CACHE_WEIGHT,
    maxSessionFiles = MAX_SESSION_FILES
  } = {}
) {
  const files = new BoundedLru({ maxEntries: maxSessionFiles })
  const cache = new BoundedLru({
    maxEntries,
    maxWeight,
    weightOf: (journal) => transcriptWeight(journal.messages)
  })
  let indexRead
  let indexedAt = 0
  // Session ids whose locate is currently waiting on (or about to start) a scan. A scan captures
  // their paths as it walks, because inserting the rest of the tree may evict them from the bounded
  // index before the scan even finishes.
  const pendingLocateIDs = new Set()

  async function locateSession(sessionID) {
    if (!/^[A-Za-z0-9._-]+$/.test(sessionID)) return undefined
    const known = files.get(sessionID)
    if (known) return known
    pendingLocateIDs.add(sessionID)
    try {
      if (!indexRead && Date.now() - indexedAt >= 1_000) {
        indexRead = readdir(sessionRoot, { recursive: true, withFileTypes: true }).then((entries) => {
          const found = new Map()
          let discovered = 0
          for (const entry of entries) {
            if (!entry.isFile() || entry.name !== SESSION_FILE) continue
            const parent = entry.parentPath ?? entry.path
            if (!parent) continue
            discovered += 1
            const id = path.basename(parent)
            const file = path.join(parent, entry.name)
            files.set(id, file)
            if (pendingLocateIDs.has(id)) found.set(id, file)
          }
          indexedAt = discovered > maxSessionFiles ? 0 : Date.now()
          return found
        }).finally(() => { indexRead = undefined })
      }
      const found = await indexRead
      return files.get(sessionID) ?? found?.get(sessionID)
    } catch (error) {
      if (error?.code === "ENOENT") return undefined
      throw error
    } finally {
      pendingLocateIDs.delete(sessionID)
    }
  }

  async function loadJournal(sessionID) {
    const file = await locateSession(sessionID)
    if (!file) return undefined
    const info = await stat(file)
    const cached = cache.get(sessionID)
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached
    const text = await readJournal(file)
    if (text === undefined) return undefined
    const parsed = deepseekJournalMessages(text, sessionID)
    const value = { ...parsed, mtimeMs: info.mtimeMs, size: info.size }
    cache.set(sessionID, value)
    return value
  }

  const loadDeepseekHistory = async (sessionID) => (await loadJournal(sessionID))?.messages ?? []

  loadDeepseekHistory.page = async (sessionID, { limit = 100, before } = {}) => {
    const journal = await loadJournal(sessionID)
    if (!journal) return undefined
    const boundedLimit = Math.max(1, Math.min(500, Number(limit) || 100))
    const end = before ? journal.messages.findIndex((message) => message?.info?.id === before) : journal.messages.length
    const safeEnd = end >= 0 ? end : journal.messages.length
    const start = Math.max(0, safeEnd - boundedLimit)
    return {
      messages: journal.messages.slice(start, safeEnd),
      before: start > 0 ? journal.messages[start]?.info?.id ?? null : null,
      hasMore: start > 0,
      ...(journal.model ? { model: journal.model } : {})
    }
  }

  loadDeepseekHistory.activityAt = async (sessionID) => {
    const file = await locateSession(sessionID)
    return file ? readActivityAt(file) : undefined
  }

  return loadDeepseekHistory
}
