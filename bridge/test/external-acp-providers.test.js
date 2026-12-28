import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import { spawn } from "node:child_process"
import { createServer } from "node:net"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { createAcpProviderRuntime } from "../src/acp-provider-runtime.js"
import { parseConfig, registerExternalProvidersFromArguments, usage } from "../src/config.js"
import { parseDaemonOptions } from "../src/daemon-cli.js"
import { HARNESS_PROFILES, harnessProfile, listAcpProviderProfiles, registerExternalAcpProviders, reservedBackendIDs } from "../src/harness-profiles.js"
import { detectBackends, resolveLaunchPlan } from "../src/launcher.js"
import { stopWindowsProcessTree } from "../src/managed-child-process.js"
import { externalAcpProviderDirectory, EXTERNAL_PROVIDER_FIELD_NAMES, readExternalAcpProviders } from "../src/external-acp-providers.js"

const EXTERNAL_PROVIDER = {
  schemaVersion: 1,
  id: "example-agent",
  label: "Example Agent",
  command: "example-agent-acp",
  args: ["acp"],
  detectCommands: ["example-agent"],
  launchPriority: 95,
  permissionMode: "prompt",
  lifecycleContract: {
    sessionAuthority: "native-harness",
    create: "native-session",
    resume: "native-session-when-supported",
    stop: "native-abort",
    reconnect: "daemon-reconciliation"
  },
  sessionContract: {
    authority: "native-harness",
    discovery: "native-list",
    transcript: "session-load",
    externalWriterObservation: "unverified",
    continuation: "session-load",
    writerOwnership: "adapter-defined",
    stop: "owned-session-native-cancel"
  },
  capabilities: {
    sessions: true,
    prompt: true,
    abort: true,
    streaming: true,
    models: true
  }
}

async function withProviderDirectory(run, { stateDirectory } = {}) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "hr-external-acp-"))
  const directory = stateDirectory ? externalAcpProviderDirectory(stateDirectory) : path.join(temporary, "providers")
  await mkdir(directory, { recursive: true })
  try {
    return await run(directory)
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

function writeProvider(directory, provider, file = `${provider.id}.json`) {
  return writeFile(path.join(directory, file), JSON.stringify(provider), "utf8")
}

test("an external ACP provider is discovered from the state directory and joins the registry", async () => {
  await withProviderDirectory(async (directory) => {
    await writeProvider(directory, EXTERNAL_PROVIDER)
    const warnings = []
    const providers = readExternalAcpProviders({ directory, reservedIDs: reservedBackendIDs(), warn: (message) => warnings.push(message) })

    assert.deepEqual(providers.map((provider) => provider.id), ["example-agent"])
    assert.deepEqual(warnings, [])
    assert.equal(providers[0].label, "Example Agent")
    assert.equal(providers[0].command, "example-agent-acp")
    assert.deepEqual(providers[0].args, ["acp"])
    assert.deepEqual(providers[0].detectCommands, ["example-agent"])
    assert.equal(providers[0].launchPriority, 95)
    assert.equal(providers[0].permissionMode, "prompt")
    assert.equal(providers[0].external, true)
    assert.equal(providers[0].source, path.join(directory, "example-agent.json"))
  })
})

test("the external provider directory lives under the state directory", () => {
  assert.equal(externalAcpProviderDirectory("/state"), path.join("/state", "acp-providers"))
})

test("a missing external provider directory is not an error", async () => {
  const providers = readExternalAcpProviders({ directory: path.join(os.tmpdir(), "hr-does-not-exist", "providers") })
  assert.deepEqual(providers, [])
})

test("a malformed or shadowing external provider is skipped with a warning, never registered", async () => {
  await withProviderDirectory(async (directory) => {
    await writeProvider(directory, { ...EXTERNAL_PROVIDER, id: "codex" }, "shadow.json")
    await writeFile(path.join(directory, "broken.json"), "{not json", "utf8")
    await writeProvider(directory, { ...EXTERNAL_PROVIDER, id: "Bad_ID" }, "bad-id.json")
    await writeProvider(directory, { ...EXTERNAL_PROVIDER, command: "" }, "no-command.json")
    await writeProvider(directory, { ...EXTERNAL_PROVIDER, id: "second", label: "Second" }, "second.json")
    const warnings = []
    const providers = readExternalAcpProviders({ directory, reservedIDs: reservedBackendIDs(), warn: (message) => warnings.push(message) })

    assert.deepEqual(providers.map((provider) => provider.id), ["second"])
    assert.equal(warnings.length, 4)
    assert.ok(warnings.every((message) => message.includes("Ignoring external ACP provider")))
  })
})

test("an external provider id that duplicates another external file is kept once", async () => {
  await withProviderDirectory(async (directory) => {
    await writeProvider(directory, EXTERNAL_PROVIDER, "a.json")
    await writeProvider(directory, { ...EXTERNAL_PROVIDER, label: "Other" }, "b.json")
    const warnings = []
    const providers = readExternalAcpProviders({ directory, reservedIDs: reservedBackendIDs(), warn: (message) => warnings.push(message) })
    assert.deepEqual(providers.map((provider) => provider.id), ["example-agent"])
    assert.equal(providers[0].label, "Example Agent")
    assert.equal(warnings.length, 1)
  })
})

test("registering an external provider makes it a first-class backend: config, usage, detection, launch plan", async () => {
  await withProviderDirectory(async (directory) => {
    await writeProvider(directory, EXTERNAL_PROVIDER)
    const providers = readExternalAcpProviders({ directory, reservedIDs: reservedBackendIDs() })
    const restore = registerExternalAcpProviders(providers)
    try {
      assert.equal(harnessProfile("example-agent").label, "Example Agent")
      assert.ok(listAcpProviderProfiles().some((provider) => provider.id === "example-agent"))
      assert.match(usage(), /--backend <name> +ACP backend: .*example-agent/)
      const config = parseConfig(["--backend", "example-agent"], {})
      assert.equal(config.backend, "example-agent")
      assert.equal(config.acpCommand, "example-agent-acp")
      assert.deepEqual(config.acpArgs, ["acp"])
      assert.deepEqual(
        detectBackends({
          pathValue: path.join(path.parse(process.cwd()).root, "tools"),
          platform: process.platform,
          exists: (candidate) => path.basename(candidate).toLowerCase() === (process.platform === "win32" ? "example-agent.exe" : "example-agent"),
          access: () => {}
        }),
        ["example-agent"]
      )
      assert.deepEqual(resolveLaunchPlan(["--backend", "example-agent"], []), { mode: "single", backend: "example-agent", detected: [] })
    } finally {
      restore()
    }
    assert.throws(() => harnessProfile("example-agent"), /Unsupported backend/)
  })
})

test("an external provider never shadows a built-in harness", async () => {
  await withProviderDirectory(async (directory) => {
    await writeProvider(directory, { ...EXTERNAL_PROVIDER, id: "codex", label: "Fake Codex" })
    const warnings = []
    const providers = readExternalAcpProviders({ directory, reservedIDs: reservedBackendIDs(), warn: (message) => warnings.push(message) })
    assert.deepEqual(providers, [])
    assert.equal(warnings.length, 1)
    assert.equal(harnessProfile("codex").label, "Codex")
  })
})

test("an external provider is data: unknown fields are dropped and functions cannot be injected", async () => {
  await withProviderDirectory(async (directory) => {
    await writeProvider(directory, {
      ...EXTERNAL_PROVIDER,
      createModelCatalog: "not a function",
      historyLoader: { read: "injected" },
      authenticate: false,
      environment: { EXAMPLE_AGENT_HOME: "/tmp/example" }
    })
    const providers = readExternalAcpProviders({ directory, reservedIDs: reservedBackendIDs() })
    const [provider] = providers
    assert.equal(provider.authenticate, false)
    assert.deepEqual(provider.environment, { EXAMPLE_AGENT_HOME: "/tmp/example" })
    assert.equal("createModelCatalog" in provider, false)
    assert.equal("historyLoader" in provider, false)
  })
})

test("options resolve an external backend from the state directory they select", async () => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "hr-external-acp-state-"))
  try {
    await mkdir(externalAcpProviderDirectory(temporary), { recursive: true })
    await writeProvider(externalAcpProviderDirectory(temporary), EXTERNAL_PROVIDER)
    for (const [args, environment] of [
      [["--backend", "example-agent", "--state-dir", temporary], {}],
      [["--backend", "example-agent"], { HARNESS_REMOTE_STATE_DIR: temporary }]
    ]) {
      const restore = registerExternalProvidersFromArguments(args, environment)
      try {
        const config = parseConfig(args, environment)
        assert.equal(config.backend, "example-agent")
        assert.equal(config.acpCommand, "example-agent-acp")
        assert.deepEqual(config.acpArgs, ["acp"])
        assert.equal(config.stateDirectory, temporary)
      } finally {
        restore()
      }
    }
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
})

test("parseConfig still rejects an id that is neither built in nor installed as an external provider", () => {
  assert.throws(() => parseConfig(["--backend", "not-installed-anywhere", "--state-dir", os.tmpdir()], {}), /Unsupported backend/)
})

test("the daemon exposes an external harness as a host next to the built-in ones", async () => {
  const { MachineDaemon } = await import("../src/machine-daemon.js")
  const { createAcpProviderRuntime, resolveAcpProviderIDs } = await import("../src/acp-provider-runtime.js")
  const temporary = await mkdtemp(path.join(os.tmpdir(), "hr-external-acp-daemon-"))
  const restore = registerExternalAcpProviders(await (async () => {
    await mkdir(externalAcpProviderDirectory(temporary), { recursive: true })
    await writeProvider(externalAcpProviderDirectory(temporary), EXTERNAL_PROVIDER)
    return readExternalAcpProviders({ directory: externalAcpProviderDirectory(temporary), reservedIDs: reservedBackendIDs() })
  })())
  try {
    const daemon = new MachineDaemon({ id: "machine_test", name: "test", createdAt: "2026-01-01T00:00:00.000Z" })
    const config = { backend: "example-agent", roots: [temporary], stateDirectory: temporary }
    for (const providerID of resolveAcpProviderIDs([], config.backend)) {
      const provider = harnessProfile(providerID)
      const runtime = await createAcpProviderRuntime({ provider, launch: { command: provider.command, args: provider.args }, config })
      daemon.registerAcpHost(runtime.registration)
    }
    const agents = daemon.snapshot().agents
    assert.deepEqual(agents.map((agent) => agent.id), ["example-agent"])
    assert.equal(agents[0].label, "Example Agent")
    assert.equal(agents[0].backend, "example-agent")
    assert.equal(agents[0].transport, "acp")
    assert.equal(agents[0].contract.protocol, "acp")
    assert.equal(agents[0].contract.sessions.continuation, "session-load")
    await daemon.close()
  } finally {
    restore()
    await rm(temporary, { recursive: true, force: true })
  }
})

test("an unreadable external provider directory is reported and does not stop startup", () => {
  // The failure is injected rather than produced with a mode bit: Windows does not make a
  // directory unreadable for its owner, so a chmod-based case would pass there for no reason.
  const directory = path.join(os.tmpdir(), "hr-external-acp-eacces")
  const warnings = []
  const providers = readExternalAcpProviders({
    directory,
    warn: (message) => warnings.push(message),
    readDirectory: () => { throw Object.assign(new Error("EACCES: permission denied, scandir"), { code: "EACCES" }) }
  })
  assert.deepEqual(providers, [])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /Cannot read external ACP provider directory/)
})

test("a daemon started without --backend discovers an installed external harness like a built-in one", async () => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "hr-external-acp-detect-"))
  const bin = path.join(temporary, "bin")
  try {
    await mkdir(externalAcpProviderDirectory(temporary), { recursive: true })
    await writeProvider(externalAcpProviderDirectory(temporary), EXTERNAL_PROVIDER)
    await mkdir(bin)
    await writeFile(path.join(bin, "example-agent"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    // Discovery also looks outside PATH: per-user install directories, application bundles,
    // CODEX_PATH. Only files of this fixture exist for it, so a harness installed on the host
    // running the test cannot be found.
    const detect = (args) => resolveLaunchPlan(args, detectBackends({
      pathValue: bin,
      homeDirectory: temporary,
      environment: {},
      exists: (candidate) => candidate.startsWith(temporary + path.sep) && existsSync(candidate)
    }))
    const args = ["--state-dir", temporary]
    const restore = registerExternalProvidersFromArguments(args, {})
    try {
      const { config } = parseDaemonOptions(args, {}, detect)
      assert.equal(config.backend, "example-agent")
      assert.equal(config.acpCommand, "example-agent-acp")
    } finally {
      restore()
    }
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
})

test("a backend id is bounded and the ids of all shipped harnesses are reserved", async () => {
  await withProviderDirectory(async (directory) => {
    const longest = "a".repeat(64)
    await writeProvider(directory, { ...EXTERNAL_PROVIDER, id: longest }, "longest.json")
    await writeProvider(directory, { ...EXTERNAL_PROVIDER, id: "a".repeat(65) }, "too-long.json")
    const shipped = ["opencode", ...Object.keys(HARNESS_PROFILES)]
    for (const id of shipped) await writeProvider(directory, { ...EXTERNAL_PROVIDER, id })
    const warnings = []
    const providers = readExternalAcpProviders({ directory, reservedIDs: reservedBackendIDs(), warn: (message) => warnings.push(message) })
    assert.deepEqual(providers.map((provider) => provider.id), [longest])
    assert.equal(warnings.length, shipped.length + 1)
    for (const id of shipped) assert.ok(warnings.some((message) => message.includes(`id '${id}' belongs to`)), id)
  })
})

/** Values of every JSON type, so that each field is tried with the types it does not accept. */
const JSON_VALUES = [null, true, 1, -1, 1.5, "", "text", [], [1], [""], {}, { key: 1 }, { key: "text" }, { key: true }]
const REQUIRED_FIELDS = new Set(["id", "label", "command", "capabilities", "sessionContract", "lifecycleContract"])

test("a field of the wrong type skips its file, and a valid neighbor still loads", async () => {
  await withProviderDirectory(async (directory) => {
    await writeProvider(directory, { ...EXTERNAL_PROVIDER, id: "malformed", modelProviderOrder: {} }, "malformed.json")
    await writeProvider(directory, EXTERNAL_PROVIDER)
    const warnings = []
    const providers = readExternalAcpProviders({ directory, reservedIDs: reservedBackendIDs(), warn: (message) => warnings.push(message) })
    assert.deepEqual(providers.map((provider) => provider.id), ["example-agent"])
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /malformed\.json: 'modelProviderOrder' must be an array of non-empty strings/)
  })
})

test("whatever a field holds, a profile is either skipped or usable by the runtime", async () => {
  await withProviderDirectory(async (directory) => {
    for (const field of EXTERNAL_PROVIDER_FIELD_NAMES) {
      let accepted = 0
      let refused = 0
      for (const value of JSON_VALUES) {
        await writeProvider(directory, { ...EXTERNAL_PROVIDER, [field]: value }, "candidate.json")
        const warnings = []
        const [provider] = readExternalAcpProviders({ directory, reservedIDs: reservedBackendIDs(), warn: (message) => warnings.push(message) })
        if (!provider) {
          assert.equal(warnings.length, 1)
          refused += 1
          continue
        }
        accepted += 1
        const runtime = await createAcpProviderRuntime({
          provider,
          launch: { command: provider.command, args: provider.args },
          config: { roots: [directory], stateDirectory: directory }
        })
        runtime.modelCatalog.close?.()
      }
      assert.ok(refused > 0, `${field} accepts every type`)
      // sessionListScope and permissionMode accept only their own words, and a contract needs all
      // of its fields; the next test covers what they accept.
      if (!REQUIRED_FIELDS.has(field) && !["sessionListScope", "permissionMode"].includes(field)) assert.ok(accepted > 0, `${field} accepts nothing`)
    }
  })
})

test("the declarative part of every built-in profile is a valid external profile", async () => {
  await withProviderDirectory(async (directory) => {
    // JSON drops the hooks. What is left is the reference for what real harnesses declare, so the
    // rules must not refuse any of it.
    const expected = []
    for (const profile of Object.values(HARNESS_PROFILES)) {
      const id = `external-${profile.id}`
      expected.push(id)
      await writeProvider(directory, { ...profile, schemaVersion: 1, id })
    }
    const warnings = []
    const providers = readExternalAcpProviders({ directory, reservedIDs: reservedBackendIDs(), warn: (message) => warnings.push(message) })
    assert.deepEqual(warnings, [])
    assert.deepEqual(providers.map((provider) => provider.id), expected.sort())
  })
})

test("a hook that only a built-in profile can declare is dropped from a JSON profile", async () => {
  await withProviderDirectory(async (directory) => {
    // The server calls `listedTitle` as a function, so a string there must never reach it.
    await writeProvider(directory, { ...EXTERNAL_PROVIDER, listedTitle: "not a function" })
    const [provider] = readExternalAcpProviders({ directory, reservedIDs: reservedBackendIDs() })
    assert.equal("listedTitle" in provider, false)
  })
})

/** A minimal ACP agent over stdio, written from the protocol and not from the bridge's reading of
 * any adapter: newline-delimited JSON-RPC, `session/update` notifications, one reply per prompt. */
const MINIMAL_ACP_AGENT = `
import { createInterface } from "node:readline"
const sessions = new Map()
let next = 1
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n")
const update = (sessionId, update) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } })
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line)
  const reply = (result) => send({ jsonrpc: "2.0", id: request.id, result })
  if (request.method === "initialize") {
    reply({ protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [], agentInfo: { name: "minimal-acp", version: "1.0.0" } })
  } else if (request.method === "session/new") {
    const sessionId = "s" + next++
    sessions.set(sessionId, { cwd: request.params.cwd, messages: [] })
    reply({ sessionId, configOptions: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "model-a", options: [{ value: "model-a", name: "Model A" }, { value: "model-b", name: "Model B" }] }] })
  } else if (request.method === "session/list") {
    reply({ sessions: [...sessions].map(([sessionId, session]) => ({ sessionId, cwd: session.cwd })) })
  } else if (request.method === "session/load" || request.method === "session/resume") {
    const session = sessions.get(request.params.sessionId)
    if (!session) return send({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message: "Session not found" } })
    for (const text of session.messages) update(request.params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } })
    reply({ sessionId: request.params.sessionId, configOptions: [{ id: "model", category: "model", type: "select", currentValue: "model-a" }] })
  } else if (request.method === "session/set_config_option") {
    reply({})
  } else if (request.method === "session/prompt") {
    const sessionId = request.params.sessionId
    const text = request.params.prompt.filter((block) => block.type === "text").map((block) => block.text).join(" ")
    const answer = "echo:" + text
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } })
    sessions.get(sessionId)?.messages.push(answer)
    reply({ stopReason: "end_turn" })
  } else if (request.id !== undefined) {
    send({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "Method not found" } })
  }
})
`

test("an external harness runs a full Session lifecycle through the real ACP client over stdio", async () => {
  const { AcpClient } = await import("../src/acp-client.js")
  const { AcpService } = await import("../src/acp-service.js")
  const { AcpPromptEchoFilter } = await import("../src/acp-prompt-echo-filter.js")
  const temporary = await mkdtemp(path.join(os.tmpdir(), "hr-external-acp-stdio-"))
  const work = path.join(temporary, "work")
  try {
    await mkdir(work)
    const agent = path.join(temporary, "minimal-acp.mjs")
    await writeFile(agent, MINIMAL_ACP_AGENT, "utf8")
    await mkdir(externalAcpProviderDirectory(temporary), { recursive: true })
    // An id no earlier test in this file registered: a provider registered once stays for the
    // whole process, and this test must prove the launch it declares is the one that runs.
    await writeProvider(externalAcpProviderDirectory(temporary), { ...EXTERNAL_PROVIDER, id: "stdio-agent", command: process.execPath, args: [agent] })
    const restore = registerExternalAcpProviders(readExternalAcpProviders({
      directory: externalAcpProviderDirectory(temporary), reservedIDs: reservedBackendIDs()
    }))
    try {
      const provider = harnessProfile("stdio-agent")
      const acp = new AcpClient({ command: provider.command, args: provider.args, permissionMode: provider.permissionMode })
      const service = new AcpService(new AcpPromptEchoFilter(acp), { modelProviderID: provider.id })
      try {
        const created = await service.createSession({ directory: work })
        assert.match(created.id, /^s\d+$/)
        assert.deepEqual((await service.models(created.id)).map((model) => model.value), ["model-a", "model-b"])

        // The service announces changes; the transcript is the evidence. Read it after the turn.
        await service.promptAndWait(created.id, "hello external harness")
        const page = await service.messagePage(created.id, { limit: 50 })
        const text = page.messages.flatMap((message) => message.parts).filter((part) => part.type === "text").map((part) => part.text).join("\n")
        assert.match(text, /echo:hello external harness/)

        // The app addresses a model as `provider/model`; the service resolves it against the
        // adapter's own `model` option and switches through session/set_config_option.
        await service.setModel(created.id, `${provider.id}/model-b`)
        assert.equal((await service.models(created.id)).find((model) => model.currentValue)?.value, "model-b")

        const listed = await service.listSessions(work)
        assert.deepEqual(listed.map((session) => session.id), [created.id])
      } finally {
        await acp.close()
      }
    } finally {
      restore()
    }
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
})

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once("error", reject)
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

/** Start one public entrypoint, return the machine snapshot it serves, and stop its process tree. */
async function machineSnapshot(entrypoint, args, environment) {
  const port = await freePort()
  const child = spawn(process.execPath, [
    fileURLToPath(new URL(`../src/${entrypoint}`, import.meta.url)),
    ...args, "--host", "127.0.0.1", "--port", String(port), "--username", "harness", "--password", "secret"
  ], { env: environment, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" })
  let output = ""
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk })
  const closed = new Promise((resolve) => child.once("close", resolve))
  try {
    for (let attempt = 0; attempt < 150; attempt += 1) {
      if (child.exitCode !== null) break
      try {
        const response = await fetch(`http://127.0.0.1:${port}/v1/machine`, {
          headers: { authorization: `Basic ${Buffer.from("harness:secret").toString("base64")}` }
        })
        if (response.ok) return { snapshot: await response.json(), output }
      } catch { /* not listening yet */ }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error(`${entrypoint} did not serve its machine snapshot:\n${output}`)
  } finally {
    // The launcher runs the daemon as a child of its own, so stop the group and not one process.
    try {
      if (process.platform === "win32") stopWindowsProcessTree(child.pid)
      else process.kill(-child.pid, "SIGKILL")
    } catch { /* it already exited */ }
    await closed
  }
}

test("every entrypoint starts an external backend beside a built-in one, from either state directory", async () => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "hr-external-acp-start-"))
  const bin = path.join(temporary, "bin")
  const environment = {
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec } : {}),
    PATH: bin,
    HOME: temporary,
    USERPROFILE: temporary
  }
  try {
    await mkdir(bin)
    for (const command of ["example-agent", "codex"]) await writeFile(path.join(bin, command), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    const defaultDirectory = path.join(temporary, ".harness-remote")
    const otherDirectory = path.join(temporary, "other-state")
    for (const directory of [defaultDirectory, otherDirectory]) {
      await mkdir(externalAcpProviderDirectory(directory), { recursive: true })
      await writeProvider(externalAcpProviderDirectory(directory), EXTERNAL_PROVIDER)
      await writeProvider(externalAcpProviderDirectory(directory), { ...EXTERNAL_PROVIDER, id: "malformed", modelProviderOrder: {} })
    }
    for (const entrypoint of ["launcher.js", "daemon-cli.js", "cli.js"]) {
      for (const stateArguments of [[], ["--state-dir", otherDirectory]]) {
        const { snapshot, output } = await machineSnapshot(entrypoint, ["--backend", "example-agent", ...stateArguments], environment)
        const agents = snapshot.agents.map((agent) => agent.id)
        const context = `${entrypoint} ${stateArguments.join(" ")}\n${output}`
        assert.ok(agents.includes("example-agent"), context)
        // cli.js is the single-harness bridge; the two others host every detected harness.
        assert.equal(agents.includes("codex"), entrypoint !== "cli.js", context)
        assert.equal(agents.includes("malformed"), false, context)
        assert.match(output, /malformed\.json: 'modelProviderOrder' must be/)
      }
    }
  } finally {
    await rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})
