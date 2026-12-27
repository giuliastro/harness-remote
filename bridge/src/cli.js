#!/usr/bin/env node
import path from "node:path"
import { AcpClient } from "./acp-client.js"
import { createAcpProviderRuntime } from "./acp-provider-runtime.js"
import { parseConfig, usage } from "./config.js"
import { ensureRuntimeExecutablePath } from "./executable-path.js"
import { createHarnessLogWriter } from "./harness-log.js"
import { harnessProfile, loadExternalAcpProvidersFromState } from "./harness-profiles.js"
import { loadMachineIdentity, MachineRegistry, trackAgentHostLifecycle } from "./machine-registry.js"
import { createBridgeServer } from "./server.js"

let config
ensureRuntimeExecutablePath()
try {
  config = parseConfig(process.argv.slice(2))
} catch (error) {
  process.stderr.write(`${error.message}\n\n${usage()}\n`)
  process.exitCode = 1
}

if (config?.help) {
  process.stdout.write(`${usage()}\n`)
  process.exit(0)
}

if (config) {
  // Harnesses installed outside this repository (see external-acp-providers.js).
  await loadExternalAcpProvidersFromState(config.stateDirectory)
  const profile = harnessProfile(config.backend)
  const machineIdentity = await loadMachineIdentity(config.stateDirectory)
  const machineRegistry = new MachineRegistry(machineIdentity)
  machineRegistry.registerHost({
    id: profile.id,
    label: profile.label,
    backend: profile.id,
    transport: "acp",
    state: "configured",
    capabilities: profile.capabilities
  })

  const providerRuntime = profile.createModelCatalog || profile.sessionListScope === "project" || profile.id === "pi"
    ? await createAcpProviderRuntime({ provider: profile, launch: { command: config.acpCommand, args: config.acpArgs }, config })
    : undefined
  const acp = trackAgentHostLifecycle(
    providerRuntime?.agent ?? new AcpClient({ command: config.acpCommand, args: config.acpArgs, permissionMode: profile.permissionMode, preferredAuthMethod: profile.authMethod, authenticate: profile.authenticate, environment: profile.environment }),
    machineRegistry,
    profile.id
  )
  const server = createBridgeServer({
    config,
    acp,
    machineRegistry,
    serviceOptions: {
      ...providerRuntime?.registration.serviceOptions,
      snapshotDirectory: path.join(config.stateDirectory, profile.id),
      historyLoader: providerRuntime?.registration.serviceOptions.historyLoader ?? profile.historyLoader,
      preserveListedTimestamps: profile.preserveListedTimestamps,
      reloadOnHistoryRefresh: profile.reloadOnHistoryRefresh,
      replaySettleMs: profile.replaySettleMs,
      promptSettleMs: profile.promptSettleMs
    }
  })
  let shuttingDown = false

  const writeHarnessLog = createHarnessLogWriter({ verbose: config.verbose })
  acp.on("stderr", (line) => writeHarnessLog(config.backend, line))
  if (config.verbose) {
    acp.on("permission", ({ optionId }) => {
      process.stderr.write(`[${config.backend}] granted tool permission (${optionId ?? "none offered"})\n`)
    })
    acp.on("agent-request", (message) => {
      process.stderr.write(`[${config.backend}] handled agent request: ${message.method}\n`)
    })
  }
  acp.on("exit", (error) => {
    if (!shuttingDown) process.stderr.write(`[${config.backend}] ${error.message}\n`)
  })

  server.listen(config.port, config.host, () => {
    if (process.env.HARNESS_REMOTE_LAUNCHED_BY_LAUNCHER === "1") {
      process.stdout.write("\nHarness Remote is ready. Keep this terminal open while you use it.\n")
      return
    }
    process.stdout.write(`${config.backend.toUpperCase()} bridge listening on http://${config.host}:${config.port}\n`)
    process.stdout.write(`Machine: ${machineIdentity.name} (${machineIdentity.id})\n`)
  })

  const shutdown = () => {
    providerRuntime?.modelCatalog.close?.()
    if (shuttingDown) return
    shuttingDown = true
    acp.close()
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(1), 5_000).unref()
  }
  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)
}
