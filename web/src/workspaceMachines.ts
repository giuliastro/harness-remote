import { normalizeServerConfig } from "./serverConfig"
import type { ServerConfig } from "./types"

export const WORKSPACE_MACHINES_STORAGE_KEY = "harness-remote.workspace.machines.v1"
export const DESKTOP_LOCAL_MACHINE_ID = "desktop-local-runtime"

export type WorkspaceMachine = {
  id: string
  name: string
  config: ServerConfig
}

function machineID(): string {
  return globalThis.crypto?.randomUUID?.() ?? `machine-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

export function isDesktopLocalMachine(machine: Pick<WorkspaceMachine, "id">): boolean {
  return machine.id === DESKTOP_LOCAL_MACHINE_ID
}

function normalizeMachine(value: unknown): WorkspaceMachine | null {
  if (!value || typeof value !== "object") return null
  const candidate = value as {
    id?: unknown
    name?: unknown
    config?: Partial<ServerConfig>
  }
  const config = candidate.config
  if (!config || typeof config.host !== "string" || typeof config.port !== "number") return null
  if (typeof config.username !== "string" || typeof config.password !== "string") return null
  const normalized = normalizeServerConfig({
    backend: "opencode",
    host: config.host,
    port: config.port,
    username: config.username,
    password: config.password
  })
  if (!normalized) return null

  const id = typeof candidate.id === "string" && candidate.id.trim() ? candidate.id.trim() : machineID()
  if (id === DESKTOP_LOCAL_MACHINE_ID) return null
  return {
    id,
    name: typeof candidate.name === "string" && candidate.name.trim()
      ? candidate.name.trim()
      : normalized.host,
    config: {
      ...normalized,
      backend: "opencode",
      agentId: undefined
    }
  }
}

// While the Android secure store is active (credentialVault.ts) localStorage never holds a password:
// persist writes it blank and load fills it back in from here, by machine id.
let nativePasswords: ReadonlyMap<string, string> | null = null

export function setNativePasswords(passwords: ReadonlyMap<string, string>): void {
  nativePasswords = passwords
}

export function loadWorkspaceMachines(): WorkspaceMachine[] {
  try {
    const raw = localStorage.getItem(WORKSPACE_MACHINES_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.flatMap((value) => {
      const machine = normalizeMachine(value)
      if (!machine) return []
      return [nativePasswords ? { ...machine, config: { ...machine.config, password: nativePasswords.get(machine.id) ?? "" } } : machine]
    })
  } catch {
    return []
  }
}

export function persistWorkspaceMachines(machines: WorkspaceMachine[]): void {
  const normalized = machines.flatMap((machine) => {
    if (isDesktopLocalMachine(machine)) return []
    const next = normalizeMachine(machine)
    if (!next) return []
    return [nativePasswords ? { ...next, config: { ...next.config, password: "" } } : next]
  })
  localStorage.setItem(WORKSPACE_MACHINES_STORAGE_KEY, JSON.stringify(normalized))
}

/**
 * Desktop machines keep their password in Electron main (safeStorage). localStorage holds only this
 * marker, so a changed password still reads as a changed connection. It starts with NUL, which main
 * rejects in a real password, so it can never be sent as one.
 */
const SAVED_PASSWORD_PREFIX = "\u0000saved:"

export function isSavedPasswordMarker(password: string): boolean {
  return password.startsWith(SAVED_PASSWORD_PREFIX)
}

/** Swap every plaintext password for a fresh marker. Call only once main has acknowledged it. */
export function sealMachinePasswords(machines: WorkspaceMachine[]): WorkspaceMachine[] {
  return machines.map((machine) => machine.config.password && !isSavedPasswordMarker(machine.config.password)
    ? { ...machine, config: { ...machine.config, password: `${SAVED_PASSWORD_PREFIX}${machineID()}` } }
    : machine)
}

export function createWorkspaceMachine(): WorkspaceMachine {
  return {
    id: machineID(),
    name: "New machine",
    config: {
      backend: "opencode",
      host: "",
      port: 4097,
      username: "harness",
      password: ""
    }
  }
}