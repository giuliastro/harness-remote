import assert from "node:assert/strict"
import test from "node:test"
import { parseConfig } from "../src/config.js"
import { allowedOrigin, applyCorsHeaders, matchesCredentials, normalizeCorsOrigin } from "../src/http-policy.js"

function request(origin, extraHeaders = {}) {
  return { headers: { origin, ...extraHeaders } }
}

function response() {
  const headers = new Map()
  return {
    headers,
    setHeader(name, value) { headers.set(name, value) }
  }
}

test("normalizes a browser-copied trailing slash in a CORS origin", () => {
  assert.equal(normalizeCorsOrigin(" http://localhost:5173/ "), "http://localhost:5173")
  assert.equal(
    allowedOrigin(request("http://localhost:5173"), parseConfig(["--cors", "http://localhost:5173/"], {})),
    "http://localhost:5173"
  )
})

test("emits credentialed CORS headers for a normalized origin", () => {
  const result = response()
  applyCorsHeaders(request("http://localhost:5173"), result, { corsOrigins: ["http://localhost:5173/"] })
  assert.equal(result.headers.get("Access-Control-Allow-Origin"), "http://localhost:5173")
  assert.equal(result.headers.get("Access-Control-Allow-Credentials"), "true")
})

const noAuth = { username: "", password: "", corsOrigins: [] }
const basicAuth = { username: "omp", password: "secret", corsOrigins: [] }
const basic = (value) => `Basic ${Buffer.from(value).toString("base64")}`

test("unauthenticated loopback mode accepts local callers", () => {
  for (const host of ["127.0.0.1:4097", "localhost:4097", "LOCALHOST:4097", "[::1]:4097", "127.0.0.1"]) {
    assert.equal(matchesCredentials({ headers: { host } }, noAuth), true, host)
  }
  // No Origin from native/non-browser clients, loopback Origin from a local dev page.
  assert.equal(matchesCredentials({ headers: { host: "127.0.0.1:4097", origin: "http://localhost:5173" } }, noAuth), true)
  assert.equal(matchesCredentials({ headers: { host: "127.0.0.1:4097", origin: "http://127.0.0.1:5173" } }, noAuth), true)
})

test("unauthenticated loopback mode rejects DNS-rebinding and cross-origin pages", () => {
  for (const host of ["evil.example:4097", "localhost.evil.example:4097", "127.0.0.1.evil.example:4097", "127.0.0.1@evil.example:4097", ""]) {
    assert.equal(matchesCredentials({ headers: { host } }, noAuth), false, host)
  }
  assert.equal(matchesCredentials({ headers: {} }, noAuth), false, "a missing Host is not a loopback caller")
  // Same-origin after a rebind: the Origin matches the rebound name, the Host gives it away.
  assert.equal(matchesCredentials({ headers: { host: "evil.example:4097", origin: "http://evil.example:4097" } }, noAuth), false)
  // Direct cross-origin call to the loopback address: Host looks local, Origin does not.
  assert.equal(matchesCredentials({ headers: { host: "127.0.0.1:4097", origin: "https://evil.example" } }, noAuth), false)
  assert.equal(matchesCredentials({ headers: { host: "127.0.0.1:4097", origin: "null" } }, noAuth), false)
})

test("unauthenticated loopback mode keeps an explicitly trusted --cors origin working", () => {
  const config = { ...noAuth, corsOrigins: ["https://app.example"] }
  assert.equal(matchesCredentials({ headers: { host: "127.0.0.1:4097", origin: "https://app.example" } }, config), true)
  assert.equal(matchesCredentials({ headers: { host: "127.0.0.1:4097", origin: "https://evil.example" } }, config), false)
})

test("authenticated mode is unaffected by Host or Origin", () => {
  const headers = { host: "192.168.1.64:4097", origin: "https://evil.example", authorization: basic("omp:secret") }
  assert.equal(matchesCredentials({ headers }, basicAuth), true)
  assert.equal(matchesCredentials({ headers: { authorization: basic("omp:secret") } }, basicAuth), true)
  assert.equal(matchesCredentials({ headers: { host: "127.0.0.1:4097", authorization: basic("omp:wrong") } }, basicAuth), false)
})

test("does not turn a path into an allowed origin", () => {
  assert.equal(
    allowedOrigin(request("http://localhost:5173"), { corsOrigins: ["http://localhost:5173/app/"] }),
    undefined
  )
})
