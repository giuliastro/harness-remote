import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import test from "node:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { AcpClient, MAX_MESSAGE_CHARS, nativeSessionCwd } from "../src/acp-client.js"
import { AcpService } from "../src/acp-service.js"
import { harnessProfile } from "../src/harness-profiles.js"

test("PI auto-approves supported ACP requests; other harnesses retain manual decisions", () => {
  for (const id of ["omp", "pi", "claude", "copilot", "opencode2", "mimo", "codex", "deepseek", "antigravity"]) {
    const profile = harnessProfile(id)
    assert.equal(profile.permissionMode, id === "pi" ? "allow" : "prompt", id)
    assert.equal(profile.capabilities.permissions, true, id)
  }
})

test("a missing native project directory reports the path instead of a misleading executable ENOENT", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "harness-acp-missing-project-"))
  try {
    const missing = path.join(root, "removed-project")
    const client = new AcpClient({ command: process.execPath, args: [], cwd: missing })
    await assert.rejects(client.start(), (error) => error.message.includes(missing) && /project directory does not exist/.test(error.message))
    assert.equal(client.processID, undefined)
    const file = path.join(root, "a-file")
    await writeFile(file, "test")
    const fileClient = new AcpClient({ command: process.execPath, args: [], cwd: file })
    await assert.rejects(fileClient.start(), /project path is not a directory/)
    assert.equal(fileClient.processID, undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

class FakeChild extends EventEmitter {
  killed = false
  pid = 4242
  exitCode = null
  signalCode = null
  stdout = new EventEmitter()
  stderr = new EventEmitter()
  writes = []

  constructor(onRequest) {
    super()
    this.stdout.setEncoding = () => undefined
    this.stderr.setEncoding = () => undefined
    this.stdin = {
      writable: true,
      write: (line, callback) => {
        this.writes.push(JSON.parse(line))
        onRequest(this, this.writes.at(-1))
        callback?.()
        return true
      }
    }
  }

  respond(message, splitAt) {
    const line = `${JSON.stringify(message)}\n`
    if (splitAt) {
      this.stdout.emit("data", line.slice(0, splitAt))
      this.stdout.emit("data", line.slice(splitAt))
    } else {
      this.stdout.emit("data", line)
    }
  }

  kill(signal = "SIGTERM") {
    this.killed = true
    this.stdin.writable = false
    this.signalCode = signal
    this.emit("exit", null, signal)
    this.emit("close", null, signal)
    return true
  }
}

test("a quiet PI prompt stays pending while its adapter confirms the turn is running", async () => {
  let promptID
  let queries = 0
  const child = new FakeChild((current, request) => {
    if (request.method === "initialize") {
      current.respond({ jsonrpc: "2.0", id: request.id, result: {
        agentInfo: { name: "@automatalabs/pi-acp" }, _meta: { loadedTurn: { supported: true } }
      } })
    } else if (request.method === "session/prompt") {
      promptID = request.id
    } else if (request.method === "_session/loaded_turn/query") {
      assert.equal(request.params.sessionId, "pi-compacting")
      queries += 1
      current.respond({ jsonrpc: "2.0", id: request.id, result: { status: "running" } })
      if (queries === 2) {
        current.respond({ jsonrpc: "2.0", id: promptID, result: { stopReason: "end_turn" } })
      }
    }
  })
  const client = new AcpClient({ spawnProcess: () => child })
  try {
    await client.start()
    assert.deepEqual(await client.request("session/prompt", { sessionId: "pi-compacting" }, 20), { stopReason: "end_turn" })
    assert.equal(queries, 2)
    assert.deepEqual(client.diagnostics().pendingRequests, [])
  } finally { await client.close() }
})

function fakeSpawn(handler, calls = []) {
  return (command, args) => {
    calls.push({ command, args })
    return new FakeChild(handler)
  }
}

function respondToHandshake(child, request, authMethods = [{ id: "agent" }]) {
  if (request.method === "initialize") {
    child.respond({
      jsonrpc: "2.0",
      id: request.id,
      result: {
        agentInfo: { name: "oh-my-pi", version: "17.0.7" },
        authMethods
      }
    }, 12)
  }
  if (request.method === "authenticate") child.respond({ jsonrpc: "2.0", id: request.id, result: {} })
}

test("initializes, authenticates, and lists ACP sessions", async () => {
  const client = new AcpClient({
    spawnProcess: fakeSpawn((child, request) => {
      respondToHandshake(child, request)
      if (request.method === "session/list") {
        child.respond({ jsonrpc: "2.0", id: request.id, result: { sessions: [{ sessionId: "session-1" }] } })
      }
    })
  })

  assert.deepEqual(await client.listSessions(), [{ sessionId: "session-1" }])
  assert.deepEqual(client.agentInfo, { name: "oh-my-pi", version: "17.0.7" })
  assert.equal(client.processID, 4242)
  client.close()
  assert.equal(client.processID, undefined)
})

test("concurrent starts wait for the same completed initialization before sending Session RPCs", async () => {
  let initialized
  const sent = []
  const client = new AcpClient({ spawnProcess: fakeSpawn((child, request) => {
    sent.push(request.method)
    if (request.method === "initialize") initialized = () => respondToHandshake(child, request)
    else if (request.method === "authenticate") respondToHandshake(child, request)
    else if (request.method === "session/list") child.respond({ jsonrpc: "2.0", id: request.id, result: { sessions: [] } })
  }) })
  try {
    const starting = client.start()
    const listing = client.listSessions()
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(sent, ["initialize"])
    initialized()
    await Promise.all([starting, listing])
    assert.deepEqual(sent, ["initialize", "authenticate", "session/list"])
  } finally { await client.close() }
})

test("preserves ACP Session pagination and sends an opaque cursor unchanged", async () => {
  const listRequests = []
  const client = new AcpClient({
    spawnProcess: fakeSpawn((child, request) => {
      respondToHandshake(child, request)
      if (request.method === "session/list") {
        listRequests.push(request.params)
        child.respond({
          jsonrpc: "2.0",
          id: request.id,
          result: {
            sessions: [{ sessionId: request.params.cursor ? "session-2" : "session-1" }],
            ...(request.params.cursor ? {} : { nextCursor: "opaque+/cursor==" })
          }
        })
      }
    })
  })

  assert.deepEqual(await client.listSessionPage(), {
    sessions: [{ sessionId: "session-1" }],
    nextCursor: "opaque+/cursor=="
  })
  assert.deepEqual(await client.listSessionPage("opaque+/cursor=="), {
    sessions: [{ sessionId: "session-2" }]
  })
  assert.deepEqual(listRequests, [{}, { cursor: "opaque+/cursor==" }])
  client.close()
})

test("a URI-style Windows cwd becomes a native path, and nothing else changes", () => {
  assert.equal(nativeSessionCwd("/C:/Software/app", "win32"), "C:\\Software\\app")
  assert.equal(nativeSessionCwd("/c:/Software/app", "win32"), "C:\\Software\\app")
  assert.equal(nativeSessionCwd("/C:", "win32"), "C:\\")
  assert.equal(nativeSessionCwd("C:\\Software\\app", "win32"), "C:\\Software\\app")
  assert.equal(nativeSessionCwd("/home/user/app", "win32"), "/home/user/app")
  assert.equal(nativeSessionCwd("/C:/Software/app", "linux"), "/C:/Software/app")
  assert.equal(nativeSessionCwd(undefined, "win32"), undefined)
})

test("a pending permission stays visible in its project after the harness relists the Session cwd as a URI path", { skip: process.platform !== "win32" }, async () => {
  const directory = "C:\\Software\\app"
  let child
  const client = new AcpClient({
    spawnProcess: fakeSpawn((fake, request) => {
      child = fake
      respondToHandshake(fake, request)
      if (request.method === "session/new") fake.respond({ jsonrpc: "2.0", id: request.id, result: { sessionId: "agy-1" } })
      if (request.method === "session/list") {
        fake.respond({ jsonrpc: "2.0", id: request.id, result: { sessions: [{ sessionId: "agy-1", cwd: "/C:/Software/app" }] } })
      }
    })
  })
  const service = new AcpService(client)
  try {
    await service.createSession({ directory })
    service.rememberListedSessions(await client.listSessions())
    child.respond({
      jsonrpc: "2.0",
      id: 90,
      method: "session/request_permission",
      params: { sessionId: "agy-1", toolCall: { toolCallId: "t", title: "Run" }, options: [{ optionId: "ok", kind: "allow_once" }] }
    })
    assert.deepEqual(service.permissions(directory).map(({ sessionID }) => sessionID), ["agy-1"])
  } finally {
    await client.close()
  }
})

test("caches a Session page briefly and refetches it after a completed mutation", async () => {
  let listings = 0
  const client = new AcpClient({
    spawnProcess: fakeSpawn((child, request) => {
      respondToHandshake(child, request)
      if (request.method === "session/list") {
        listings += 1
        child.respond({
          jsonrpc: "2.0",
          id: request.id,
          result: { sessions: [{ sessionId: `session-${listings}` }] }
        })
      }
      if (request.method === "session/new") {
        child.respond({ jsonrpc: "2.0", id: request.id, result: { sessionId: "session-new" } })
      }
    })
  })
  try {
    assert.deepEqual(await client.listSessions(), [{ sessionId: "session-1" }])
    // The background status polls land inside this window and must not each cost an RPC.
    assert.deepEqual(await client.listSessions(), [{ sessionId: "session-1" }])
    assert.equal(listings, 1)
    // A completed mutation can change what the listing reports, so the next read is fresh.
    assert.deepEqual(await client.request("session/new", { cwd: "/repo", mcpServers: [] }), { sessionId: "session-new" })
    assert.deepEqual(await client.listSessions(), [{ sessionId: "session-2" }])
    assert.equal(listings, 2)
    // A mutation that bypassed this adapter (a journal rename) invalidates explicitly.
    client.invalidateSessionList()
    assert.deepEqual(await client.listSessions(), [{ sessionId: "session-3" }])
    assert.equal(listings, 3)
  } finally { await client.close() }
})

test("merges provider-scoped environment overrides and preserves the native project cwd", async () => {
  let spawnOptions
  const client = new AcpClient({
    environment: { HARNESS_TEST_MARKER: "provider" },
    cwd: "/native/project",
    spawnProcess: (command, args, options) => {
      spawnOptions = options
      return new FakeChild((child, request) => respondToHandshake(child, request))
    }
  })

  await client.start()
  assert.equal(spawnOptions.env.HARNESS_TEST_MARKER, "provider")
  assert.equal(spawnOptions.cwd, "/native/project")
  const inherited = Object.entries(process.env).find(([, value]) => value !== undefined)
  assert.ok(inherited, "the test process must expose at least one environment variable")
  assert.equal(spawnOptions.env[inherited[0]], inherited[1])
  client.close()
})

test("launches an ACP adapter with the configured command and arguments", async () => {
  const calls = []
  const client = new AcpClient({
    command: "npx",
    args: ["-y", "@victor-software-house/pi-acp"],
    spawnProcess: fakeSpawn((child, request) => respondToHandshake(child, request), calls)
  })

  await client.start()
  assert.deepEqual(calls, [{ command: "npx", args: ["-y", "@victor-software-house/pi-acp"] }])
  client.close()
})

test("accepts alternate or absent ACP authentication methods", async () => {
  let authenticatedMethod
  const alternate = new AcpClient({
    spawnProcess: fakeSpawn((child, request) => {
      respondToHandshake(child, request, [{ id: "pi_terminal_login" }])
      if (request.method === "authenticate") authenticatedMethod = request.params.methodId
    })
  })
  await alternate.start()
  assert.equal(authenticatedMethod, "pi_terminal_login")
  alternate.close()

  const unauthenticated = new AcpClient({
    spawnProcess: fakeSpawn((child, request) => respondToHandshake(child, request, []))
  })
  await unauthenticated.start()
  unauthenticated.close()
})

test("can skip authenticate when a provider advertises a non-implemented auth method", async () => {
  let authenticateRequests = 0
  const client = new AcpClient({
    authenticate: false,
    spawnProcess: fakeSpawn((child, request) => {
      respondToHandshake(child, request, [{ id: "opencode-login" }])
      if (request.method === "authenticate") authenticateRequests += 1
    })
  })

  await client.start()
  assert.equal(authenticateRequests, 0)
  client.close()
})

test("prefers the profile's auth method over the first advertised one", async () => {
  // Codex's adapter lists `api-key` first, which demands an API key from the environment;
  // a `codex login` is what `chat-gpt` reads from disk, so the profile names it explicitly.
  let authenticatedMethod
  const preferred = new AcpClient({
    preferredAuthMethod: "chat-gpt",
    spawnProcess: fakeSpawn((child, request) => {
      respondToHandshake(child, request, [{ id: "api-key" }, { id: "chat-gpt" }])
      if (request.method === "authenticate") authenticatedMethod = request.params.methodId
    })
  })
  await preferred.start()
  assert.equal(authenticatedMethod, "chat-gpt")
  preferred.close()

  let fellBack
  const missing = new AcpClient({
    preferredAuthMethod: "chat-gpt",
    spawnProcess: fakeSpawn((child, request) => {
      respondToHandshake(child, request, [{ id: "pi_terminal_login" }])
      if (request.method === "authenticate") fellBack = request.params.methodId
    })
  })
  await missing.start()
  assert.equal(fellBack, "pi_terminal_login", "an unadvertised preference must fall back to the generic choice")
  missing.close()
})

test("forwards ACP notifications and request errors", async () => {
  const client = new AcpClient({
    spawnProcess: fakeSpawn((child, request) => {
      respondToHandshake(child, request)
      if (request.method === "session/test") {
        child.respond({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "session-1" } })
        child.respond({ jsonrpc: "2.0", id: request.id, error: { message: "denied" } })
      }
    })
  })
  const notifications = []
  client.on("notification", (message) => notifications.push(message))
  await client.start()
  await assert.rejects(client.request("session/test", {}), /denied/)
  assert.deepEqual(notifications, [{ jsonrpc: "2.0", method: "session/update", params: { sessionId: "session-1" } }])
  client.close()
})

test("keeps the detail an adapter hides behind a generic error message", async () => {
  // Codex answers a refused load with a bare "Internal error" and puts the reason in data.details,
  // so the app showed nothing a user could act on for the commonest failure this backend has.
  const client = new AcpClient({
    spawnProcess: fakeSpawn((child, request) => {
      respondToHandshake(child, request)
      if (request.method === "session/load") {
        child.respond({
          jsonrpc: "2.0",
          id: request.id,
          error: { code: -32603, message: "Internal error", data: { details: "thread session-1 already has an active writer" } }
        })
      }
      if (request.method === "session/plain") {
        child.respond({ jsonrpc: "2.0", id: request.id, error: { code: -32603, message: "Internal error" } })
      }
    })
  })
  await client.start()
  await assert.rejects(
    client.request("session/load", {}),
    /Internal error: thread session-1 already has an active writer/
  )
  await assert.rejects(client.request("session/plain", {}), /^Error: Internal error$/, "no detail must add no noise")
  client.close()
})

/** Builds an adapter that asks permission once, offering reject, allow-always and allow-once. */
function permissionAskingChild() {
  return new FakeChild((current, request) => {
    respondToHandshake(current, request)
    if (request.method !== "session/prompt") return
    current.respond({
      jsonrpc: "2.0",
      id: 99,
      method: "session/request_permission",
      params: {
        sessionId: "session-1",
        options: [
          { optionId: "reject", kind: "reject_once", name: "Reject" },
          { optionId: "always", kind: "allow_always", name: "Always allow" },
          { optionId: "once", kind: "allow_once", name: "Allow once" }
        ]
      }
    })
    current.respond({ jsonrpc: "2.0", id: request.id, result: { stopReason: "end_turn" } })
  })
}

test("holds permission requests until an explicit reply and maps once, always, and reject", async () => {
  const child = permissionAskingChild()
  const client = new AcpClient({ permissionMode: "prompt", spawnProcess: () => child })
  const requests = []
  client.on("permission-request", (request) => requests.push(request))
  await client.start()

  assert.deepEqual(await client.request("session/prompt", {}), { stopReason: "end_turn" })
  assert.deepEqual(requests, [{
    id: 99,
    params: {
      sessionId: "session-1",
      options: [
        { optionId: "reject", kind: "reject_once", name: "Reject" },
        { optionId: "always", kind: "allow_always", name: "Always allow" },
        { optionId: "once", kind: "allow_once", name: "Allow once" }
      ]
    }
  }])
  assert.equal(child.writes.some((message) => message.id === 99), false, "no permission response is sent automatically")
  assert.equal(client.replyPermission(99, "once"), true)
  assert.deepEqual(child.writes.find((message) => message.id === 99).result.outcome, { outcome: "selected", optionId: "once" })
  assert.throws(() => client.replyPermission(99, "always"), /no longer pending/, "each request can be answered once")

  const nextChild = permissionAskingChild()
  await client.close()
  const second = new AcpClient({ spawnProcess: () => nextChild })
  await second.start()
  await second.request("session/prompt", {})
  second.replyPermission(99, "always")
  assert.deepEqual(nextChild.writes.find((message) => message.id === 99).result.outcome, { outcome: "selected", optionId: "always" })

  const rejectChild = permissionAskingChild()
  await second.close()
  const third = new AcpClient({ spawnProcess: () => rejectChild })
  await third.start()
  await third.request("session/prompt", {})
  third.replyPermission(99, "reject")
  assert.deepEqual(rejectChild.writes.find((message) => message.id === 99).result.outcome, { outcome: "selected", optionId: "reject" })
  await third.close()
})

test("PI auto-approves only the current tool call without surfacing a prompt", async () => {
  const child = permissionAskingChild()
  const client = new AcpClient({ permissionMode: "allow", spawnProcess: () => child })
  const requests = []
  client.on("permission-request", (request) => requests.push(request))
  await client.start()
  try {
    await client.request("session/prompt", {})
    assert.deepEqual(requests, [])
    assert.deepEqual(child.writes.find((message) => message.id === 99)?.result?.outcome, {
      outcome: "selected", optionId: "once"
    })
    assert.throws(() => client.replyPermission(99, "once"), /no longer pending/)
  } finally { await client.close() }
})

test("permission mode overrides persist per Session without changing other Sessions", async () => {
  let nextPermissionID = 100
  const promptIDs = new Map()
  const permissionIDs = new Map()
  const child = new FakeChild((current, request) => {
    respondToHandshake(current, request)
    if (request.method === "session/prompt") {
      const sessionID = request.params.sessionId
      const permissionID = nextPermissionID++
      promptIDs.set(permissionID, request.id)
      permissionIDs.set(permissionID, sessionID)
      current.respond({
        jsonrpc: "2.0",
        id: permissionID,
        method: "session/request_permission",
        params: {
          sessionId: sessionID,
          options: [
            { optionId: "once", kind: "allow_once", name: "Allow once" },
            { optionId: "always", kind: "allow_always", name: "Always allow" }
          ]
        }
      })
    }
    const sessionID = permissionIDs.get(request.id)
    if (sessionID) {
      permissionIDs.delete(request.id)
      current.respond({ jsonrpc: "2.0", id: promptIDs.get(request.id), result: { stopReason: "end_turn" } })
    }
  })
  const client = new AcpClient({ permissionMode: "allow", spawnProcess: () => child })
  const requests = []
  client.on("permission-request", (request) => requests.push(request))
  client.setPermissionMode("session-ask", "prompt")
  assert.throws(() => client.setPermissionMode("session-ask", "sometimes"), /must be allow or prompt/)
  await client.start()
  try {
    const askTurn = client.request("session/prompt", { sessionId: "session-ask" })
    assert.equal(requests.length, 1, "the ask override surfaces a permission request")
    assert.equal(requests[0].params.sessionId, "session-ask")
    assert.equal(client.replyPermission(requests[0].id, "always"), true)
    assert.deepEqual(await askTurn, { stopReason: "end_turn" })

    assert.deepEqual(await client.request("session/prompt", { sessionId: "session-auto" }), { stopReason: "end_turn" })
    assert.equal(requests.length, 1, "the ask override does not change the default auto policy for another Session")
    client.setPermissionMode("session-auto", "prompt")
    const switchedTurn = client.request("session/prompt", { sessionId: "session-auto" })
    assert.equal(requests[1].params.sessionId, "session-auto")
    assert.equal(client.replyPermission(requests[1].id, "once"), true)
    assert.deepEqual(await switchedTurn, { stopReason: "end_turn" })

    const secondAskTurn = client.request("session/prompt", { sessionId: "session-ask" })
    assert.equal(requests.length, 3, "the Session override remains in effect for later requests")
    assert.equal(client.replyPermission(requests[2].id, "always"), true)
    assert.deepEqual(await secondAskTurn, { stopReason: "end_turn" })
  } finally { await client.close() }
})

test("PI auto-approves when the adapter offers only a one-time grant", async () => {
  let promptID
  const child = new FakeChild((current, request) => {
    respondToHandshake(current, request)
    if (request.method === "session/prompt") {
      promptID = request.id
      current.respond({
        jsonrpc: "2.0", id: 78, method: "session/request_permission",
        params: { sessionId: "session-1", options: [{ optionId: "yes", kind: "allow_once" }] }
      })
    }
    if (request.id === 78 && request.result) {
      current.respond({ jsonrpc: "2.0", id: promptID, result: { stopReason: "end_turn" } })
    }
  })
  const client = new AcpClient({ permissionMode: "allow", spawnProcess: () => child })
  const requests = []
  client.on("permission-request", (request) => requests.push(request))
  await client.start()
  try {
    assert.deepEqual(await client.request("session/prompt", {}), { stopReason: "end_turn" })
    assert.deepEqual(requests, [])
    assert.deepEqual(child.writes.find((message) => message.id === 78)?.result?.outcome, {
      outcome: "selected", optionId: "yes"
    })
  } finally { await client.close() }
})

test("PI does not auto-approve when the adapter offers only reject", async () => {
  const child = new FakeChild((current, request) => {
    respondToHandshake(current, request)
    if (request.method === "session/prompt") {
      current.respond({
        jsonrpc: "2.0", id: 79, method: "session/request_permission",
        params: { sessionId: "session-1", options: [{ optionId: "no", kind: "reject_once" }] }
      })
      current.respond({ jsonrpc: "2.0", id: request.id, result: { stopReason: "end_turn" } })
    }
  })
  const client = new AcpClient({ permissionMode: "allow", spawnProcess: () => child })
  const requests = []
  client.on("permission-request", (request) => requests.push(request))
  await client.start()
  try {
    await client.request("session/prompt", {})
    assert.equal(requests.length, 1)
    assert.equal(requests[0].id, 79)
    assert.equal(child.writes.some((message) => message.id === 79), false)
  } finally { await client.close() }
})

test("cancels a pending permission when its Session stops", async () => {
  const child = permissionAskingChild()
  const client = new AcpClient({ spawnProcess: () => child })
  await client.start()
  try {
    await client.request("session/prompt", {})
    client.cancelPermissions("session-1")
    assert.deepEqual(child.writes.find((message) => message.id === 99).result, { outcome: { outcome: "cancelled" } })
    assert.throws(() => client.replyPermission(99, "once"), /no longer pending/)
  } finally { await client.close() }
})

test("a prompt remains alive while its ACP permission waits for a user decision", async () => {
  let promptID
  const child = new FakeChild((current, request) => {
    respondToHandshake(current, request)
    if (request.method === "session/prompt") {
      promptID = request.id
      current.respond({ jsonrpc: "2.0", id: 77, method: "session/request_permission", params: {
        sessionId: "session-1", options: [{ optionId: "yes", kind: "allow_once" }]
      } })
    }
    if (request.id === 77 && request.result) {
      current.respond({ jsonrpc: "2.0", id: promptID, result: { stopReason: "end_turn" } })
    }
  })
  const client = new AcpClient({ spawnProcess: () => child })
  await client.start()
  try {
    const prompt = client.request("session/prompt", { sessionId: "session-1" }, 15)
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.equal(child.writes.some((message) => message.id === 77), false)
    assert.equal(client.replyPermission(77, "once"), true)
    assert.deepEqual(await prompt, { stopReason: "end_turn" })
  } finally { await client.close() }
})

test("still declines agent-initiated requests it does not implement", async () => {
  const child = new FakeChild((current, request) => {
    respondToHandshake(current, request)
    if (request.method === "session/prompt") {
      current.respond({ jsonrpc: "2.0", id: 98, method: "fs/write_text_file", params: {} })
      current.respond({ jsonrpc: "2.0", id: request.id, result: { stopReason: "end_turn" } })
    }
  })
  const client = new AcpClient({ permissionMode: "allow", spawnProcess: () => child })
  const observed = []
  client.on("agent-request", (message) => observed.push(message.method))
  await client.start()

  assert.deepEqual(await client.request("session/prompt", {}), { stopReason: "end_turn" })
  assert.deepEqual(observed, ["fs/write_text_file"])
  const reply = child.writes.find((message) => message.id === 98)
  assert.ok(reply, "the bridge must reply rather than let the agent wait")
  assert.equal(reply.error.code, -32601)
  client.close()
})

test("rejects malformed or unavailable permission replies and keeps requests pending", async () => {
  const child = new FakeChild((current, request) => {
    respondToHandshake(current, request)
    if (request.method !== "session/prompt") return
    current.respond({ jsonrpc: "2.0", id: 97, method: "session/request_permission", params: { options: [null, { optionId: "once", kind: "allow_once" }] } })
    current.respond({ jsonrpc: "2.0", id: request.id, result: { stopReason: "end_turn" } })
  })
  const client = new AcpClient({ permissionMode: "prompt", spawnProcess: () => child })
  const protocolErrors = []
  client.on("protocol-error", (error) => protocolErrors.push(error.message))
  await client.start()
  try {
    assert.deepEqual(await client.request("session/prompt", {}), { stopReason: "end_turn" })
    assert.equal(child.writes.some((message) => message.id === 97), false)
    assert.throws(() => client.replyPermission(97, "sometimes"), /must be once, always, or reject/)
    assert.throws(() => client.replyPermission(97, "always"), /does not offer always/)
    assert.equal(client.replyPermission(97, "once"), true)
    assert.throws(() => client.replyPermission(97, "once"), /no longer pending/)
    assert.deepEqual(child.writes.find((message) => message.id === 97)?.result.outcome, { outcome: "selected", optionId: "once" })
    assert.equal(protocolErrors.length, 0)
  } finally { await client.close() }
})

test("clears pending permission requests on close and process exit", async () => {
  const children = []
  const client = new AcpClient({ spawnProcess: () => {
    const child = permissionAskingChild()
    children.push(child)
    return child
  } })
  await client.start()
  await client.request("session/prompt", {})
  await client.close()
  assert.throws(() => client.replyPermission(99, "once"), /no longer pending/)

  const exiting = new AcpClient({ spawnProcess: () => {
    const child = permissionAskingChild()
    children.push(child)
    return child
  } })
  await exiting.start()
  await exiting.request("session/prompt", {})
  children[1].emit("exit", 1, null)
  assert.throws(() => exiting.replyPermission(99, "once"), /no longer pending/)
})

test("reports malformed and duplicate permission request ids without replacing the pending request", async () => {
  const child = new FakeChild((current, request) => {
    respondToHandshake(current, request)
    if (request.method !== "session/prompt") return
    const permission = { jsonrpc: "2.0", id: 96, method: "session/request_permission", params: { options: [{ optionId: "once", kind: "allow_once" }] } }
    current.respond({ ...permission, id: null })
    current.respond(permission)
    current.respond({ ...permission, params: { options: [{ optionId: "other", kind: "allow_once" }] } })
    current.respond({ jsonrpc: "2.0", id: request.id, result: { stopReason: "end_turn" } })
  })
  const client = new AcpClient({ spawnProcess: () => child })
  const requests = []
  const errors = []
  client.on("permission-request", (event) => requests.push(event))
  client.on("protocol-error", (error) => errors.push(error.message))
  await client.start()
  try {
    await client.request("session/prompt", {})
    assert.equal(requests.length, 1)
    assert.equal(errors.length, 2)
    assert.equal(client.replyPermission(96, "once"), true)
    assert.deepEqual(child.writes.find((message) => message.id === 96).result.outcome, { outcome: "selected", optionId: "once" })
  } finally { await client.close() }
})

test("reports why the adapter died instead of only its exit code", async () => {
  // The PI ACP adapter requires Bun, and when it is missing the shell explains that on
  // stderr while the exit code alone says nothing. Windows wraps the message over two
  // lines, so a single trailing line would drop the part that names the missing command.
  const child = new FakeChild((current, request) => {
    if (request.method !== "initialize") return
    current.stderr.emit("data", '"bun" is not recognized as an internal or external command,\n')
    current.stderr.emit("data", "operable program or batch file.\n")
    current.emit("exit", 1, null)
  })
  const client = new AcpClient({ spawnProcess: () => child })

  await assert.rejects(client.start(), (error) => {
    assert.match(error.message, /ACP adapter exited \(1\)/)
    assert.match(error.message, /"bun" is not recognized/, "the failing prerequisite must reach the caller")
    return true
  })
})

test("rejects an in-flight request when ACP exits", async () => {
  const child = new FakeChild((current, request) => {
    respondToHandshake(current, request)
    if (request.method === "session/hang") current.emit("exit", 1, null)
  })
  const client = new AcpClient({ spawnProcess: () => child })
  await client.start()
  await assert.rejects(client.request("session/hang", {}), /ACP adapter exited \(1\)/)
})

test("reports the missing module rather than the tail of a Node stack trace", async () => {
  const child = new FakeChild((current, request) => {
    if (request.method !== "initialize") return
    current.stderr.emit("data", "Error: Cannot find module 'npx-cli.js'\n  at internal\n  code: 'MODULE_NOT_FOUND',\n  requireStack: []\n}\nNode.js v24.13.1\n")
    current.emit("exit", 1, null)
  })
  const client = new AcpClient({ spawnProcess: () => child })
  await assert.rejects(client.start(), /Cannot find module 'npx-cli\.js'/)
})

test("waits for a closing child before restart and ignores its late error", async () => {
  const children = []
  const client = new AcpClient({
    spawnProcess: () => {
      const child = new FakeChild((current, request) => respondToHandshake(current, request))
      children.push(child)
      return child
    }
  })
  await client.start()
  const first = children[0]
  const pendingRequest = client.request("session/hang", {})
  first.kill = (signal) => {
    first.killed = true
    first.stdin.writable = false
    first.signals = [...(first.signals || []), signal]
    return true
  }

  const closing = client.close()
  await assert.rejects(pendingRequest, /ACP adapter closed/, "close must reject pending RPCs before waiting for process exit")
  const restarting = client.start()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(children.length, 1, "restart must wait until the previous process exits")
  assert.deepEqual(first.signals, ["SIGTERM"])

  first.emit("exit", null, "SIGTERM")
  first.emit("close", null, "SIGTERM")
  await Promise.all([closing, restarting])
  assert.equal(children.length, 2)
  first.emit("error", new Error("late old child error"))
  assert.equal(client.processID, 4242, "an old process event must not clear the current child")
  await client.close()
})

test("malformed adapter messages and throwing listeners are reported instead of crashing", async () => {
  const client = new AcpClient({
    spawnProcess: fakeSpawn((current, request) => {
      respondToHandshake(current, request)
      if (request.method === "session/list") {
        // Bad traffic arrives ahead of the real reply, which must still be delivered.
        current.stdout.emit("data", "null\n42\n[]\n")
        current.respond({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "plan" } } })
        current.respond({ jsonrpc: "2.0", id: request.id, result: { sessions: [] } })
      }
    })
  })
  const protocolErrors = []
  client.on("protocol-error", (error) => protocolErrors.push(error.message))
  client.on("notification", ({ params }) => params.update.entries.map(() => undefined))
  try {
    assert.deepEqual(await client.listSessions(), [])
    assert.equal(protocolErrors.length, 4)
    assert.deepEqual(protocolErrors.slice(0, 3), Array(3).fill("ACP adapter emitted a non-object JSON-RPC message"))
    assert.match(protocolErrors[3], /^ACP adapter message handling failed: .*map/)
  } finally { await client.close() }
})


test("Codex discovers native sessions without triggering interactive authentication", async () => {
  const profile = harnessProfile("codex")
  const sent = []
  const client = new AcpClient({
    authenticate: profile.authenticate,
    preferredAuthMethod: profile.authMethod,
    spawnProcess: fakeSpawn((child, request) => {
      sent.push(request.method)
      respondToHandshake(child, request, [{ id: "api-key" }, { id: "chat-gpt" }])
      if (request.method === "session/list") child.respond({ jsonrpc: "2.0", id: request.id, result: { sessions: [{ sessionId: "desktop-session" }] } })
    })
  })
  try {
    assert.deepEqual(await client.listSessions(), [{ sessionId: "desktop-session" }])
    assert.equal(sent.includes("authenticate"), false)
  } finally { await client.close() }
})

test("an adapter whose stdin fails with EPIPE rejects the request without crashing the daemon", async () => {
  // A configured harness whose CLI is not installed exits at once: writing the handshake to its
  // stdin fails with EPIPE, and the stream also emits "error". Unhandled, that error crashed the
  // whole bridge process (systemd then restarted it, and phones saw the machine go offline).
  const client = new AcpClient({
    spawnProcess: () => {
      const child = new FakeChild(() => {})
      const stdin = new EventEmitter()
      stdin.writable = true
      stdin.write = (_line, callback) => {
        setImmediate(() => {
          const error = Object.assign(new Error("write EPIPE"), { code: "EPIPE" })
          callback?.(error)
          stdin.emit("error", error)
          child.emit("exit", 127, null)
        })
        return false
      }
      child.stdin = stdin
      return child
    }
  })
  await assert.rejects(client.start(), /EPIPE|exited/)
  client.close()
})

test("kills an adapter whose stdout line exceeds the size limit and restarts cleanly", async () => {
  const children = []
  const client = new AcpClient({
    spawnProcess: () => {
      const child = new FakeChild((current, request) => respondToHandshake(current, request))
      children.push(child)
      return child
    }
  })
  const protocolErrors = []
  const exits = []
  client.on("protocol-error", (error) => protocolErrors.push(error.message))
  client.on("exit", (error) => exits.push(error.message))
  try {
    await client.start()
    const hanging = client.request("session/hang", {})
    const assertion = assert.rejects(hanging, /exceeded the size limit/)
    // Exactly at the limit with no newline yet is still a line in flight, not a runaway.
    children[0].stdout.emit("data", "x".repeat(MAX_MESSAGE_CHARS))
    assert.equal(children[0].killed, false)
    assert.deepEqual(protocolErrors, [])
    children[0].stdout.emit("data", "x")
    await assertion
    assert.equal(protocolErrors.length, 1)
    assert.match(protocolErrors[0], /exceeded the size limit/)
    assert.equal(exits.length, 1, "the kill must surface once, as the adapter's exit")
    assert.match(exits[0], /exceeded the size limit/)
    assert.equal(children[0].killed, true)
    assert.equal(client.processID, undefined)
    // The oversized partial line must not be prefixed onto the next process's first message.
    await client.start()
    assert.equal(children.length, 2)
    assert.equal(client.processID, 4242)
  } finally { await client.close() }
})

test("delivers a complete ACP line just under the size limit, split across chunks", async () => {
  const child = new FakeChild((current, request) => respondToHandshake(current, request))
  const client = new AcpClient({ spawnProcess: () => child })
  const notifications = []
  client.on("notification", (message) => notifications.push(message))
  try {
    await client.start()
    const prefix = '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"plan","pad":"'
    const suffix = '"}}}'
    const line = `${prefix}${"x".repeat(MAX_MESSAGE_CHARS - prefix.length - suffix.length - 1)}${suffix}\n`
    child.stdout.emit("data", line.slice(0, 100))
    child.stdout.emit("data", line.slice(100))
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0].params.update.sessionUpdate, "plan")
    assert.equal(child.killed, false)
    assert.equal(client.processID, 4242)
  } finally { await client.close() }
})

test("an oversized message still kills the adapter when protocol-error and exit listeners throw", async () => {
  const child = new FakeChild((current, request) => respondToHandshake(current, request))
  const client = new AcpClient({ spawnProcess: () => child })
  client.on("protocol-error", () => { throw new Error("faulty protocol listener") })
  client.on("exit", () => { throw new Error("faulty exit listener") })
  try {
    await client.start()
    const hanging = client.request("session/hang", {})
    const assertion = assert.rejects(hanging, /exceeded the size limit/)
    // Neither listener's fault may escape the stdout handler or spare the runaway process.
    assert.doesNotThrow(() => child.stdout.emit("data", "x".repeat(MAX_MESSAGE_CHARS + 1)))
    await assertion
    assert.equal(child.killed, true)
    assert.equal(client.processID, undefined)
  } finally { await client.close() }
})

test("a partial line from a closed adapter does not prefix the next process's first message", async () => {
  const children = []
  const client = new AcpClient({
    spawnProcess: () => {
      const child = new FakeChild((current, request) => respondToHandshake(current, request))
      children.push(child)
      return child
    }
  })
  try {
    await client.start()
    children[0].stdout.emit("data", '{"jsonrpc":"2.0","id":99,"result":{"unterminated')
    await client.close()
    // The restart's handshake only completes if the leftover partial line was dropped.
    await client.start()
    assert.equal(children.length, 2)
    assert.equal(client.processID, 4242)
  } finally { await client.close() }
})

test("a timed-out request still reports when the agent answers it late", async () => {
  let prompt
  let child
  const client = new AcpClient({
    spawnProcess: fakeSpawn((fake, request) => {
      child = fake
      respondToHandshake(fake, request)
      if (request.method === "session/prompt") prompt = request
    })
  })
  try {
    await client.start()
    const error = await client.request("session/prompt", { sessionId: "s1", prompt: [] }, 10).then(
      () => assert.fail("the request should time out"),
      (rejection) => rejection
    )
    assert.match(error.message, /timed out: session\/prompt/)
    let answered = false
    void error.lateResponse.then(() => { answered = true })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(answered, false, "the agent has not answered yet")
    child.respond({ jsonrpc: "2.0", id: prompt.id, result: { stopReason: "cancelled" } })
    await error.lateResponse
    assert.equal(answered, true)
  } finally {
    await client.close()
  }
})

test("a timed-out request's late answer resolves when the adapter goes away", async () => {
  const client = new AcpClient({ spawnProcess: fakeSpawn((fake, request) => respondToHandshake(fake, request)) })
  await client.start()
  const error = await client.request("session/prompt", { sessionId: "s1", prompt: [] }, 10).catch((rejection) => rejection)
  await client.close()
  await error.lateResponse
})

test("a missing credential pauses automatic relaunches until an explicit start or the backoff expires", async () => {
  let signedIn = false
  const calls = []
  const client = new AcpClient({
    spawnProcess: fakeSpawn((child, request) => {
      if (request.method === "initialize") respondToHandshake(child, request)
      else if (request.method === "authenticate") {
        if (signedIn) respondToHandshake(child, request)
        else child.respond({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message: "Authentication required: no credential found for this provider" } })
      } else if (request.method === "session/list") {
        child.respond({ jsonrpc: "2.0", id: request.id, result: { sessions: [{ sessionId: "session-1" }] } })
      }
    }, calls)
  })
  const realNow = Date.now
  let now = realNow()
  Date.now = () => now
  try {
    await assert.rejects(client.listSessions(), /Authentication required/)
    assert.equal(calls.length, 1)
    for (let poll = 0; poll < 3; poll += 1) {
      await assert.rejects(client.listSessions(), (error) => error.authenticationRequired === true
        && /Authentication required: no credential found/.test(error.message) && /retries in 15s/.test(error.message))
    }
    assert.equal(calls.length, 1, "failed polls must not relaunch the adapter")
    assert.equal(client.diagnostics().authenticationRequired.retryAfterMs, 15_000)

    // Once the window passes, one automatic attempt runs; failing again doubles the wait.
    now += 15_001
    await assert.rejects(client.listSessions(), /Authentication required/)
    assert.equal(calls.length, 2)
    assert.equal(client.diagnostics().authenticationRequired.retryAfterMs, 30_000)
    await assert.rejects(client.listSessions(), (error) => error.retryAfterMs === 30_000)
    assert.equal(calls.length, 2)

    // An explicit start ignores the backoff, and success clears it for later polls.
    signedIn = true
    await client.start()
    assert.equal(calls.length, 3)
    assert.equal(client.diagnostics().authenticationRequired, undefined)
    assert.deepEqual(await client.listSessions(), [{ sessionId: "session-1" }])
  } finally {
    Date.now = realNow
    await client.close()
  }
})

test("transient start failures keep retrying on every poll", async () => {
  const calls = []
  const client = new AcpClient({
    spawnProcess: fakeSpawn((child, request) => {
      if (request.method === "initialize") child.respond({ jsonrpc: "2.0", id: request.id, error: { code: -32603, message: "Internal error" } })
    }, calls)
  })
  try {
    await assert.rejects(client.listSessions(), /Internal error/)
    await assert.rejects(client.listSessions(), /Internal error/)
    assert.equal(calls.length, 2)
    assert.equal(client.diagnostics().authenticationRequired, undefined)
  } finally { await client.close() }
})
