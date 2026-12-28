import { homedir } from "node:os"
import path from "node:path"
import { harnessProfile, listAcpProviderProfiles, registerExternalAcpProvidersFromState, resolveAcpLaunch } from "./harness-profiles.js"

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"])

function requireValue(args, index, option) {
  const value = args[index + 1]
  // An adapter argument may look like an option itself, as in `--acp-arg --yes`.
  if (!value || (option !== "--acp-arg" && value.startsWith("--"))) throw new Error(`${option} requires a value`)
  return value
}

function parsePort(value) {
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("--port must be an integer between 1 and 65535")
  }
  return port
}

function parseArgumentList(value, fallback) {
  if (value === undefined) return [...fallback]
  let parsed
  try {
    parsed = JSON.parse(value)
  } catch {
    throw new Error("ACP arguments must be a JSON array")
  }
  if (!Array.isArray(parsed) || parsed.some((argument) => typeof argument !== "string")) {
    throw new Error("ACP arguments must be a JSON array of strings")
  }
  return parsed
}

function parseBackend(value) {
  return harnessProfile(value).id
}

/** The state directory these options select. The one place that decides it, for startup and for the
 * external harnesses that have to be known before the other options can be parsed. */
export function resolveStateDirectory(args, environment = process.env) {
  const index = args.lastIndexOf("--state-dir")
  return (index >= 0 ? args[index + 1] : undefined)
    ?? environmentValue(environment, "STATE_DIR")
    ?? path.join(homedir(), ".harness-remote")
}

/**
 * Register the external harnesses (see `external-acp-providers.js`) of the state directory these
 * options select. Every entrypoint calls this before it detects harnesses, resolves a backend or
 * prints its usage, so an external id works wherever a built-in one does.
 * Returns a function that unregisters them.
 */
export function registerExternalProvidersFromArguments(args, environment = process.env) {
  return registerExternalAcpProvidersFromState(resolveStateDirectory(args, environment))
}

function parseNonNegativeInteger(value, name) {
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`${name} must be a non-negative integer`)
  return parsed
}


function environmentValue(environment, name) {
  return environment[`HARNESS_REMOTE_${name}`] ?? environment[`OMP_BRIDGE_${name}`]
}


export function parseConfig(args, environment = process.env, { resolveLaunch = resolveAcpLaunch } = {}) {
  const backend = parseBackend(environmentValue(environment, "BACKEND") ?? "omp")
  const profile = harnessProfile(backend)
  const launch = resolveLaunch(profile)
  const acpCommand = environmentValue(environment, "ACP_COMMAND")
  const acpArgs = environmentValue(environment, "ACP_ARGS")
  const root = environmentValue(environment, "ROOT")
  const cors = environmentValue(environment, "CORS")
  const config = {
    backend,
    host: environmentValue(environment, "HOST") ?? "127.0.0.1",
    port: parsePort(environmentValue(environment, "PORT") ?? "4097"),
    username: environmentValue(environment, "USERNAME") ?? "",
    password: environmentValue(environment, "PASSWORD") ?? "",
    acpCommand: acpCommand ?? launch.command,
    acpArgs: parseArgumentList(acpArgs, launch.args),
    roots: root ? [root] : [],
    corsOrigins: cors ? [cors] : [],
    logRequests: environmentValue(environment, "LOG_REQUESTS") === "1",
    verbose: environmentValue(environment, "VERBOSE") === "1",
    stateDirectory: resolveStateDirectory([], environment)
  }
  const idleUnloadMs = environmentValue(environment, "IDLE_UNLOAD_MS")
  const maxLoadedSessions = environmentValue(environment, "MAX_LOADED_SESSIONS")
  if (idleUnloadMs !== undefined || maxLoadedSessions !== undefined) {
    config.sessionLifecycle = {
      ...(idleUnloadMs !== undefined ? { idleUnloadMs: parseNonNegativeInteger(idleUnloadMs, "HARNESS_REMOTE_IDLE_UNLOAD_MS") } : {}),
      ...(maxLoadedSessions !== undefined ? { maxLoadedSessions: parseNonNegativeInteger(maxLoadedSessions, "HARNESS_REMOTE_MAX_LOADED_SESSIONS") } : {})
    }
  }
  let acpCommandOverridden = acpCommand !== undefined
  let acpArgsOverridden = acpArgs !== undefined

  for (let index = 0; index < args.length; index += 1) {
    const option = args[index]
    switch (option) {
      case "--backend":
        config.backend = parseBackend(requireValue(args, index, option))
        {
          const selected = resolveLaunch(harnessProfile(config.backend))
          if (!acpCommandOverridden) config.acpCommand = selected.command
          if (!acpArgsOverridden) config.acpArgs = [...selected.args]
        }
        index += 1
        break
      case "--host":
        config.host = requireValue(args, index, option)
        index += 1
        break
      case "--port":
        config.port = parsePort(requireValue(args, index, option))
        index += 1
        break
      case "--username":
        config.username = requireValue(args, index, option)
        index += 1
        break
      case "--password":
        config.password = requireValue(args, index, option)
        index += 1
        break
      case "--acp-command":
        config.acpCommand = requireValue(args, index, option)
        acpCommandOverridden = true
        index += 1
        break
      case "--acp-arg":
        if (!acpArgsOverridden) {
          config.acpArgs = []
          acpArgsOverridden = true
        }
        config.acpArgs.push(requireValue(args, index, option))
        index += 1
        break
      case "--root":
        config.roots.push(requireValue(args, index, option))
        index += 1
        break
      case "--cors":
        config.corsOrigins.push(requireValue(args, index, option))
        index += 1
        break
      case "--log-requests":
        config.logRequests = true
        break
      case "--verbose":
        config.verbose = true
        break
      case "--state-dir":
        config.stateDirectory = requireValue(args, index, option)
        index += 1
        break
      case "--help":
        config.help = true
        break
      default:
        throw new Error(`Unknown option: ${option}`)
    }
  }

  if (Boolean(config.username) !== Boolean(config.password)) {
    throw new Error("--username and --password must be supplied together")
  }
  if (!LOOPBACK_HOSTS.has(config.host) && !config.username) {
    throw new Error("A username and password are required when binding beyond loopback")
  }
  return config
}

export function usage() {
  const backends = listAcpProviderProfiles().map((provider) => provider.id).join(", ")
  return `Usage: harness-remote-bridge [options]\n\nOptions:\n  --backend <name>       ACP backend: ${backends} (default: omp)\n  --host <host>          Bind host (default: 127.0.0.1)\n  --port <port>          Bind port (default: 4097)\n  --username <username>  Enable HTTP Basic Auth\n  --password <password>  Enable HTTP Basic Auth\n  --acp-command <path>   ACP adapter command (default depends on backend)\n  --acp-arg <arg>        ACP adapter argument; repeatable\n  --root <path>          Allowed worktree root; repeatable\n  --cors <origin>        Allow browser requests from this exact origin; repeatable\n  --state-dir <path>     Persist bridge session snapshots\n  --log-requests         Log request method, path, and query\n  --verbose              Forward all harness diagnostics, not only errors\n  --help                 Show this help`
}
