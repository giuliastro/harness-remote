import { open, readdir, stat } from "node:fs/promises"
import path from "node:path"
import { scanLinesBackward } from "./backward-line-scan.js"
import { claudeJournalPath, defaultClaudeProjectsRoot, isSafeSessionFileName } from "./live-session-status.js"

// The newest message is near the end; a long tool result can push it back, but not this far.
const ACTIVITY_SCAN_BYTES = 4 * 1024 * 1024
const INDEX_RESCAN_MS = 30_000

/** Find a Session's transcript: the direct `projects/<cwd>/<id>.jsonl` path first, then an index. */
export function createClaudeTranscriptLocator({ projectsRoot = defaultClaudeProjectsRoot(), now = () => Date.now() } = {}) {
  const located = new Map()
  let indexedAt = 0
  let indexing

  async function rebuildIndex() {
    indexedAt = now()
    let directories = []
    try {
      directories = await readdir(projectsRoot, { withFileTypes: true })
    } catch {
      return
    }
    for (const directory of directories) {
      if (!directory.isDirectory()) continue
      let files = []
      try {
        files = await readdir(path.join(projectsRoot, directory.name))
      } catch {
        continue
      }
      for (const file of files) {
        if (file.endsWith(".jsonl")) located.set(file.slice(0, -6), path.join(projectsRoot, directory.name, file))
      }
    }
  }

  async function locate(sessionID, cwd) {
    const direct = claudeJournalPath(projectsRoot, cwd, sessionID)
    for (const candidate of [direct, located.get(sessionID)]) {
      if (!candidate) continue
      try {
        if ((await stat(candidate)).isFile()) return candidate
      } catch {
        // Moved or removed; the index below finds it again.
      }
    }
    if (now() - indexedAt < INDEX_RESCAN_MS) return undefined
    indexing ??= rebuildIndex().finally(() => { indexing = undefined })
    await indexing
    return located.get(sessionID)
  }

  return async (sessionID, cwd) => isSafeSessionFileName(sessionID) ? locate(sessionID, cwd) : undefined
}

/**
 * When a Claude Code Session last had a turn: the timestamp of its newest user or assistant record.
 *
 * Claude Code's own session listing reports the transcript file's modification time. Claude Desktop
 * appends bookkeeping records (`last-prompt`, `cost-state`, `tools-used`, titles) whenever it opens,
 * closes or archives a Session, so months-old conversations read as used an hour ago. Only a message
 * is activity. Results are cached per file size and modification time, so a listing poll re-reads
 * only the transcripts that changed.
 */
export function createClaudeSessionActivityReader({ projectsRoot, now, locate = createClaudeTranscriptLocator({ projectsRoot, now }) } = {}) {
  const cache = new Map()

  async function lastMessageAt(file, size) {
    const handle = await open(file, "r")
    try {
      for await (const { line } of scanLinesBackward(handle, { from: size, minOffset: size - ACTIVITY_SCAN_BYTES })) {
        // Cheap prefilter: bookkeeping lines carry no message timestamp worth parsing.
        if (!line.includes('"timestamp"')) continue
        let record
        try {
          record = JSON.parse(line.toString("utf8"))
        } catch {
          continue
        }
        if (record?.type !== "user" && record?.type !== "assistant") continue
        const timestamp = Date.parse(record.timestamp ?? "")
        if (Number.isFinite(timestamp) && timestamp > 0) return timestamp
      }
    } finally {
      await handle.close()
    }
    return undefined
  }

  return async function claudeSessionActivityAt(sessionID, cwd) {
    const file = await locate(sessionID, cwd)
    if (!file) return undefined
    const { size, mtimeMs } = await stat(file)
    const cached = cache.get(file)
    if (cached && cached.size === size && cached.mtimeMs === mtimeMs) return cached.at
    const at = await lastMessageAt(file, size)
    cache.set(file, { size, mtimeMs, at })
    return at
  }
}

/**
 * The permission mode a Claude Code Session last ran a turn in, wherever that turn was sent from.
 * Claude Code records it on each user message (`permissionMode`) but the ACP adapter reopens every
 * Session in its default mode, so without this a Session used in Auto read as Manual here.
 * Returns `{ modeId, at }`, `at` being when that message was sent.
 */
export function createClaudeSessionModeReader({ projectsRoot, now, locate = createClaudeTranscriptLocator({ projectsRoot, now }) } = {}) {
  const cache = new Map()
  return async function claudeSessionMode(sessionID, cwd) {
    const file = await locate(sessionID, cwd)
    if (!file) return undefined
    const { size, mtimeMs } = await stat(file)
    const cached = cache.get(file)
    if (cached && cached.size === size && cached.mtimeMs === mtimeMs) return cached.mode
    let mode
    const handle = await open(file, "r")
    try {
      for await (const { line } of scanLinesBackward(handle, { from: size, minOffset: size - ACTIVITY_SCAN_BYTES })) {
        if (!line.includes('"permissionMode"')) continue
        let record
        try {
          record = JSON.parse(line.toString("utf8"))
        } catch {
          continue
        }
        if (typeof record?.permissionMode !== "string" || !record.permissionMode) continue
        const at = Date.parse(record.timestamp ?? "")
        mode = { modeId: record.permissionMode, at: Number.isFinite(at) ? at : 0 }
        break
      }
    } finally {
      await handle.close()
    }
    cache.set(file, { size, mtimeMs, mode })
    return mode
  }
}
