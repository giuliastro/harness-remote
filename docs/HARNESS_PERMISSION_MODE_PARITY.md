# Harness permission-mode parity audit

This audit separates **native session modes** from **ACP tool permission decisions** (Allow once / Always allow / Deny). PI's chat selector controls how the bridge answers those tool decisions; it is not a native PI mode.

## Current behavior

| Harness | Chat mode selector | Permission implications |
| --- | --- | --- |
| Claude Code | Manual, Accept edits, Plan, Auto, Bypass permissions | Bypass permissions is unrestricted |
| Codex CLI | Ask for approval, Approve for me, Full access | Full access is unrestricted |
| OpenCode 2 | Build, Plan | Build/Plan are workflow modes; a separate Ask/Auto tool-permission choice controls ACP approval requests |
| Oh My Pi (OMP) | Default, Plan | OMP applies its own tool policy |
| PI | Ask, Auto approve | The bridge applies this per Session to ACP tool requests; Auto approve is the existing PI default and is marked unrestricted in the UI. The adapter does not advertise native modes. |
| OpenCode legacy | Not established by the ACP mode selector contract | Check native permission configuration separately |
| GitHub Copilot CLI | Native modes when advertised; otherwise Ask, Auto approve | The fallback controls ACP tool requests only |
| DeepSeek Harness | Native modes when advertised; otherwise Ask, Auto approve | The fallback controls ACP tool requests only |
| MiMo Code | Native modes when advertised; otherwise Ask, Auto approve | The fallback controls ACP tool requests only |
| Google Antigravity CLI | Native modes when advertised; otherwise Ask, Auto approve | The fallback controls ACP tool requests only |

## PI implementation

`@automatalabs/pi-acp@0.9.4` installs a `beforeToolCall` wrapper that requests an ACP permission for each tool call. The bridge's **Ask** mode leaves the request pending for a user decision. **Auto approve** selects only a valid advertised `allow_once` option. If the adapter advertises only `allow_always` (or no `allow_once` option), the request remains pending for a user decision. The mode applies only to the selected Session, takes effect on the next permission request, and is saved across Session reopen and daemon restart. Reading the selector never calls `session/load`, avoiding PI replay solely for configuration discovery.

The bridge retains PI's previous auto approval policy as the default. A user can switch to Ask at any time. Other ACP adapters keep their advertised native modes. OpenCode 2 also declares separate tool-permission modes, so Ask/Auto appears as an independent **Tool permissions** choice beneath Build/Plan. When a permission-capable adapter advertises no native modes, Ask/Auto is the selector itself, with Ask as the default. This choice governs only ACP `session/request_permission` calls; it does not change a harness's own tool policy outside ACP.

**Verification remaining:** Native PI, OMP and OpenCode 2 smoke tests require the local LM Studio endpoint. It was unreachable on December 8, 2026; no cloud model was substituted. The newer adapter pins also need live compatibility checks before release.
