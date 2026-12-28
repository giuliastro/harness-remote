import type { ServerConfig } from "./types"

/** Storage keys of the 2.x server profiles. The app no longer reads them, but an upgraded install
    can still hold them, passwords included, so the crash-recovery reset in storageKeys.ts and
    `removeLegacyServerProfiles` must be able to clear them. */
export const LEGACY_STORAGE_KEY = "opencode.remote.server"
export const ACTIVE_BACKEND_STORAGE_KEY = "opencode.remote.backend"
export const BACKEND_STORAGE_KEYS = {
  opencode: "opencode.remote.server.opencode",
  opencode2: "opencode.remote.server.opencode2",
  omp: "opencode.remote.server.omp",
  pi: "opencode.remote.server.pi",
  claude: "opencode.remote.server.claude",
  codex: "opencode.remote.server.codex",
  copilot: "opencode.remote.server.copilot",
  mimo: "opencode.remote.server.mimo",
  deepseek: "opencode.remote.server.deepseek",
  antigravity: "opencode.remote.server.antigravity"
} as const

export const SERVER_PROFILES_STORAGE_KEY = "opencode.remote.serverProfiles"
export const ACTIVE_PROFILE_STORAGE_KEY = "opencode.remote.activeServerProfile"

export type SavedServerProfile = {
  id: string
  name: string
  config: ServerConfig
}

/** The 2.x server profiles keep passwords in localStorage and nothing reads them any more. Platforms
    that move passwords into a secure store call this once the move succeeded. */
export function removeLegacyServerProfiles(): void {
  for (const key of [LEGACY_STORAGE_KEY, SERVER_PROFILES_STORAGE_KEY, ...Object.values(BACKEND_STORAGE_KEYS)]) localStorage.removeItem(key)
}
