import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import { findExecutable } from "./executable-discovery.js"
import { windowsShimInvocation } from "./windows-command.js"

const COMMANDS = ["opencode2", "opencode-legacy", "opencode1", "opencode"]

/** Only a successful, bounded version probe identifies the shared executable's generation. */
export function readOpenCodeVersion(command, { platform = process.platform, environment = process.env, run = spawnSync } = {}) {
  const shim = platform === "win32" && /\.(?:cmd|bat)$/i.test(command)
  const launch = shim ? windowsShimInvocation(command, ["--version"], environment) : { command, args: ["--version"] }
  const result = run(launch.command, launch.args, {
    encoding: "utf8", timeout: 3_000, maxBuffer: 16_384, windowsHide: true,
    windowsVerbatimArguments: launch.windowsVerbatimArguments,
    stdio: ["ignore", "pipe", "ignore"], env: environment
  })
  return !result.error && result.status === 0 ? result.stdout.trim() : ""
}

export function openCodeGeneration(version) {
  const match = /^(?:opencode\s+)?v?(\d+)\.\d+\.\d+(?:[-+][\w.-]+)?$/i.exec(version.trim())
  return match ? Number(match[1]) : null
}

export function discoverOpenCodeExecutables(options = {}) {
  const find = options.find ?? ((name) => findExecutable(name, options))
  const readVersion = options.readVersion ?? ((command) => readOpenCodeVersion(command, options))
  const { platform = process.platform, environment = process.env, exists = existsSync } = options
  // OpenCode Desktop ships its CLI beside the app; earlier releases kept it under `resources`.
  const desktopCommand = platform === "win32" && environment.LOCALAPPDATA
    ? [[], ["resources"]]
      .map((folder) => path.join(environment.LOCALAPPDATA, "Programs", "OpenCode", ...folder, "opencode-cli.exe"))
      .find((command) => exists(command))
    : null
  const candidates = COMMANDS.map((name) => ({ name, command: find(name) }))
  if (desktopCommand) {
    candidates.push({ name: "opencode-cli", command: desktopCommand })
  }
  const seen = new Set()
  return candidates.flatMap(({ name, command }) => {
    if (!command || seen.has(command)) return []
    seen.add(command)
    const version = readVersion(command)
    return [{ name, command, version, generation: openCodeGeneration(version) }]
  })
}

export function resolveOpenCodeCommand(generation, options = {}) {
  return discoverOpenCodeExecutables(options).find((candidate) => candidate.generation === generation)?.command ?? null
}

export function assertLegacyOpenCode(command, options = {}) {
  const version = (options.readVersion ?? ((value) => readOpenCodeVersion(value, options)))(command)
  if (openCodeGeneration(version) === 1) return
  throw new Error(`OpenCode Legacy requires a v1 executable; ${command} reported ${version || "an unknown version"}. Select --backend opencode2 for OpenCode 2 ACP, or provide a v1 --opencode-command.`)
}
