import assert from "node:assert/strict"
import http from "node:http"
import { spawn } from "node:child_process"
import { chromium } from "playwright"

const origin = "http://127.0.0.1:4198"
const daemons = []
const requests = []
let failuresA2 = 2
let preview
let browser
const sessions = (machine, older = false) => Array.from({ length: older ? 1 : 36 }, (_, index) => ({
  id: `${machine}-${older ? "older" : index}`, title: `${machine} ${older ? "older" : `Session ${index}`}`,
  directory: `/work/project-${Math.floor(index / 3)}`, status: { type: "idle" }, time: { created: 1000 + index, updated: 1000 + index }
}))
async function startDaemon(machine) {
  const server = http.createServer((request, response) => {
    const headers = { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Harness-Backend", "Access-Control-Expose-Headers": "x-next-cursor" }
    function json(status, value, cursor) {
      response.writeHead(status, { ...headers, "Content-Type": "application/json", ...(cursor ? { "x-next-cursor": cursor } : {}) })
      response.end(JSON.stringify(value))
    }
    if (request.method === "OPTIONS") { response.writeHead(204, headers); response.end(); return }
    const url = new URL(request.url, "http://localhost")
    if (url.pathname === "/v1/machine") return json(200, {
      machine: { id: machine, name: `Machine ${machine}` },
      agents: [{ id: "codex", label: "Codex", backend: "codex", transport: "acp", state: "available", capabilities: { sessions: true, prompt: true } }]
    })
    if (url.pathname === "/v1/projects") return json(200, { projects: Array.from({ length: 12 }, (_, index) => ({ id: `project-${index}`, name: `Project ${index}`, path: `/work/project-${index}`, configured: true })) })
    if (url.pathname.endsWith("/experimental/session")) {
      const cursor = url.searchParams.get("cursor")
      if (!cursor) return json(200, sessions(machine), machine === "C" ? undefined : `${machine}1`)
      requests.push({ machine, cursor })
      if (cursor === "A1") return json(200, [], "A2") // Empty page with a valid continuation.
      if (cursor === "A2" && failuresA2 > 0) {
        failuresA2 -= 1
        return json(500, { error: "Temporary listing failure" })
      }
      return json(200, sessions(machine, true))
    }
    if (url.pathname.endsWith("/session/status")) return json(200, {})
    if (url.pathname.endsWith("/permission") || url.pathname.endsWith("/question")) return json(200, [])
    return json(404, { error: "Fixture route unavailable" })
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  daemons.push(server)
  return { id: machine, name: `Machine ${machine}`, config: { backend: "codex", host: "127.0.0.1", port: server.address().port, username: "test", password: "test" } }
}
async function waitFor(check) {
  const deadline = Date.now() + 10000
  while (Date.now() < deadline) { if (await check()) return; await new Promise((resolve) => setTimeout(resolve, 40)) }
  throw Error("UI condition timed out")
}
async function assertScroll(page) {
  const filters = page.locator(".hr-native-home-tools")
  const before = await filters.boundingBox()
  const scroll = page.locator(".hr-native-home-scroll")
  await scroll.evaluate((element) => { element.scrollTop = element.scrollHeight })
  assert.ok(await scroll.evaluate((element) => element.scrollTop > 100), "list must scroll independently")
  assert.deepEqual(await filters.boundingBox(), before, "the toolbar must remain fixed")
  assert.equal(await page.locator(".hr-native-workspace-list").evaluate((element) => element.scrollTop), 0)
  const listTop = await scroll.evaluate((element) => element.scrollTop)
  await page.getByRole("button", { name: "New Session", exact: true }).click()
  await page.locator(".hr-native-create-panel").waitFor({ state: "visible" })
  assert.equal(await scroll.evaluate((element) => element.scrollTop), listTop, "New Session opens over the list without moving it")
  await page.getByRole("button", { name: "Close new Session" }).click()
}
try {
  const machines = await Promise.all(["A", "B", "C"].map(startDaemon))
  preview = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "preview", "--host", "127.0.0.1", "--port", "4198", "--strictPort"], { stdio: "ignore", detached: process.platform !== "win32" })
  await waitFor(async () => { try { return (await fetch(origin)).ok } catch { return false } })
  browser = await chromium.launch({ headless: true })
  for (const viewport of [{ width: 1366, height: 768 }, { width: 375, height: 812 }, { width: 812, height: 375 }]) {
    const context = await browser.newContext({ locale: "en-US", viewport }), page = await context.newPage()
    await page.addInitScript((machines) => {
      localStorage.setItem("harness-remote.workspace.machines.v1", JSON.stringify(machines))
      // This test exercises rail pagination with every Project initially expanded.
      localStorage.setItem("harness-remote.skin", "classic")
    }, machines)
    await page.goto(origin, { waitUntil: "domcontentloaded" })
    const groups = page.locator(".hr-native-machine-group")
    await waitFor(async () => await groups.count() === 3 && await page.locator(".hr-native-project-group").count() >= 3)
    const group = (name) => groups.filter({ has: page.locator(".hr-native-machine-heading strong", { hasText: `Machine ${name}` }) })
    const a = group("A"), b = group("B"), c = group("C")
    // Older listing pages arrive on their own: the library is the whole history, and no "Load older
    // Sessions" button sits below the Projects belonging to none of them.
    const older = (group) => group.getByRole("button", { name: "Load older Sessions", exact: true })
    if (viewport.width === 1366) {
      // A skips its empty page and then fails on the next one; B pages once; C has nothing more.
      await waitFor(async () => requests.some(({ machine }) => machine === "B") && await a.getByRole("alert").count() === 1)
      const cursorsA = () => requests.filter(({ machine }) => machine === "A").map(({ cursor }) => cursor)
      assert.equal(cursorsA()[0], "A1")
      assert.ok(cursorsA().slice(1).every((cursor) => cursor === "A2"), "A must skip its empty page and keep the failing cursor")
      assert.equal(requests.some(({ machine }) => machine === "C"), false, "no cursor means no hidden page")
      assert.equal(await older(a).count(), 0, "a failed page offers Retry, not a second button")
      for (let attempt = 0; attempt < 3 && await a.getByRole("alert").count() > 0; attempt++) {
        const before = cursorsA().length
        await a.getByRole("button", { name: "Retry", exact: true }).click()
        await waitFor(async () => cursorsA().length > before && await a.getByRole("button", { name: "Retry", exact: true }).isEnabled({ timeout: 500 }).catch(() => true))
        await waitFor(async () => !(await a.locator("[aria-busy=true]").count()))
      }
      await waitFor(async () => await a.getByRole("alert").count() === 0)
      assert.ok(cursorsA().slice(1).every((cursor) => cursor === "A2"), "retries must keep the failing cursor")
    } else {
      await waitFor(async () => requests.length > 0 && await page.locator(".hr-native-home-pagination").count() === 0)
    }
    for (const machine of [a, b, c]) assert.equal(await older(machine).count(), 0, "older pages load without a button")
    // The machine scope moved from a select into the floating filter panel.
    await page.getByRole("button", { name: "Filters", exact: true }).click()
    const filterPanel = page.getByRole("dialog", { name: "Filters", exact: true })
    const machineC = filterPanel.getByRole("button", { name: /Machine C/ })
    await machineC.click()
    assert.equal(await page.locator(".hr-native-home-pagination").count(), 0, "a filtered-out machine must not leave its button behind")
    await machineC.click()
    await page.keyboard.press("Escape")
    for (const machine of [a, b, c]) await machine.locator(".hr-native-machine-heading").click()
    assert.equal(await page.locator(".hr-native-session-row").count(), 0)
    assert.equal(await page.locator(".hr-native-home-pagination").count(), 0, "all collapsed means no dangling pagination")
    for (const machine of [a, b, c]) await machine.locator(".hr-native-machine-heading").click()
    await assertScroll(page)
    console.log(`Session rail pagination and fixed controls passed at ${viewport.width}x${viewport.height}`)
    await context.close()
  }
} finally {
  await browser?.close()
  if (preview?.pid) { try { process.platform === "win32" ? preview.kill() : process.kill(-preview.pid, "SIGTERM") } catch {} }
  for (const server of daemons) { server.closeAllConnections(); server.close() }
}
