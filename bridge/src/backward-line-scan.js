const BACKWARD_READ_BYTES = 64 * 1024

/**
 * Yield the lines of an open file handle newest-first without loading it, in backward 64k
 * chunks. Each yield is `{ line, offset, chunkEnd }`: the raw line bytes (no trailing `\n`),
 * the byte offset the line starts at, and the end offset of the chunk being scanned (the
 * cursor value the chunk was read back from, for callers whose stop condition depends on
 * how far back the scan has reached). `minOffset` is the lowest offset a yielded line may start
 * at; the partial line below it is skipped. Breaking out of the loop stops the scan; the caller
 * keeps owning the handle.
 */
export async function* scanLinesBackward(handle, { from, minOffset = 0 }) {
  const floor = Math.max(0, minOffset)
  let cursor = from
  let carry = Buffer.alloc(0)
  // One byte below the floor tells whether a line starting at the floor is whole.
  const stop = Math.max(0, floor - 1)
  while (cursor > stop) {
    const start = Math.max(stop, cursor - BACKWARD_READ_BYTES)
    const chunk = Buffer.allocUnsafe(cursor - start)
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, start)
    const data = carry.length > 0
      ? Buffer.concat([chunk.subarray(0, bytesRead), carry])
      : chunk.subarray(0, bytesRead)

    let lineEnd = data.length
    // The carry has no newline in it, so only the bytes just read need searching.
    for (let index = bytesRead - 1; index >= 0; index -= 1) {
      if (data[index] !== 0x0a) continue
      const lineStart = index + 1
      if (lineStart < lineEnd) yield { line: data.subarray(lineStart, lineEnd), offset: start + lineStart, chunkEnd: cursor }
      lineEnd = index
    }

    if (start === stop) {
      if (floor === 0 && lineEnd > 0) yield { line: data.subarray(0, lineEnd), offset: 0, chunkEnd: cursor }
      cursor = stop
    } else {
      carry = lineEnd > 0 ? Buffer.from(data.subarray(0, lineEnd)) : Buffer.alloc(0)
      cursor = start
    }
  }
}
