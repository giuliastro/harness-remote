import assert from "node:assert/strict"
import test from "node:test"
import { scanLinesBackward } from "../src/backward-line-scan.js"

function fileHandle(bytes) {
  const reads = { bytes: 0, lowest: bytes.length }
  const handle = {
    async read(buffer, offset, length, position) {
      reads.bytes += length
      reads.lowest = Math.min(reads.lowest, position)
      return { bytesRead: bytes.copy(buffer, offset, position, position + length) }
    }
  }
  return { reads, handle }
}

async function scan(bytes, options) {
  const { reads, handle } = fileHandle(bytes)
  const lines = []
  for await (const { line, offset } of scanLinesBackward(handle, { from: bytes.length, ...options })) lines.push([line.toString(), offset])
  return { reads, lines }
}

test("a bounded scan skips the partial line below minOffset and keeps the whole ones above it", async () => {
  const { lines } = await scan(Buffer.from("prefix-fragment\nwhole-one\nwhole-two\n"), { minOffset: 5 })
  assert.deepEqual(lines, [["whole-two", 26], ["whole-one", 16]])
})

test("a line that starts exactly at minOffset is kept", async () => {
  const { lines } = await scan(Buffer.from("old\nkept\nnew\n"), { minOffset: 4 })
  assert.deepEqual(lines, [["new", 9], ["kept", 4]])
})

test("an unbounded scan still yields the first line of the file", async () => {
  const { lines } = await scan(Buffer.from("first\nsecond\n"), {})
  assert.deepEqual(lines, [["second", 6], ["first", 0]])
})
