import assert from "node:assert/strict"
import test from "node:test"
import { HARNESS_PROFILES } from "../src/harness-profiles.js"

// Pin changes must be deliberate and reviewable: npx --yes --package=<name>@<version> <binary>.
const PACKAGED_ADAPTERS = {
  pi: ["@automatalabs/pi-acp", "0.9.4", "pi-acp"],
  claude: ["@agentclientprotocol/claude-agent-acp", "0.115.1", "claude-agent-acp"],
  codex: ["@agentclientprotocol/codex-acp", "2.13.0", "codex-acp"],
  deepseek: ["@openma/deepseek-harness-acp", "0.4.43", "dsh-acp"],
  opencode2: ["@opencode/cli", "2.4.6", "opencode2"]
}

test("packaged ACP adapters use explicit immutable versions and their advertised binary", () => {
  for (const [id, [pkg, version, binary]] of Object.entries(PACKAGED_ADAPTERS)) {
    const profile = HARNESS_PROFILES[id]
    assert.ok(profile, id)
    assert.equal(profile.args[0], "--yes", id)
    assert.match(profile.args[1], new RegExp("^--package=" + pkg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "@\\d+\\.\\d+\\.\\d+$"), id)
    assert.equal(profile.args[1], `--package=${pkg}@${version}`, id)
    assert.equal(profile.args[2], binary, id)
    assert.equal(profile.adapterCommand, binary, id)
  }
})

test("ACP permission modes default to PI Auto and Ask elsewhere, with per-session controls", () => {
  for (const [id, profile] of Object.entries(HARNESS_PROFILES)) {
    assert.equal(profile.permissionMode, id === "pi" ? "allow" : "prompt", id)
    assert.equal(profile.capabilities.permissions, true, id)
    // Native modes are listed when the adapter advertises them; otherwise the bridge supplies
    // per-Session Ask/Auto for ACP permission requests (PI uses this even though its mode is not native).
    assert.equal(profile.capabilities.sessionModes, true, id)
  }
})
