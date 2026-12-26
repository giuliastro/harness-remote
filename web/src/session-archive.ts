import { useEffect, useSyncExternalStore } from "react"
import { api } from "./api"
import type { ServerConfig } from "./types"

/**
 * Sessions put away on their own machine, so every client shows the same list. `null` for a machine
 * means its gateway has no archive (an older version): the button is then not offered at all.
 */
type ArchiveState = ReadonlyMap<string, ReadonlySet<string>>

let state: ArchiveState = new Map()
// What each machine last reported, and the changes it has not confirmed yet. A change shows at once
// and is laid over every answer until its own request ends, so a slow link never hides a click.
const reported = new Map<string, ReadonlySet<string>>()
const pending = new Map<string, { machineID: string; archived: boolean }>()
const listeners = new Set<() => void>()
// A slow read must not undo a change the user made after it started.
let writes = 0

function publish(response: unknown) {
  if (!response || typeof response !== "object") return
  const { machineID, sessions } = response as { machineID?: unknown; sessions?: unknown }
  if (typeof machineID !== "string" || !Array.isArray(sessions)) return
  // Same shape as the Session row and open-Session key: machine:agent:session.
  const keys = new Set(sessions.map((entry) => `${machineID}:${entry.agentID}:${entry.sessionID}`))
  reported.set(machineID, keys)
  show(machineID)
}

function show(machineID: string) {
  const known = reported.get(machineID)
  if (!known) return
  const keys = new Set(known)
  for (const [key, change] of pending) {
    if (change.machineID !== machineID) continue
    if (change.archived) keys.add(key)
    else keys.delete(key)
  }
  const current = state.get(machineID)
  if (current && current.size === keys.size && [...keys].every((key) => current.has(key))) return
  state = new Map(state).set(machineID, keys)
  for (const listener of listeners) listener()
}

async function refresh(config: ServerConfig) {
  const started = writes
  try {
    const response = await api.listArchivedSessions(config)
    if (started === writes) publish(response)
  } catch { /* offline or no archive support: keep what is known */ }
}

export async function setSessionArchived(config: ServerConfig, machineID: string, agentID: string, sessionID: string, archived: boolean) {
  const key = `${machineID}:${agentID}:${sessionID}`
  const change = { machineID, archived }
  pending.set(key, change)
  show(machineID)
  writes += 1
  try {
    const response = await api.setSessionArchived(config, { agentID, sessionID, archived })
    const known = reported.get(machineID)
    if (known) {
      // Answers can arrive out of order, so only this change is taken from this answer.
      const keys = new Set(known)
      if (archived) keys.add(key)
      else keys.delete(key)
      reported.set(machineID, keys)
    } else publish(response)
  } finally {
    writes += 1
    // A newer change to the same Session keeps its own mark.
    if (pending.get(key) === change) pending.delete(key)
    show(machineID)
  }
}

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export const archiveSnapshot = (): ArchiveState => state

export function useArchiveState(): ArchiveState {
  return useSyncExternalStore(subscribe, archiveSnapshot, archiveSnapshot)
}

/** Reads each online machine now, when the app is shown again, and once a minute. */
export function useArchiveSync(configs: ServerConfig[]) {
  const signature = JSON.stringify(configs.map(({ host, port, username, password }) => [host, port, username, password]))
  useEffect(() => {
    const read = () => { if (!document.hidden) for (const config of configs) void refresh(config) }
    read()
    const timer = window.setInterval(read, 60_000)
    document.addEventListener("visibilitychange", read)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener("visibilitychange", read)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature])
}
