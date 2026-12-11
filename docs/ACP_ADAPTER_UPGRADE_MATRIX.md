# ACP adapter upgrade matrix

Tracking: #714. This document records **current repository pins**, not latest published versions. Do not change pins without checking the package registry and release notes.

| Harness | Launch source | Current repository version | Main upgrade risk |
| --- | --- | --- | --- |
| PI | `@automatalabs/pi-acp` | 0.9.4 | session/load replay regression; bridge-managed per-Session Ask/Auto for ACP permissions |
| Claude Code | `@agentclientprotocol/claude-agent-acp` | 0.115.1 | embedded Agent SDK model catalog, session/load replay, effort options, steering |
| Codex | `@agentclientprotocol/codex-acp` | 2.13.0 | native account auth, single-writer session lock, reasoning effort, steering |
| DeepSeek Harness | `@openma/deepseek-harness-acp` | 0.4.43 | adapter/embedded runtime behavior, auth and session persistence |
| OpenCode 2 | `@opencode/cli` | 2.4.6 | CLI generation detection, native exports, session replay, model variants |
| Oh My Pi | host `omp acp` | host-managed | journal authority, resume without duplicate replay |
| GitHub Copilot | host `copilot --acp --stdio` | host-managed | SDK model catalog and auth |
| MiMo Code | host `mimo acp` | host-managed | native auth fallback, imported-session duplicates |
| Antigravity | host `agy acp` | host-managed | native ACP capability differences |

Legacy OpenCode HTTP is not an ACP adapter and is excluded from this matrix.

## Upgrade gate

1. Verify latest **stable published** version, release notes, executable name, Node requirement and compatibility with supported operating systems. Record source links and verification date in the PR.
2. Keep package pins immutable and record every changed adapter and its verification status in the PR. Never replace an immutable pin with `latest`.
3. Run the adapter pin tests, bridge tests, type-check/regressions, and Windows/macOS CI.
4. Perform a **real-adapter** smoke test: launch/auth; list/new/load or resume; prompt and streaming; stop; restart and recover history; model/variant switching; permissions and advertised session modes. Test external-writer behavior where supported.
5. Keep a rollback path to the prior pin. If real-adapter verification is unavailable, leave the PR draft and explicitly mark the missing checks.

## Permission and mode policy

PI has no native ACP mode selector. The bridge exposes **Ask** and **Auto approve** per Session; its default remains Auto approve for compatibility. Auto approves only a valid advertised `allow_once` option. If the adapter advertises only `allow_always` (or no `allow_once` option), the request stays pending for a user decision. The selected mode is saved across Session reopen and daemon restart, and reading it does not call `session/load`.

For every ACP adapter that supports permission requests but advertises no native session modes, the bridge provides the same per-Session Ask/Auto approve control, defaulting to Ask. When an adapter advertises native modes, those modes remain the selector options. OpenCode 2 additionally declares separate tool-permission modes, so Ask/Auto appears as an independent **Tool permissions** choice beneath Build/Plan. Ask leaves permission requests pending for a user decision; Auto approve governs ACP `session/request_permission` only and does not change the harness's tool policy outside ACP.
