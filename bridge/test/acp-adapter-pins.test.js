import assert from "node:assert/strict"
import test from "node:test"
import { HARNESS_PROFILES } from "../src/harness-profiles.js"

// Pin changes must be deliberate and reviewable: npx --yes --package=<name>@<version> <binary>.
const PACKAGED_ADAPTERS = {
  pi: ["@automatalabs/pi-acp", "pi-acp"],
  claude: ["@agentclientprotocol/claude-agent-acp", "claude-agent-acp"],
  codex: ["@agentclientprotocol/codex-acp", "codex-acp"],
  deepseek: ["@openma/deepseek-harness-acp", "dsh-acp"],
  opencode2: ["@opencode/cli", "opencode2"]
}

test("packaged ACP adapters use explicit immutable versions and their advertised binary", () => {
  for (const [id, [pkg, binary]] of Object.entries(PACKAGED_ADAPTERS)) {
    const profile = HARNESS_PROFILES[id]
    assert.ok(profile, id)
    assert.equal(profile.args[0], "--yes", id)
    assert.match(profile.args[1], new RegExp("^--package=" + pkg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "@\\d+\\.\\d+\\.\\d+$"), id)
    assert.equal(profile.args[2], binary, id)
    assert.equal(profile.adapterCommand, binary, id)
  }
})

test("only PI opts into ACP permission auto-approval", () => {
  for (const [id, profile] of Object.entries(HARNESS_PROFILES)) {
    assert.equal(profile.permissionMode, id === "pi" ? "allow" : "prompt", id)
  }
})
