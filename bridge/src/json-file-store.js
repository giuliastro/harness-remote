import { randomUUID } from "node:crypto"
import { mkdir, open, readFile, rename, rm } from "node:fs/promises"
import path from "node:path"

// Flush the directory entry left by rename(), otherwise the rename itself may not
// survive a power loss even though the file contents were synced. Windows cannot
// fsync a directory (EPERM), and some filesystems reject it too, so this is
// best-effort: the file sync before rename is the part callers rely on to fail
// the write, and reporting failure after a successful rename would be wrong.
// shortcut: dir sync is best-effort and skipped on win32; upgrade only if a
// platform offers a usable directory flush.
async function syncDirectory(directory) {
  if (process.platform === "win32") return
  let handle
  try {
    handle = await open(directory, "r")
    await handle.sync()
  } catch {
    // Unsupported on this filesystem; the synced file contents still hold.
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

export class JsonFileStore {
  #filePath
  #stateDirectory
  #warn
  #serialPromise = Promise.resolve()

  constructor({ filePath, stateDirectory, warn } = {}) {
    if (!filePath) throw new Error("JsonFileStore requires filePath")
    this.#filePath = filePath
    this.#stateDirectory = stateDirectory ?? path.dirname(filePath)
    this.#warn = warn
  }

  get path() {
    return this.#filePath
  }

  get stateDirectory() {
    return this.#stateDirectory
  }

  serial(operation) {
    const next = this.#serialPromise.then(operation, operation)
    this.#serialPromise = next.catch(() => undefined)
    return next
  }

  async read({ onCorrupt = "backup", onError } = {}) {
    try {
      const text = await readFile(this.#filePath, "utf8")
      return JSON.parse(text)
    } catch (error) {
      if (error?.code === "ENOENT") return null
      if (error instanceof SyntaxError && onCorrupt === "backup") {
        const backup = `${this.#filePath}.corrupt-${Date.now()}`
        await rename(this.#filePath, backup)
        const name = path.basename(this.#filePath)
        this.#warn?.(`JSON file ${name} was malformed and has been preserved at ${backup}`, backup)
        return null
      }
      // onError handler should either throw or return a parsed fallback value.
      if (typeof onError === "function") return onError(error)
      throw error
    }
  }

  async write(data, { mode = 0o600, pretty = false } = {}) {
    await mkdir(this.#stateDirectory, { recursive: true })
    const temporary = `${this.#filePath}.${process.pid}.${randomUUID()}.tmp`
    const content = pretty ? `${JSON.stringify(data, null, 2)}\n` : JSON.stringify(data)
    // Sync before rename so a resolved write (e.g. the ledger's "pending") is on
    // disk, not just in the page cache, before the caller acts on it. The handle
    // is closed before rename (required on Windows) and the temp file removed on
    // any failure, leaving the previously persisted file untouched.
    let handle
    try {
      handle = await open(temporary, "w", mode)
      await handle.writeFile(content, "utf8")
      await handle.sync()
      await handle.close()
      handle = undefined
      await rename(temporary, this.#filePath)
    } catch (error) {
      await handle?.close().catch(() => undefined)
      await rm(temporary, { force: true }).catch(() => undefined)
      throw error
    }
    await syncDirectory(path.dirname(this.#filePath))
  }
}
