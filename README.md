<div align="center">

# Harness Remote

### Your coding sessions. Any supported agent. Any device.

**A local-first control plane for native AI coding-agent sessions.**

Run, observe, resume and continue work across **Codex CLI, Claude Code, GitHub Copilot CLI, Google Antigravity CLI, OpenCode, DeepSeek Harness, MiMo Code, Oh My Pi and PI** from desktop, web or Android — while code, credentials and native Sessions stay on your own machines.

[![GitHub stars](https://img.shields.io/github/stars/giuliastro/harness-remote?style=flat&logo=github)](https://github.com/giuliastro/harness-remote/stargazers)
[![Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-555)](LICENSE)

</div>

![Harness Remote workspace](docs/images/rhv3.png)

> **Harness Remote is not another coding agent.** It is the remote-control and continuity layer around the coding agents you already use.

## Quick start

### Desktop

Download Harness Remote from the [latest release](https://github.com/giuliastro/harness-remote/releases/latest) and open it.

The installed desktop app checks GitHub for a newer stable release when it starts and shows a notification if one is available. **Settings → Updates** shows the installed version and lets you check again or open the official release download. Install the downloaded update using your operating system's normal installer; the app does not replace its own files.

On Windows and macOS, the local computer works immediately: **you do not need to start a gateway in a terminal**. The desktop app starts and supervises its local Machine runtime automatically.

### Add another computer

On the computer you want to control, install Node.js 20+ and make sure at least one supported coding-agent CLI is installed and authenticated.

Then run:

```bash
npx harness-remote
```

Direct-from-GitHub fallback:

```bash
npx --yes github:giuliastro/harness-remote
```

Keep that terminal open. Harness Remote automatically detects the installed coding agents, chooses available ports, generates credentials and starts one Machine gateway.

Common options are optional:

```bash
npx harness-remote --root ~/dev
npx harness-remote --port 4900
npx harness-remote --cors https://giuliastro.github.io
npx harness-remote --allow-firewall   # Windows: let phones through Windows Firewall (see "If the phone cannot connect")
```

### Android

Start the gateway on the computer you want to control, then:

1. Open **Machines**.
2. Tap **Scan machine QR code**.
3. Scan the QR printed by the gateway.
4. Tap **View sessions**.

The QR uses a short-lived one-time pairing token. Manual address/credential entry remains available as a fallback.

When the phone connects, the gateway prints **Phone connected**.

> **Only pair on a network you trust.** The gateway speaks plain `http://` with no encryption: the password travels with every request, and pairing sends it to the phone in clear text. Anyone recording traffic on a shared café, hotel or office Wi-Fi can capture it and then run commands on this computer through your agents. On any network you do not control, put both devices on a VPN such as [Tailscale](https://tailscale.com/) and add the machine with its VPN address in **Machines → Add machine** instead of scanning the QR.

#### If the phone cannot connect

The gateway cannot test this by itself, so it reports what the phone shows: the QR expires without **Phone connected**, or the app says the phone cannot reach the computer.

1. Put the phone on the same Wi-Fi as the computer, not on mobile data or a VPN (a VPN works only when you add the machine with its VPN address, see above).
2. Let the computer's firewall accept incoming connections:

| Computer | What to do |
| --- | --- |
| **Windows** | Restart with `npx harness-remote --allow-firewall`. Windows asks for administrator permission once, then phones can connect. |
| **macOS** | The firewall is off by default. If it is on, click **Allow** when macOS asks whether `node` may accept incoming connections, or add `node` in **System Settings → Network → Firewall → Options**. |
| **Linux** | Usually nothing to do. With a firewall, start on a fixed port and open it: `npx harness-remote --port 4097`, then `sudo ufw allow 4097/tcp` (ufw) or `sudo firewall-cmd --add-port=4097/tcp` (firewalld). |

`--allow-firewall` only changes anything on Windows.

If the gateway prints **Phone pairing unavailable** instead of a QR, it is listening only on this computer or has no network address: follow the message it prints.

The same QR is available without the terminal: in the desktop or web app, open **Machines**, choose **Pair a phone** on the machine you want to connect, and scan the code it shows. It counts down the remaining validity and can be regenerated at any time; a new code replaces the previous one immediately.

A daemon bound to loopback only explains that no phone can reach it instead of showing a dead QR. The desktop app's own local runtime starts loopback-only too: enable **Phone pairing** in the app **Settings** to let it accept phones on your local network. The daemon keeps its password and every connection still needs the app credentials or a one-time pairing code; changing the setting restarts the local runtime after a confirmation.

### Web / PWA

Use the [hosted web app](https://giuliastro.github.io/harness-remote/) and allow that browser origin when starting the remote gateway:

```bash
npx harness-remote --cors https://giuliastro.github.io
```

For local web development:

```bash
cd web
npm ci
npm run dev
```

Then start the gateway with:

```bash
npx harness-remote --cors http://localhost:5173
```

See the [Quick start guide](docs/QUICK_START.md) for advanced options and troubleshooting.

## What it gives you

- **Native Sessions** — existing Sessions remain owned by Codex, Claude, Copilot, Antigravity, OpenCode, DeepSeek, MiMo, OMP or PI.
- **Remote control** — follow activity, send prompts, Stop turns and answer supported questions/permissions.
- **Prompt while the agent works** — a prompt sent mid-turn is never blocked: Claude Code, Codex, DeepSeek and Antigravity take it into the running turn, every other harness queues it in a **Queued** strip above the composer, where each waiting prompt can be withdrawn on its own.
- **Background work that comes back** — when a Claude Code subagent, background command or monitor finishes, the agent's follow-up turn appears live in the Session, exactly as in the CLI, with no prompt from you.
- **One workspace** — a machine-grouped library with **Recent**, pinned Projects, full-text search and a separate **Other sessions** section for worktrees, helpers and unavailable folders.
- **Cross-agent continuation** — continue a task with another coding agent without pretending their hidden contexts are the same.
- **Cross-machine continuation** — continue work on another configured machine while preserving Project identity and lineage.
- **Model discovery** — models, defaults and variants come from the running harness instead of hardcoded assumptions.
- **Attention visibility** — questions, permissions and other blocking states stay visible even when the Session is not open, and a Session that finishes while you are elsewhere stays marked **Ready** until you open it.
- **Recovery** — reconnect, idle/wake and desktop-runtime recovery are built around the native Session as the source of truth.
- **Local-first operation** — repositories, credentials, subscriptions and native Session persistence stay on your machines.
- **Plugins** — local integrations with their own dashboards and settings. The built-in [Token Harness](https://github.com/giuliastro/token-harness) plugin brings allowance, local savings and automatic model routing into Harness Remote.

## Notifications on every device

Harness Remote tells you when a Session needs you, finishes or fails, without keeping it open.

- **Android** keeps a connection to your paired machines while the app is in the background. Permission requests arrive with **Review request** and **Deny**: denying works from the notification, while allowing requires opening the Session and reviewing what it will run. The ongoing notification shows the connection state with a **Stop** action.
- **Desktop** stays in the system tray when you close its window, so the embedded daemon and notifications keep running.
- **Web** can show browser notifications too. Each device keeps its own notification settings.
- A **completion sound** plays in the app when a turn you started there ends. Turn it off under **Settings → Notifications**.

Everything runs between your devices and your own machines: no push service or account is involved.

## Permissions stay in your hands

A tool permission request from a harness no longer gets an automatic yes: it waits for your explicit **Allow once**, **Always allow** or **Deny**, shows the machine, harness, Session folder and the exact command or target file when the harness supplies them, and Stop cancels a request that is still pending. A harness that approves its own tools without asking, like Oh My Pi, keeps its own policy.

Each harness keeps its own **permission modes** — Claude Code's Manual / Accept edits / Plan / Auto / Bypass, Codex's approval presets, OpenCode 2's build / plan, Oh My Pi's Default / Plan — and the Mode control reads them from the harness instead of inventing any. A mode that removes approvals, such as Bypass permissions or Full access, stays tinted while it is on. The mode you pick is remembered across restarts and becomes the default for that harness's new Sessions; a reopened Claude Code Session returns to the mode its last turn ran in.

## DeepSeek Harness

DeepSeek Harness is available as a native Session through its ACP adapter. Harness Remote can discover and reopen its existing Sessions, show its models and reasoning levels, and send a new prompt into a running turn. The integration also works in desktop, web and Android views, with its own icon in the Session list and chat.

The adapter needs Node.js 22.15 or newer and DeepSeek credentials on the machine running it. See [DeepSeek setup and integration details](docs/DEPENDENCIES.md#deepseek-harness-dsh--acp-over-stdio-via-a-third-party-adapter).

## Plugin Center and Token Harness

Open **Settings → Plugins** to see the integrations available on a machine. Plugins run with that machine's local runtime and can add a dashboard and settings to Harness Remote. The first built-in plugin is [Token Harness](https://github.com/giuliastro/token-harness), one of the most promising open-source projects for making Claude Code and Codex's five-hour and seven-day allowances go further through measured token savings and model routing. Its dashboard brings together:

- Current subscription allowance reported by supported coding harnesses.
- Token Harness's locally recorded token savings, with measured and estimated savings kept distinct.
- Automatic model-routing switches for Claude Code and Codex.

Harness Remote detects an existing `token-harness` installation and leaves it in place. If it is not installed, you can install a managed copy from the plugin panel; updates and uninstall from Harness Remote apply only to that managed copy. The **Open Token Harness** action opens Token Harness's own dashboard on the machine where it runs, which remains the place for RTK, HarnessTrim and other optimizer settings. For an existing installation and integration details, see the [Token Harness project](https://github.com/giuliastro/token-harness) and the [plugin guide](docs/PLUGINS.md).

## Native Sessions stay authoritative

Harness Remote does not create a synthetic universal conversation model.

The coding agent still owns:

- transcript and message semantics;
- reasoning and activity;
- tool execution;
- questions and permissions;
- context, memory and compaction;
- model behavior;
- Stop/cancel and resume semantics.

Harness Remote owns the layer around it:

- Machines and Projects;
- Session discovery and presentation;
- remote observation and control;
- capability/model discovery;
- continuation and lineage;
- reconciliation and diagnostics;
- desktop, web and Android access.

That means you can start in a normal CLI, open Harness Remote later, find the same native Session and continue from there.

## Supported coding agents

| Coding agent | Backend | Integration |
| --- | --- | --- |
| **Codex CLI** | `codex` | Official Codex ACP adapter |
| **Claude Code** | `claude` | Official Claude Agent ACP adapter |
| **GitHub Copilot CLI** | `copilot` | Native ACP (`copilot --acp`) |
| **Google Antigravity CLI** | `antigravity` | Native ACP (`agy acp`) |
| **OpenCode 2** | `opencode2` | Native ACP (`opencode acp`) |
| **OpenCode Legacy (v1)** | `opencode` | HTTP + live event stream |
| **DeepSeek Harness** | `deepseek` | DeepSeek Harness ACP adapter |
| **MiMo Code** | `mimo` | Native ACP (`mimo acp`) |
| **Oh My Pi (OMP)** | `omp` | Native ACP (`omp acp`) |
| **PI** | `pi` | PI ACP adapter |

Install and sign in to the coding-agent CLIs you want to use; the gateway detects them on start. OpenCode 2 and OpenCode Legacy share the `opencode` command, and Harness Remote picks the integration that matches the installed version. On Windows the gateway also checks for the CLI bundled with OpenCode Desktop in the default per-user installation.

For Antigravity, install `agy`, check `agy acp --help`, and sign in with `agy` or `agy acp --login` before starting the gateway. The integration uses the [official ACP server](https://antigravity.google/docs/ide/extensions/acp/) and the models advertised by the installed CLI. Live Antigravity validation is pending; see [the validation checklist](docs/ANTIGRAVITY_VALIDATION.md).

Harness Remote surfaces capabilities advertised by the harness instead of inventing controls the harness does not support.

An ACP agent that is not in this table can be added on one machine without changing Harness Remote: see
[Add an ACP harness that Harness Remote does not ship](REFERENCE.md#add-an-acp-harness-that-harness-remote-does-not-ship).

A turn runs inside the harness process that the gateway started, so stopping or restarting the gateway interrupts any turn still in progress. The Session itself is kept by the harness: open it again to see what was done and continue from there.

See the [capability matrix](docs/V3_HARNESS_CAPABILITY_MATRIX.md) for the detailed runtime contract.

## Continue work without copy/paste

A typical flow can be:

```text
Machine
  Project
    OpenCode Session
      └─ Continue with Codex
          └─ Continue with Claude
```

A continuation creates a real native Session on the target harness and records the relationship to the source Session.

The handoff can carry bounded, inspectable context such as objective, decisions, unresolved work and checks already run. The target harness owns its own context from that point forward.

The same model also works across configured machines, with Project identity checks and fail-closed behavior when the destination does not match.

## Local-first and security

Your machine keeps:

- source code and repositories;
- coding-agent CLIs;
- provider credentials and subscriptions;
- native Session persistence;
- the real development environment.

Use remote gateways over a trusted LAN or VPN. **Do not expose a Harness Remote gateway directly to the public internet.**

`--root` limits which directories Harness Remote offers for Project selection. It is not an operating-system sandbox; coding agents still run with the permissions of the account that launched them.

See [REFERENCE.md](REFERENCE.md) for security and backend details.

## Development

```bash
# Gateway / daemon
npm start

# Bridge tests
npm test

# Web client
cd web
npm ci
npm run dev

# Electron desktop app
npm run electron:dev
```

## Documentation

- [Quick start](docs/QUICK_START.md)
- [Roadmap](docs/ROADMAP_4.md)
- [Architecture and product model](docs/HARNESS_3_ROADMAP.md)
- [Release distribution](docs/RELEASE_DISTRIBUTION.md)
- [Capability matrix](docs/V3_HARNESS_CAPABILITY_MATRIX.md)
- [OpenCode reliability contract](docs/OPENCODE_RELIABILITY_CONTRACT.md)
- [Plugins](docs/PLUGINS.md)
- [Backend reference](REFERENCE.md)
- [Contributing](CONTRIBUTING.md)

---

> **Keep ownership of your tools. Keep ownership of your Sessions. Change agents without losing the work.**

Apache-2.0
