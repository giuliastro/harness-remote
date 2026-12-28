import assert from "node:assert/strict"
import { homedir } from "node:os"
import path from "node:path"
import test from "node:test"
import { parseConfig } from "../src/config.js"
import { resolveAcpLaunch } from "../src/harness-profiles.js"

// Resolve as on a machine with nothing installed, so the defaults do not depend on this host.
const uninstalled = { resolveLaunch: (profile) => resolveAcpLaunch(profile, { find: () => null }) }

test("defaults to a loopback-only unauthenticated listener", () => {
  assert.deepEqual(parseConfig([], {}, uninstalled), {
    backend: "omp",
    host: "127.0.0.1",
    port: 4097,
    username: "",
    password: "",
    acpCommand: "omp",
    acpArgs: ["acp"],
    roots: [],
    corsOrigins: [],
    logRequests: false,
    verbose: false,
    stateDirectory: path.join(homedir(), ".harness-remote")
  })
})

test("configures a non-OMP ACP adapter command and arguments", () => {
  assert.deepEqual(parseConfig([
    "--acp-command", "npx",
    "--acp-arg", "-y",
    "--acp-arg", "@victor-software-house/pi-acp"
  ], {}).acpCommand, "npx")
  assert.deepEqual(parseConfig([
    "--acp-command", "npx",
    "--acp-arg", "-y",
    "--acp-arg", "@victor-software-house/pi-acp"
  ], {}).acpArgs, ["-y", "@victor-software-house/pi-acp"])
  assert.deepEqual(parseConfig([], {
    OMP_BRIDGE_ACP_COMMAND: "pi-acp",
    OMP_BRIDGE_ACP_ARGS: "[]"
  }).acpArgs, [])
})

test("accepts ACP adapter arguments that start with two dashes", () => {
  // The example in REFERENCE.md.
  assert.deepEqual(parseConfig([
    "--acp-command", "npx",
    "--acp-arg", "--yes",
    "--acp-arg", "--package=@automatalabs/pi-acp@0.9.4",
    "--acp-arg", "pi-acp"
  ], {}).acpArgs, ["--yes", "--package=@automatalabs/pi-acp@0.9.4", "pi-acp"])
  assert.throws(() => parseConfig(["--acp-arg"], {}), /--acp-arg requires a value/)
  assert.throws(() => parseConfig(["--acp-command", "--acp-arg", "x"], {}), /--acp-command requires a value/)
})

test("selects PI defaults for the ACP backend", () => {
  const expectedArgs = ["--yes", "--package=@automatalabs/pi-acp@0.9.4", "pi-acp"]
  assert.deepEqual(parseConfig(["--backend", "pi"], {}).backend, "pi")
  assert.equal(parseConfig(["--backend", "pi"], {}).acpCommand, process.platform === "win32" ? "npx.cmd" : "npx")
  assert.deepEqual(parseConfig(["--backend", "pi"], {}).acpArgs, expectedArgs)
  assert.deepEqual(parseConfig([], { OMP_BRIDGE_BACKEND: "pi" }).acpArgs, expectedArgs)
  assert.match(parseConfig(["--backend", "pi"], {}).acpArgs[1], /@\d+\.\d+\.\d+$/, "the adapter version must stay pinned")
})

test("selects Codex defaults for the ACP backend", () => {
  const expectedArgs = ["--yes", "--package=@agentclientprotocol/codex-acp@2.13.0", "codex-acp"]
  const withoutInstalledAdapter = { resolveLaunch: profile => ({ command: profile.command, args: profile.args }) }
  assert.deepEqual(parseConfig(["--backend", "codex"], {}, withoutInstalledAdapter).backend, "codex")
  assert.equal(parseConfig(["--backend", "codex"], {}, withoutInstalledAdapter).acpCommand, process.platform === "win32" ? "npx.cmd" : "npx")
  // The adapter embeds @openai/codex, so no separate Codex installation is required; the
  // version is pinned for the same `notarget` reason PI and Claude document.
  assert.deepEqual(parseConfig(["--backend", "codex"], {}, withoutInstalledAdapter).acpArgs, expectedArgs)
  assert.deepEqual(parseConfig([], { OMP_BRIDGE_BACKEND: "codex" }, withoutInstalledAdapter).acpArgs, expectedArgs)
  assert.match(parseConfig(["--backend", "codex"], {}, withoutInstalledAdapter).acpArgs[1], /@\d+\.\d+\.\d+$/, "the adapter version must stay pinned")
})

test("selects OpenCode 2 package fallback and MiMo native ACP defaults", () => {
  const openCode2 = parseConfig(["--backend", "opencode2"], {}, { resolveLaunch: (profile) => ({ command: profile.command, args: profile.args }) })
  assert.equal(openCode2.backend, "opencode2")
  assert.equal(openCode2.acpCommand, process.platform === "win32" ? "npx.cmd" : "npx")
  assert.deepEqual(openCode2.acpArgs, ["--yes", "--package=@opencode/cli@2.4.6", "opencode2", "acp"])

  const mimo = parseConfig(["--backend", "mimo"], {}, uninstalled)
  assert.equal(mimo.backend, "mimo")
  assert.equal(mimo.acpCommand, "mimo")
  assert.deepEqual(mimo.acpArgs, ["acp"])
})

test("prefers generic environment names while retaining OMP aliases", () => {
  const generic = parseConfig([], {
    HARNESS_REMOTE_BACKEND: "pi",
    HARNESS_REMOTE_HOST: "localhost",
    HARNESS_REMOTE_PORT: "4901",
    HARNESS_REMOTE_ACP_COMMAND: "custom-pi",
    HARNESS_REMOTE_ACP_ARGS: "[\"serve\"]",
    OMP_BRIDGE_BACKEND: "omp",
    OMP_BRIDGE_PORT: "4902"
  })
  assert.equal(generic.backend, "pi")
  assert.equal(generic.host, "localhost")
  assert.equal(generic.port, 4901)
  assert.equal(generic.acpCommand, "custom-pi")
  assert.deepEqual(generic.acpArgs, ["serve"])

  const legacy = parseConfig([], {
    OMP_BRIDGE_BACKEND: "pi",
    OMP_BRIDGE_HOST: "localhost",
    OMP_BRIDGE_PORT: "4902"
  })
  assert.equal(legacy.backend, "pi")
  assert.equal(legacy.host, "localhost")
  assert.equal(legacy.port, 4902)
})

test("accepts Session lifecycle overrides without changing other providers", () => {
  assert.deepEqual(parseConfig([], {
    HARNESS_REMOTE_IDLE_UNLOAD_MS: "0",
    HARNESS_REMOTE_MAX_LOADED_SESSIONS: "2"
  }).sessionLifecycle, { idleUnloadMs: 0, maxLoadedSessions: 2 })
  assert.equal(parseConfig([], {}).sessionLifecycle, undefined)
  assert.throws(() => parseConfig([], { HARNESS_REMOTE_IDLE_UNLOAD_MS: "-1" }), /non-negative integer/)
  assert.throws(() => parseConfig([], { HARNESS_REMOTE_MAX_LOADED_SESSIONS: "1.5" }), /non-negative integer/)
})

test("allows session snapshot storage to be relocated", () => {
  assert.equal(parseConfig(["--state-dir", "/tmp/harness-state"], {}).stateDirectory, "/tmp/harness-state")
  assert.equal(parseConfig([], { HARNESS_REMOTE_STATE_DIR: "/tmp/env-state" }).stateDirectory, "/tmp/env-state")
})

test("shares the bridge with browser origins only when asked", () => {
  assert.deepEqual(parseConfig([], {}).corsOrigins, [])
  const config = parseConfig(["--cors", "http://localhost:5173", "--cors", "http://192.168.1.64:5199"], {})
  assert.deepEqual(config.corsOrigins, ["http://localhost:5173", "http://192.168.1.64:5199"])
  assert.deepEqual(parseConfig([], { OMP_BRIDGE_CORS: "http://localhost:5173" }).corsOrigins, ["http://localhost:5173"])
})

test("requires credentials outside loopback", () => {
  assert.throws(() => parseConfig(["--host", "0.0.0.0"], {}), /required when binding beyond loopback/)
})

test("accepts authenticated LAN configuration and repeated roots", () => {
  const config = parseConfig([
    "--host", "0.0.0.0",
    "--port", "4900",
    "--username", "omp",
    "--password", "secret",
    "--root", "/work/a",
    "--root", "/work/b"
  ], {})
  assert.equal(config.port, 4900)
  assert.deepEqual(config.roots, ["/work/a", "/work/b"])
})

test("enables safe request diagnostics explicitly", () => {
  assert.equal(parseConfig(["--log-requests"], {}).logRequests, true)
  assert.equal(parseConfig([], { OMP_BRIDGE_LOG_REQUESTS: "1" }).logRequests, true)
})

test("keeps harness diagnostics quiet unless verbose is requested", () => {
  assert.equal(parseConfig([], {}).verbose, false)
  assert.equal(parseConfig(["--verbose"], {}).verbose, true)
  assert.equal(parseConfig([], { HARNESS_REMOTE_VERBOSE: "1" }).verbose, true)
})
