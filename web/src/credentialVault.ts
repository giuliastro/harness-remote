import { Capacitor, registerPlugin } from "@capacitor/core"
import { removeLegacyServerProfiles } from "./serverProfiles"
import {
  isDesktopLocalMachine,
  loadWorkspaceMachines,
  persistWorkspaceMachines,
  setNativePasswords,
  type WorkspaceMachine
} from "./workspaceMachines"

/** Android Keystore-backed password store (native-android/SecureCredentialsPlugin.java). */
export type SecureCredentialsPlugin = {
  /** `available` is false when the Keystore cannot be used on this device. */
  load(): Promise<{ available: boolean; passwords: Record<string, string> }>
  replace(options: { passwords: Record<string, string> }): Promise<void>
}

const SecureCredentials = registerPlugin<SecureCredentialsPlugin>("SecureCredentials")

let activePlugin: SecureCredentialsPlugin | null = null

function passwordsOf(machines: readonly WorkspaceMachine[]): Record<string, string> {
  const passwords: Record<string, string> = {}
  for (const machine of machines) {
    const password = machine.config.password.trim()
    if (password && !isDesktopLocalMachine(machine)) passwords[machine.id] = password
  }
  return passwords
}

/**
 * Run before the first render. On Android it moves every saved password into the native store and
 * blanks it in localStorage; anywhere else, or when the store is unusable, it does nothing and
 * passwords stay where they always were.
 */
export async function initNativeCredentials(
  options: { platform?: string; plugin?: SecureCredentialsPlugin } = {}
): Promise<void> {
  if ((options.platform ?? Capacitor.getPlatform()) !== "android") return
  const plugin = options.plugin ?? SecureCredentials
  try {
    const stored = await plugin.load()
    if (!stored.available) return
    // Plaintext still in localStorage comes from an earlier release and wins over a stale native copy.
    // Passwords of machines no longer in the list are dropped here.
    const machines = loadWorkspaceMachines()
    const passwords: Record<string, string> = {}
    for (const machine of machines) {
      const password = machine.config.password.trim() || stored.passwords[machine.id]
      if (password) passwords[machine.id] = password
    }
    await plugin.replace({ passwords })
    setNativePasswords(new Map(Object.entries(passwords)))
    activePlugin = plugin
    if (machines.some((machine) => machine.config.password)) persistWorkspaceMachines(machines)
    removeLegacyServerProfiles()
  } catch {
    // shortcut: the native store failed, so passwords stay in app storage as before; retried next launch.
    console.warn("Secure credential store unavailable; saved passwords stay in app storage")
  }
}

export function nativeCredentialsActive(): boolean {
  return activePlugin !== null
}

/**
 * Save the passwords of the machine list. Resolves only once the native store holds them, so the
 * caller may then write the list to localStorage without them.
 */
export async function storeMachinePasswords(machines: readonly WorkspaceMachine[]): Promise<void> {
  if (!activePlugin) return
  const passwords = passwordsOf(machines)
  await activePlugin.replace({ passwords })
  setNativePasswords(new Map(Object.entries(passwords)))
}
