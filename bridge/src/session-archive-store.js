import path from "node:path"
import { JsonFileStore } from "./json-file-store.js"

const VERSION = 1
const MAX_ID_LENGTH = 512

function invalid(message) {
  const error = new Error(message)
  error.code = "invalid_request"
  return error
}

function boundedID(value, label) {
  const id = typeof value === "string" ? value.trim() : ""
  if (!id) throw invalid(`${label} is required`)
  if (id.length > MAX_ID_LENGTH) throw invalid(`${label} is too long`)
  return id
}

/**
 * Which native Sessions the user put away, so every client of this machine shows the same list.
 * This is a display preference only: archiving never stops, closes or changes the native Session.
 */
export class SessionArchiveStore {
  #store
  #entries
  #loading

  constructor({ stateDirectory }) {
    this.#store = new JsonFileStore({ filePath: path.join(stateDirectory, "session-archive.json"), stateDirectory })
  }

  async #load() {
    if (this.#entries) return this.#entries
    this.#loading ??= this.#store.read().then((saved) => {
      const entries = new Map()
      for (const entry of Array.isArray(saved?.sessions) ? saved.sessions : []) {
        if (typeof entry?.agentID !== "string" || typeof entry?.sessionID !== "string") continue
        entries.set(`${entry.agentID}\u0000${entry.sessionID}`, entry)
      }
      this.#entries = entries
      return entries
    }).finally(() => { this.#loading = undefined })
    return this.#loading
  }

  async list() {
    return [...(await this.#load()).values()]
  }

  async set({ agentID, sessionID, archived } = {}) {
    const agent = boundedID(agentID, "agentID")
    const session = boundedID(sessionID, "sessionID")
    if (typeof archived !== "boolean") throw invalid("archived must be true or false")
    return this.#store.serial(async () => {
      const next = new Map(await this.#load())
      const key = `${agent}\u0000${session}`
      if (next.has(key) === archived) return [...next.values()]
      if (archived) next.set(key, { agentID: agent, sessionID: session, archivedAt: new Date().toISOString() })
      else next.delete(key)
      // Memory follows disk, so a failed write never reports a Session as archived.
      await this.#store.write({ version: VERSION, sessions: [...next.values()] })
      this.#entries = next
      return [...next.values()]
    })
  }
}
