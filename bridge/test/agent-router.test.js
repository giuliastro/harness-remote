import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import http from "node:http"
import test from "node:test"
import { createAgentRoutingServer } from "../src/agent-router.js"

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  return server.address().port
}

async function close(server) {
  await new Promise((resolve) => server.close(resolve))
}

function basic(username, password) {
  return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`
}

class BridgeServer extends EventEmitter {}

function daemonWith(entries, states = {}) {
  return {
    hostEntry(id) { return entries[id] },
    registry: {
      host(id) {
        const value = states[id]
        if (!value) return undefined
        return typeof value === "string" ? { state: value } : value
      }
    },
    snapshot() {
      return {
        agents: Object.entries(states).map(([id, value]) => typeof value === "string"
          ? { id, backend: id, state: value }
          : { id, backend: value.backend ?? id, ...value })
      }
    }
  }
}

function routedServer(managed, options = {}) {
  return createAgentRoutingServer({
    daemon: daemonWith({ opencode: { id: "opencode", kind: "http", host: managed } }, { opencode: "available" }),
    config: { username: "", password: "", corsOrigins: [], ...options.config },
    primaryAgentID: "codex",
    bridgeServer: new BridgeServer(),
    ...options
  })
}

test("machine discovery ignores backend routing hints and never enters a child harness", async () => {
  let bridgeHits = 0
  const bridgeServer = new BridgeServer()
  bridgeServer.on("request", (_request, response) => {
    bridgeHits += 1
    response.writeHead(200, { "Content-Type": "text/html" })
    response.end("<html>child harness</html>")
  })
  const daemon = daemonWith(
    { opencode: { id: "opencode", kind: "http", host: {} } },
    {
      codex: { state: "available", backend: "codex" },
      opencode: { state: "available", backend: "opencode" }
    }
  )
  const server = createAgentRoutingServer({
    daemon,
    config: { username: "", password: "", corsOrigins: [] },
    primaryAgentID: "codex",
    bridgeServer
  })
  const port = await listen(server)
  try {
    for (const path of ["/v1/machine", "/global/machine"]) {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        headers: { "X-Harness-Backend": "opencode" }
      })
      assert.equal(response.status, 200)
      assert.match(response.headers.get("content-type") ?? "", /application\/json/)
      const snapshot = await response.json()
      assert.deepEqual(snapshot.agents.map((agent) => agent.id), ["codex", "opencode"])
    }
    assert.equal(bridgeHits, 0, "machine discovery must not be delegated to primary or requested harness")
  } finally {
    await close(server)
  }
})

test("retired Task routes are answered by the daemon and never reach a harness", async () => {
  const reached = []
  const bridgeServer = new BridgeServer()
  bridgeServer.on("request", (request, response) => { reached.push(`primary ${request.url}`); response.end() })
  const server = routedServer({}, {
    config: { username: "harness", password: "secret" },
    bridgeServer,
    proxyRequest: async ({ route, response }) => { reached.push(`opencode ${route.path}`); response.end() }
  })
  const port = await listen(server)
  const request = (path, headers) => fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers, body: JSON.stringify({ prompt: "private" }) })
  try {
    for (const path of ["/v1/tasks", "/v1/tasks/t1/launch", "/v1/work-threads", "/v1/work-threads/t1/checkpoints/c1/restore"]) {
      for (const routing of [{}, { "X-Harness-Backend": "opencode" }]) {
        const response = await request(path, { Authorization: basic("harness", "secret"), ...routing })
        assert.equal(response.status, 410, path)
        assert.match((await response.json()).error, /Update the app/)
      }
    }
    assert.equal((await request("/v1/tasks", { "X-Harness-Backend": "opencode" })).status, 401)
    assert.deepEqual(reached, [])

    await request("/v1/tasks-other", { Authorization: basic("harness", "secret"), "X-Harness-Backend": "opencode" })
    assert.deepEqual(reached, ["opencode /v1/tasks-other"], "only the retired routes are held back")
  } finally {
    await close(server)
  }
})

test("primary ACP agent prefix reuses the normalized bridge routes", async () => {
  const bridgeServer = new BridgeServer()
  bridgeServer.on("request", (request, response) => {
    response.writeHead(200, { "Content-Type": "application/json" })
    response.end(JSON.stringify({ url: request.url }))
  })
  const server = createAgentRoutingServer({
    daemon: daemonWith({}),
    config: { username: "", password: "", corsOrigins: [] },
    primaryAgentID: "codex",
    bridgeServer
  })
  const port = await listen(server)
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/agents/codex/session?directory=%2Fwork`)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { url: "/session?directory=%2Fwork" })
  } finally {
    await close(server)
  }
})

test("known unsupported ACP detail reads return empty data without hitting the bridge", async () => {
  let bridgeHits = 0
  const bridgeServer = new BridgeServer()
  bridgeServer.on("request", (_request, response) => {
    bridgeHits += 1
    response.writeHead(500)
    response.end()
  })
  const daemon = daemonWith(
    { codex: { id: "codex", kind: "acp" } },
    {
      codex: {
        state: "available",
        backend: "codex",
        capabilities: { questions: false, permissions: false }
      }
    }
  )
  const server = createAgentRoutingServer({
    daemon,
    config: { username: "outer", password: "secret", corsOrigins: [] },
    primaryAgentID: "codex",
    bridgeServer
  })
  const port = await listen(server)
  const headers = { Authorization: basic("outer", "secret") }
  try {
    const unauthorized = await fetch(`http://127.0.0.1:${port}/v1/agents/codex/question`)
    assert.equal(unauthorized.status, 401)

    const question = await fetch(`http://127.0.0.1:${port}/v1/agents/codex/question`, { headers })
    assert.equal(question.status, 200)
    assert.deepEqual(await question.json(), [])

    const permission = await fetch(`http://127.0.0.1:${port}/v1/agents/codex/permission?directory=%2Fwork`, { headers })
    assert.equal(permission.status, 200)
    assert.deepEqual(await permission.json(), [])

    const vcs = await fetch(`http://127.0.0.1:${port}/v1/agents/codex/vcs?directory=%2Fwork`, { headers })
    assert.equal(vcs.status, 200)
    assert.deepEqual(await vcs.json(), {})

    assert.equal(bridgeHits, 0)
  } finally {
    await close(server)
  }
})

test("asking OpenCode for all pending requests is answered by its host, other reads are proxied", async () => {
  const proxied = []
  let statuses = { "session-1": { type: "idle" } }
  const host = {
    pendingRequests: async (kind) => ({ directories: ["/work"], items: [{ id: kind }] }),
    sessionStatuses: () => statuses
  }
  const server = createAgentRoutingServer({
    daemon: daemonWith({ opencode: { id: "opencode", kind: "http", host } }, { opencode: "available" }),
    config: { username: "", password: "", corsOrigins: [] },
    primaryAgentID: "codex",
    bridgeServer: new BridgeServer(),
    proxyRequest: async ({ response, route }) => {
      proxied.push(`${route.path}${route.search}`)
      response.end("[]")
    }
  })
  const port = await listen(server)
  try {
    const all = await fetch(`http://127.0.0.1:${port}/v1/agents/opencode/question?all=1`)
    assert.deepEqual(await all.json(), { directories: ["/work"], items: [{ id: "question" }] })

    await fetch(`http://127.0.0.1:${port}/v1/agents/opencode/permission?directory=%2Fwork`)
    assert.deepEqual(proxied, ["/permission?directory=%2Fwork"])

    const status = await fetch(`http://127.0.0.1:${port}/v1/agents/opencode/session/status?all=1`)
    assert.deepEqual(await status.json(), { "session-1": { type: "idle" } })
    statuses = null
    await fetch(`http://127.0.0.1:${port}/v1/agents/opencode/session/status?all=1`)
    assert.equal(proxied.at(-1), "/session/status?all=1", "without a live event stream OpenCode answers itself")
  } finally {
    await close(server)
  }
})

test("a non-primary ACP agent is dispatched to its own bridge instead of the primary sessions", async () => {
  const primary = new BridgeServer()
  primary.on("request", (_request, response) => response.end("primary"))
  const pi = new BridgeServer()
  pi.on("request", (request, response) => {
    response.writeHead(200, { "Content-Type": "application/json" })
    response.end(JSON.stringify({ agent: "pi", url: request.url }))
  })
  const server = createAgentRoutingServer({
    daemon: daemonWith({ pi: { id: "pi", kind: "acp" } }, { pi: "configured" }),
    config: { username: "", password: "", corsOrigins: [] },
    primaryAgentID: "codex",
    bridgeServer: primary,
    acpBridgeServer: (agentID) => agentID === "pi" ? pi : undefined
  })
  const port = await listen(server)
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/agents/pi/session?directory=%2Fwork`)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { agent: "pi", url: "/session?directory=%2Fwork" })
  } finally {
    await close(server)
  }
})

test("managed HTTP routing replaces client credentials with host credentials", async () => {
  let upstreamRequest
  const upstream = http.createServer((request, response) => {
    upstreamRequest = { url: request.url, authorization: request.headers.authorization }
    response.writeHead(200, { "Content-Type": "application/json" })
    response.end(JSON.stringify({ ok: true }))
  })
  const upstreamPort = await listen(upstream)
  const managed = {
    readinessHost: "127.0.0.1",
    port: upstreamPort,
    username: "internal-user",
    password: "internal-secret"
  }
  const server = routedServer(managed, {
    config: { username: "outer-user", password: "outer-secret" }
  })
  const port = await listen(server)
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/agents/opencode/session?directory=%2Fwork`, {
      headers: { Authorization: basic("outer-user", "outer-secret") }
    })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true })
    assert.equal(upstreamRequest.url, "/session?directory=%2Fwork")
    assert.equal(upstreamRequest.authorization, basic("internal-user", "internal-secret"))
    assert.notEqual(upstreamRequest.authorization, basic("outer-user", "outer-secret"))
  } finally {
    await close(server)
    await close(upstream)
  }
})

test("managed HTTP agent routes keep daemon authentication", async () => {
  let proxied = false
  const managed = { readinessHost: "127.0.0.1", port: 4096, username: "internal", password: "secret" }
  const server = routedServer(managed, {
    config: { username: "outer", password: "secret" },
    proxyRequest: async () => { proxied = true }
  })
  const port = await listen(server)
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/agents/opencode/session`)
    assert.equal(response.status, 401)
    assert.equal(proxied, false)
  } finally {
    await close(server)
  }
})

test("configured managed HTTP agents start on first authenticated request", async () => {
  const state = { value: "configured" }
  let starts = 0
  let proxied = 0
  const managed = {
    async start() {
      starts += 1
      state.value = "available"
    }
  }
  const daemon = {
    hostEntry(id) { return id === "opencode" ? { id, kind: "http", host: managed } : undefined },
    registry: { host(id) { return id === "opencode" ? { state: state.value } : undefined } },
    snapshot() { return { agents: [{ id: "opencode", backend: "opencode", state: state.value }] } }
  }
  const server = createAgentRoutingServer({
    daemon,
    config: { username: "", password: "", corsOrigins: [] },
    primaryAgentID: "codex",
    bridgeServer: new BridgeServer(),
    proxyRequest: async ({ response }) => {
      proxied += 1
      response.writeHead(200, { "Content-Type": "application/json" })
      response.end(JSON.stringify({ ok: true }))
    }
  })
  const port = await listen(server)
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/agents/opencode/session`)
    assert.equal(response.status, 200)
    assert.equal(starts, 1)
    assert.equal(proxied, 1)
    assert.equal(state.value, "available")
  } finally {
    await close(server)
  }
})

test("failed first-use managed HTTP startup returns 503 without proxying", async () => {
  let proxied = 0
  const managed = { async start() { throw new Error("OpenCode boot failed") } }
  const server = createAgentRoutingServer({
    daemon: daemonWith({ opencode: { id: "opencode", kind: "http", host: managed } }, { opencode: "configured" }),
    config: { username: "", password: "", corsOrigins: [] },
    primaryAgentID: "codex",
    bridgeServer: new BridgeServer(),
    proxyRequest: async () => { proxied += 1 }
  })
  const port = await listen(server)
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/agents/opencode/session`)
    assert.equal(response.status, 503)
    assert.match((await response.json()).error, /OpenCode boot failed/)
    assert.equal(proxied, 0)
  } finally {
    await close(server)
  }
})

test("unavailable managed HTTP agents retry their idempotent start path", async () => {
  const state = { value: "unavailable" }
  let starts = 0
  let proxied = 0
  const managed = {
    async start() {
      starts += 1
      state.value = "available"
    }
  }
  const daemon = {
    hostEntry(id) { return id === "opencode" ? { id, kind: "http", host: managed } : undefined },
    registry: { host(id) { return id === "opencode" ? { state: state.value } : undefined } },
    snapshot() { return { agents: [{ id: "opencode", backend: "opencode", state: state.value }] } }
  }
  const server = createAgentRoutingServer({
    daemon,
    config: { username: "", password: "", corsOrigins: [] },
    primaryAgentID: "codex",
    bridgeServer: new BridgeServer(),
    proxyRequest: async ({ response }) => {
      proxied += 1
      response.writeHead(200)
      response.end()
    }
  })
  const port = await listen(server)
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/agents/opencode/session`)
    assert.equal(response.status, 200)
    assert.equal(starts, 1)
    assert.equal(proxied, 1)
  } finally {
    await close(server)
  }
})

test("unavailable and unknown agents fail without contacting a managed host when restart cannot recover", async () => {
  let proxied = 0
  const managed = { readinessHost: "127.0.0.1", port: 4096 }
  const server = createAgentRoutingServer({
    daemon: daemonWith({ opencode: { id: "opencode", kind: "http", host: managed } }, { opencode: "unavailable" }),
    config: { username: "", password: "", corsOrigins: [] },
    primaryAgentID: "codex",
    bridgeServer: new BridgeServer(),
    proxyRequest: async () => { proxied += 1 }
  })
  const port = await listen(server)
  try {
    const unavailable = await fetch(`http://127.0.0.1:${port}/v1/agents/opencode/session`)
    assert.equal(unavailable.status, 503)
    const unknown = await fetch(`http://127.0.0.1:${port}/v1/agents/missing/session`)
    assert.equal(unknown.status, 404)
    assert.equal(proxied, 0)
  } finally {
    await close(server)
  }
})

test("managed SSE reconnect soak keeps one upstream subscription until daemon shutdown", async () => {
  let upstreamConnections = 0
  let activeUpstream = 0
  let maxActiveUpstream = 0
  let upstreamClosed = 0
  const upstream = http.createServer((request, response) => {
    upstreamConnections += 1
    activeUpstream += 1
    maxActiveUpstream = Math.max(maxActiveUpstream, activeUpstream)
    response.writeHead(200, { "Content-Type": "text/event-stream" })
    response.write(": upstream connected\n\n")
    request.once("close", () => {
      activeUpstream -= 1
      upstreamClosed += 1
    })
  })
  const upstreamPort = await listen(upstream)
  const server = routedServer({ readinessHost: "127.0.0.1", port: upstreamPort })
  const port = await listen(server)
  const connectAndDrop = () => new Promise((resolve, reject) => {
    const request = http.get(`http://127.0.0.1:${port}/v1/agents/opencode/global/event`, (response) => {
      response.once("data", () => {
        request.destroy()
        resolve()
      })
    })
    request.once("error", (error) => {
      if (error.code !== "ECONNRESET") reject(error)
    })
  })
  try {
    await connectAndDrop()
    for (let attempt = 0; attempt < 50 && upstreamConnections === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.equal(upstreamConnections, 1)

    for (let index = 0; index < 25; index += 1) await connectAndDrop()
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(upstreamConnections, 1, "downstream reconnects must not multiply OpenCode GlobalBus subscribers")
    assert.equal(maxActiveUpstream, 1)
    assert.equal(upstreamClosed, 0, "the daemon owns the upstream stream across phone reconnects")
  } finally {
    await close(server)
    for (let attempt = 0; attempt < 50 && upstreamClosed === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.equal(upstreamClosed, 1, "daemon shutdown must release the one upstream listener")
    await close(upstream)
  }
})

test("event fanouts close after the last client leaves and are dropped from the router", async () => {
  let upstreamConnections = 0
  let upstreamClosed = 0
  const upstream = http.createServer((request, response) => {
    upstreamConnections += 1
    response.writeHead(200, { "Content-Type": "text/event-stream" })
    response.write(": upstream connected\n\n")
    request.once("close", () => {
      upstreamClosed += 1
    })
  })
  const upstreamPort = await listen(upstream)
  const server = routedServer(
    { readinessHost: "127.0.0.1", port: upstreamPort },
    { eventFanoutIdleCloseMs: 50 }
  )
  const port = await listen(server)
  const connectAndDrop = (suffix) => new Promise((resolve, reject) => {
    const request = http.get(`http://127.0.0.1:${port}/v1/agents/opencode/global/event${suffix}`, (response) => {
      response.once("data", () => {
        request.destroy()
        resolve()
      })
    })
    request.once("error", (error) => {
      if (error.code !== "ECONNRESET") reject(error)
    })
  })
  const waitFor = async (predicate) => {
    for (let attempt = 0; attempt < 200 && !predicate(); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.ok(predicate())
  }
  try {
    await connectAndDrop("?room=a")
    await connectAndDrop("?room=b")
    await waitFor(() => upstreamConnections === 2)
    await waitFor(() => upstreamClosed === 2)
    const diagnostics = await (await fetch(`http://127.0.0.1:${port}/v1/diagnostics`)).json()
    assert.deepEqual(diagnostics.router.eventStreams, {}, "idle fanouts are removed from the router map")
    await connectAndDrop("?room=a")
    await waitFor(() => upstreamConnections === 3)
    assert.equal(upstreamConnections, 3, "a later client gets a fresh fanout instead of a closed one")
  } finally {
    await close(server)
    await close(upstream)
  }
})

test("an upstream reset is isolated to the proxied request", async () => {
  const upstream = http.createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "application/json" })
    response.write("{")
    response.socket.destroy()
  })
  const upstreamPort = await listen(upstream)
  const server = routedServer({ readinessHost: "127.0.0.1", port: upstreamPort })
  const port = await listen(server)
  try {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/v1/agents/opencode/session`)
      await response.text()
    } catch {
      // Either the headers or body can observe the upstream reset; the daemon must survive both shapes.
    }
    const second = await fetch(`http://127.0.0.1:${port}/v1/agents/missing/session`)
    assert.equal(second.status, 404)
  } finally {
    await close(server)
    await close(upstream)
  }
})
test("a malformed percent-escape in the agent path is a 400 for that request, not an unhandled rejection", async () => {
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on("unhandledRejection", onUnhandled)
  const server = routedServer({})
  const port = await listen(server)
  try {
    const status = await new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/v1/agents/%E0%A4%A/x" }, (response) => {
        response.resume()
        response.on("end", () => resolve(response.statusCode))
      }).on("error", reject)
    })
    assert.equal(status, 400)
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(unhandled, [])
    assert.equal((await fetch(`http://127.0.0.1:${port}/v1/agents/missing/session`)).status, 404)
  } finally {
    process.off("unhandledRejection", onUnhandled)
    await close(server)
  }
})

test("one multiplexed stream carries every requested harness's events, tagged by harness", async () => {
  // A browser has six connections per origin. One stream per harness filled them on a machine with
  // six harnesses and queued every other request; the multiplex keeps one connection per machine.
  const streams = new Map()
  const acpServer = (agentID) => {
    const server = new BridgeServer()
    server.on("request", (request, response) => {
      assert.equal(request.url, "/global/event")
      response.writeHead(200, { "Content-Type": "text/event-stream" })
      response.write(": connected\n\n")
      streams.set(agentID, response)
    })
    return server
  }
  const bridges = { claude: acpServer("claude"), deepseek: acpServer("deepseek") }
  const server = createAgentRoutingServer({
    daemon: daemonWith(
      { claude: { id: "claude", kind: "acp" }, deepseek: { id: "deepseek", kind: "acp" } },
      { claude: "available", deepseek: "available" }
    ),
    config: { username: "user", password: "secret", corsOrigins: [] },
    primaryAgentID: "codex",
    bridgeServer: new BridgeServer(),
    acpBridgeServer: (agentID) => bridges[agentID]
  })
  // daemon-cli wraps the router and only the outermost server listens; test through that seam.
  const outer = http.createServer((request, response) => server.emit("request", request, response))
  const port = await listen(outer)
  const received = []
  let request
  try {
    const unauthorized = await fetch(`http://127.0.0.1:${port}/v1/events/agents?agents=claude`)
    assert.equal(unauthorized.status, 401, "the multiplex keeps daemon authentication")
    const unknownOnly = await fetch(`http://127.0.0.1:${port}/v1/events/agents?agents=ghost`, { headers: { Authorization: basic("user", "secret") } })
    assert.equal(unknownOnly.status, 400)

    await new Promise((resolve, reject) => {
      request = http.get({
        host: "127.0.0.1",
        port,
        path: "/v1/events/agents?agents=claude,deepseek,ghost",
        headers: { Authorization: basic("user", "secret") }
      }, (response) => {
        assert.equal(response.statusCode, 200)
        response.setEncoding("utf8")
        let buffer = ""
        response.on("data", (chunk) => {
          buffer += chunk
          let boundary = buffer.indexOf("\n\n")
          while (boundary !== -1) {
            const frame = buffer.slice(0, boundary)
            buffer = buffer.slice(boundary + 2)
            const name = /^event: (.*)$/m.exec(frame)?.[1]
            const data = /^data: (.*)$/m.exec(frame)?.[1]
            if (name && data) received.push({ name, data: JSON.parse(data) })
            boundary = buffer.indexOf("\n\n")
          }
        })
        resolve()
      })
      request.once("error", reject)
    })
    const deadline = Date.now() + 5_000
    while (streams.size < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(streams.size, 2, "one internal stream per requested known harness")
    streams.get("claude").write("event: message.updated\ndata: {\"sessionID\":\"c1\"}\n\n")
    streams.get("deepseek").write("data: {\"type\":\"session.updated\",\"sessionID\":\"d1\"}\n\n")
    while (received.filter((entry) => entry.name === "hr.agent-event").length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.deepEqual(received.filter((entry) => entry.name === "hr.agent-event").map((entry) => entry.data), [
      { agentID: "claude", frame: "event: message.updated\ndata: {\"sessionID\":\"c1\"}" },
      { agentID: "deepseek", frame: "data: {\"type\":\"session.updated\",\"sessionID\":\"d1\"}" }
    ])
    assert.deepEqual(
      received.filter((entry) => entry.name === "hr.agent-status").map((entry) => entry.data.agentID).sort(),
      ["claude", "deepseek"],
      "each harness reports its own connection"
    )
  } finally {
    request?.destroy()
    for (const response of streams.values()) response.destroy()
    outer.closeAllConnections?.()
    await close(outer)
  }
})
