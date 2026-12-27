/**
 * What an ACP tool update says the call produced, in the one shape the app renders.
 *
 * The protocol leaves room for several: a plain `rawOutput` string, an object that wraps the text
 * (OpenCode's `{ output }`, an MCP result), text blocks in `content`, file changes as `diff` blocks,
 * and - Codex - output streamed through `_meta` while the final update carries only an exit code.
 */

/** Long-running commands can stream without end; the newest part is the one worth keeping. */
const STREAMED_OUTPUT_LIMIT = 100_000
const DIFF_TEXT_LIMIT = 20_000
const DIFF_CONTEXT_LINES = 3

function textBlocks(blocks) {
  if (!Array.isArray(blocks)) return ""
  return blocks.flatMap((block) => {
    const inner = block?.type === "content" ? block.content : block
    return inner?.type === "text" && typeof inner.text === "string" ? [inner.text] : []
  }).join("")
}

function readableRawOutput(raw) {
  if (typeof raw === "string") return raw
  if (!raw || typeof raw !== "object") return ""
  if (Array.isArray(raw)) return textBlocks(raw)
  if (typeof raw.output === "string") return raw.output
  return textBlocks(raw.content) || textBlocks(raw.result?.content)
    || (typeof raw.error === "string" ? raw.error : typeof raw.error?.message === "string" ? raw.error.message : "")
}

function isBareExitCode(raw) {
  return Boolean(raw) && typeof raw === "object" && Object.keys(raw).every((key) => key === "exit_code" || key === "exitCode")
}

export function toolOutput(update) {
  const readable = readableRawOutput(update.rawOutput) || textBlocks(update.content)
  if (readable) return readable
  const raw = update.rawOutput
  if (raw === undefined || raw === null || raw === "" || isBareExitCode(raw)) return ""
  return typeof raw === "string" ? raw : JSON.stringify(raw)
}

/** A piece of a running command's output, to append to what already arrived. */
export function toolOutputChunk(update) {
  const chunk = update._meta?.terminal_output_delta ?? update._meta?.terminal_output
  return typeof chunk?.data === "string" ? chunk.data : ""
}

export function appendToolOutput(current, chunk) {
  const next = `${typeof current === "string" ? current : ""}${chunk}`
  return next.length > STREAMED_OUTPUT_LIMIT ? next.slice(-STREAMED_OUTPUT_LIMIT) : next
}

/** OpenCode sends the whole file on both sides of an edit; what changed is all a reader needs. */
function aroundTheChange(before, after) {
  const removed = before.split("\n")
  const added = after.split("\n")
  const shortest = Math.min(removed.length, added.length)
  let head = 0
  while (head < shortest && removed[head] === added[head]) head += 1
  let tail = 0
  while (tail < shortest - head && removed[removed.length - 1 - tail] === added[added.length - 1 - tail]) tail += 1
  const from = Math.max(0, head - DIFF_CONTEXT_LINES)
  const cut = Math.max(0, tail - DIFF_CONTEXT_LINES)
  const keep = (lines) => lines.slice(from, lines.length - cut).join("\n").slice(0, DIFF_TEXT_LIMIT)
  return { before: keep(removed), after: keep(added) }
}

/** File changes carried as `diff` blocks: Codex names the files and their edits nowhere else. */
export function toolDiffs(update) {
  if (!Array.isArray(update.content)) return []
  return update.content.flatMap((block) => block?.type === "diff" && typeof block.path === "string"
    ? [{
      path: block.path,
      ...aroundTheChange(typeof block.oldText === "string" ? block.oldText : "", typeof block.newText === "string" ? block.newText : "")
    }]
    : [])
}
