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

## Requested target behavior (December 2026)

- **Configurable harness:** show an in-chat permission selector with the native approval policies (including an unrestricted policy when genuinely supported), and remember the selection across sessions, daemon restarts, and app restarts.
- **Harness without a configurable permission policy:** the requested default is to run without repeated permission prompts. This is a **new behavior requirement**, not current behavior and not evidence that its adapter supports it.
- Distinguish the absence of an ACP session-mode selector from the absence of *all* native permission configuration. Probe native CLI flags, config files, and adapter APIs before selecting a fallback.
- If no native unrestricted policy exists, an ACP permission auto-response would be a separate, explicit security policy at the bridge boundary. It must be opt-in with a conspicuous unrestricted indicator and an immediate way to turn it off, and must never be confused with an adapter-provided "Always allow" decision. Define request scope, trust boundary, and denial semantics before implementing.
- **No silent rollout:** changing default approval behavior affects execution of shell commands and filesystem changes. Require regression tests and an explicit migration/consent decision before changing existing installations.

### Implementation work still outstanding

1. Test PI adapter's actual permission requests and native PI policy settings, including whether an adapter upgrade exposes a supported configuration.
2. Probe all remaining harnesses against their installed versions; update the matrix with verified command/config paths.
3. Implement persistent permission policy selection and UI only for verified capabilities; provide an explicit fallback policy if the adapter truly lacks configuration.
4. Add tests for persistence, denial, cancellation, replay, and the ability to revoke unrestricted access.

## PI upstream verification (December 8, 2026)

The upstream `@automatalabs/pi-acp` package is published at **0.9.4**, while this repository pins **0.5.0**. Upstream describes pi's permission hook as opt-in: pi itself does not create built-in permission popups; an embedder must wire `beforeToolCall`. Therefore **no ACP Mode dropdown does not imply PI is asking for approvals**. In the default native configuration, PI tools can execute without an ACP approval prompt; permission extensions may introduce additional checks.

This changes the implementation order: do not create an unconditional bridge-side allow-all responder for PI. First test the pinned adapter's default behavior with a real tool call, and test with an installed permission extension. An upgrade to 0.9.4 is a separate compatibility change requiring replay, history, session, and permission regression tests. Upstream package documentation: https://www.npmjs.com/package/@automatalabs/pi-acp ; design: https://github.com/agentprism/agentprism-workflows/issues/198 .

**Status:** Upstream behavior verified from published documentation; no real-harness smoke test has been run and no permission bypass has been implemented.
