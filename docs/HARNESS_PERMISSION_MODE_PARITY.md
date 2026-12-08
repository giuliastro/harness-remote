# Harness permission-mode parity audit

This audit separates **session modes** (ACP-advertised modes selectable in the chat) from **tool permission decisions** (Allow once / Always allow / Deny). They are not interchangeable.

## Current behavior

| Harness | Chat mode selector | Permission implications |
| --- | --- | --- |
| Claude Code | Manual, Accept edits, Plan, Auto, Bypass permissions | Bypass permissions is unrestricted |
| Codex CLI | Ask for approval, Approve for me, Full access | Full access is unrestricted |
| OpenCode 2 | Build, Plan | These are workflow modes, not a blanket approval bypass |
| Oh My Pi (OMP) | Default, Plan | OMP applies its own tool policy |
| PI | No mode selector | The pinned `@automatalabs/pi-acp@0.5.0` advertises no session modes; the PI profile explicitly sets `sessionModes: false` |
| OpenCode legacy | Not established by the ACP mode selector contract | Check native permission configuration separately |
| GitHub Copilot CLI | Not established | Check ACP-advertised modes and native CLI policy |
| DeepSeek Harness | Not established | Check ACP-advertised modes and native CLI policy |
| MiMo Code | Not established | Check ACP-advertised modes and native CLI policy |
| Google Antigravity CLI | Not established | Check ACP-advertised modes and native CLI policy |

## PI blocker

The PI profile intentionally disables session modes: its pinned third-party ACP adapter does not advertise them. The profile also documents a replay crash (`replayEntry is not a function`) when reopening sessions merely to inspect modes. Do **not** flip `sessionModes` to true or synthesize a universal bypass without upstream capability verification.

## Acceptance criteria for implementation

1. Verify each pinned adapter/CLI's native approval policy and ACP `session/new` / `session/load` mode advertisement with a real installed harness.
2. Show the existing Mode control only for modes actually advertised; label workflow modes separately from permission modes.
3. Where a harness offers a supported persistent approval policy outside ACP, design a harness-specific integration with explicit user consent, visible unrestricted status, and reversible configuration.
4. Persist per-harness selections, test session create/reopen/restart and running-turn changes, and test that denied permissions remain denied.
5. For PI, first validate an adapter upgrade or upstream ACP mode support, and cover journal replay regression before enabling modes.
6. Never silently auto-approve ACP `session/request_permission` as a substitute for a native mode.

References: `bridge/src/harness-profiles.js`, `bridge/src/acp-session-modes.js`, `docs/DEPENDENCIES.md`, `docs/releases/3.10.0.md`, PR #689.
