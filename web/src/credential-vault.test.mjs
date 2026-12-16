import assert from "node:assert/strict"

const store = new Map()
globalThis.localStorage = {
  getItem: (key) => store.get(key) ?? null,
  setItem: (key, value) => { store.set(key, String(value)) },
  removeItem: (key) => { store.delete(key) },
  clear: () => store.clear()
}

const { initNativeCredentials, nativeCredentialsActive, storeMachinePasswords } = await import("./credentialVault.ts")
const { loadWorkspaceMachines, persistWorkspaceMachines, WORKSPACE_MACHINES_STORAGE_KEY } = await import("./workspaceMachines.ts")

const machine = (id, password) => ({ id, name: id, config: { backend: "opencode", host: `${id}.example`, port: 4097, username: "harness", password } })
const legacySecret = "legacy-plaintext-secret"
const seed = () => {
  localStorage.clear()
  persistWorkspaceMachines([machine("m1", legacySecret), machine("m2", "")])
  localStorage.setItem("opencode.remote.serverProfiles", JSON.stringify([{ config: { password: legacySecret } }]))
}
const fakePlugin = (initial = {}, overrides = {}) => {
  const calls = { replace: [] }
  return {
    calls,
    async load() { return { available: true, passwords: initial } },
    async replace(options) { calls.replace.push(options.passwords) },
    ...overrides
  }
}
const stored = () => localStorage.getItem(WORKSPACE_MACHINES_STORAGE_KEY)

// Not Android, or a Keystore that cannot be used, or one that fails to take the passwords: nothing
// moves and nothing is lost, so the app behaves exactly as before.
seed()
await initNativeCredentials({ platform: "web", plugin: fakePlugin() })
assert.equal(nativeCredentialsActive(), false)
const unavailable = fakePlugin({}, { load: async () => ({ available: false, passwords: {} }) })
await initNativeCredentials({ platform: "android", plugin: unavailable })
assert.equal(nativeCredentialsActive(), false)
const failing = fakePlugin({}, { replace: async () => { throw new Error("keystore") } })
await initNativeCredentials({ platform: "android", plugin: failing })
assert.equal(nativeCredentialsActive(), false)
assert.equal(loadWorkspaceMachines()[0].config.password, legacySecret, "a failed move must not drop the password")
assert.equal(stored().includes(legacySecret), true)

// A working store takes the legacy plaintext first, then localStorage is rewritten without it.
const plugin = fakePlugin({ m1: "stale-native-copy", gone: "orphan" })
await initNativeCredentials({ platform: "android", plugin })
assert.equal(nativeCredentialsActive(), true)
assert.deepEqual(plugin.calls.replace, [{ m1: legacySecret }], "legacy plaintext wins; machines no longer saved are dropped")
assert.equal(stored().includes(legacySecret), false)
assert.equal(localStorage.getItem("opencode.remote.serverProfiles"), null)
assert.equal(loadWorkspaceMachines().find((item) => item.id === "m1").config.password, legacySecret, "the app still sees the password")

// Saving: native first, then localStorage stays blank while the app keeps seeing the new password.
const next = [machine("m1", " rotated "), machine("m3", "third")]
await storeMachinePasswords(next)
assert.deepEqual(plugin.calls.replace.at(-1), { m1: "rotated", m3: "third" })
persistWorkspaceMachines(next)
assert.equal(/rotated|third/.test(stored()), false)
assert.deepEqual(loadWorkspaceMachines().map((item) => item.config.password), ["rotated", "third"])

// A store that rejects must leave the previous passwords visible to the app.
plugin.replace = async () => { throw new Error("disk full") }
await assert.rejects(storeMachinePasswords([machine("m1", "never-saved")]))
assert.deepEqual(loadWorkspaceMachines().map((item) => item.config.password), ["rotated", "third"])

console.log("credential vault tests passed")
