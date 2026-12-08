# ACP adapter upgrade matrix

Tracking: #714. This document records **current repository pins**, not latest published versions. Do not change pins without checking the package registry and release notes.

| Harness | Launch source | Current repository version | Main upgrade risk |
| --- | --- | --- | --- |
| PI | `@automatalabs/pi-acp` | 0.5.0 | session/load replay regression; no native session modes; explicit allow-option auto approval |
| Claude Code | `@agentclientprotocol/claude-agent-acp` | 0.84.0 | embedded Agent SDK model catalog, session/load replay, effort options, steering |
| Codex | `@agentclientprotocol/codex-acp` | 1.13.1 | native account auth, single-writer session lock, reasoning effort, steering |
| DeepSeek Harness | `@openma/deepseek-harness-acp` | 0.4.40 | adapter/embedded runtime behavior, auth and session persistence |
| OpenCode 2 | `@opencode/cli` | 2.0.28 | CLI generation detection, native exports, session replay, model variants |
| Oh My Pi | host `omp acp` | host-managed | journal authority, resume without duplicate replay |
| GitHub Copilot | host `copilot --acp --stdio` | host-managed | SDK model catalog and auth |
| MiMo Code | host `mimo acp` | host-managed | native auth fallback, imported-session duplicates |
| Antigravity | host `agy acp` | host-managed | native ACP capability differences |

Legacy OpenCode HTTP is not an ACP adapter and is excluded from this matrix.

## Upgrade gate (one adapter per PR)

1. Verify latest **stable published** version, release notes, executable name, Node requirement and compatibility with supported operating systems. Record source links and verification date in the PR.
2. Update exactly one package pin or native compatibility contract. Never replace an immutable pin with `latest`.
3. Run the adapter pin tests, bridge tests, type-check/regressions, and Windows/macOS CI.
4. Perform a **real-adapter** smoke test: launch/auth; list/new/load or resume; prompt and streaming; stop; restart and recover history; model/variant switching; permissions and advertised session modes. Test external-writer behavior where supported.
5. Keep a rollback path to the prior pin. If real-adapter verification is unavailable, leave the PR draft and explicitly mark the missing checks.

## PI-specific hold

The PI permission fix merged in #713 is **not** evidence that native session modes work. Keep `sessionModes: false` until the upstream replay failure is verified fixed with real session/load tests. A future PI upgrade must preserve the allow-option-only approval policy.
