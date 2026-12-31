import assert from "node:assert/strict"
import http from "node:http"
import { mkdirSync } from "node:fs"
import { spawn } from "node:child_process"
import { chromium } from "playwright"
import { advanceClock } from "./advance-clock.mjs"

/*
 * Production-browser check for the per-harness loading indicator in the Session list.
 *
 * One harness answers at once; the other does not answer within the discovery budget and only
 * succeeds on a later attempt. Before this indicator, the machine showed its green dot and an empty
 * list for as long as the slow harness took, with nothing saying that Sessions were still coming.
 * Run with SCREENSHOTS=<dir> to capture each stage at phone and desktop width.
 */

// Not shared with any other smoke: the outcome smoke used 4187 earlier in the same CI job.
const PREVIEW_PORT = 4188
const DAEMON_PORT = 4433
const APP_ORIGIN = `http://127.0.0.1:${PREVIEW_PORT}`
const STORAGE_KEY = "harness-remote.workspace.machines.v1"
const SCREENSHOTS = process.env.SCREENSHOTS || ""

let slowRequests = 0
let answerFirstRead = null

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": APP_ORIGIN,
    "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Harness-Backend",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Max-Age": "600"
  }
}

function json(response, statusCode, value, extraHeaders = {}) {
  response.writeHead(statusCode, { "Content-Type": "application/json", ...corsHeaders(), ...extraHeaders })
  response.end(JSON.stringify(value))
}

function agent(id, label) {
  return {
    id,
    label,
    backend: id,
    transport: "acp",
    managed: true,
    state: "available",
    capabilities: { sessions: true, prompt: true, abort: true, streaming: true, models: true }
  }
}

function session(id, title) {
  return { id, title, directory: "/work/loading-indicator", time: { created: 1_000, updated: 2_000 } }
}

function startFakeDaemon() {
  const server = http.createServer((request, response) => {
    if (request.method === "OPTIONS") {
      response.writeHead(204, corsHeaders())
      response.end()
      return
    }
    const url = new URL(request.url || "/", `http://127.0.0.1:${DAEMON_PORT}`)
    if (request.method === "GET" && url.pathname === "/v1/machine") {
      json(response, 200, {
        machine: { id: "machine-loading", name: "Loading Test", createdAt: new Date().toISOString() },
        agents: [agent("claude", "Claude Code"), agent("deepseek", "DeepSeek Harness")]
      })
      return
    }
    if (request.method === "GET" && url.pathname === "/v1/projects") {
      json(response, 200, { projects: [] })
      return
    }
    const list = /^\/v1\/agents\/([^/]+)\/experimental\/session$/.exec(url.pathname)
    if (request.method === "GET" && list) {
      if (list[1] === "claude") {
        json(response, 200, [session("claude-1", "Fast harness Session")])
        return
      }
      // A cold adapter: the first read outlives the 8 s discovery budget, later reads answer.
      slowRequests += 1
      if (slowRequests === 1) {
        answerFirstRead = () => json(response, 200, [])
        return
      }
      json(response, 200, [session("deepseek-1", "Slow harness Session")])
      return
    }
    if (request.method === "GET" && /\/session\/status$/.test(url.pathname)) {
      json(response, 200, {})
      return
    }
    if (request.method === "GET" && url.pathname.includes("/global/event")) {
      response.writeHead(200, { ...corsHeaders(), "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" })
      response.write(": connected\n\n")
      return
    }
    if (request.method === "GET" && (url.pathname.includes("/question") || url.pathname.includes("/permission"))) {
      json(response, 200, [])
      return
    }
    json(response, 404, { error: `No fake route for ${request.method} ${url.pathname}` })
  })
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(DAEMON_PORT, "127.0.0.1", () => resolve(server))
  })
}

let previewOutput = ""

function startPreview() {
  const child = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "preview", "--host", "127.0.0.1", "--port", String(PREVIEW_PORT), "--strictPort"], {
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32"
  })
  // Keep what the preview printed, so a start failure (a taken port, a build error) is visible.
  const keep = (chunk) => { previewOutput = `${previewOutput}${chunk}`.slice(-4000) }
  child.stdout.on("data", keep)
  child.stderr.on("data", keep)
  return child
}

async function ready(url) {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    try { if ((await fetch(url)).ok) return } catch {}
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  throw new Error(`Preview did not become ready: ${url}
${previewOutput.trim() || "(the preview printed nothing)"}`)
}

function stopPreview(child) {
  if (!child || !child.pid) return
  try {
    if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"])
    else process.kill(-child.pid, "SIGTERM")
  } catch {}
}

// `timeout` is time on the page's clock.
async function waitFor(page, check, description, timeout = 15_000) {
  for (let waited = 0; waited < timeout; waited += 1_000) {
    try { if (await check()) return } catch {}
    await advanceClock(page, 1_000)
  }
  throw new Error(`Timed out waiting for ${description}`)
}

async function shoot(page, name) {
  if (!SCREENSHOTS) return
  mkdirSync(SCREENSHOTS, { recursive: true })
  await page.screenshot({ path: `${SCREENSHOTS}/${name}.png` })
}

// The card lists every waiting harness in full. No part of it may become a scroll box, which drew
// small scrollbars around the harness rows on phone and desktop.
async function assertNoScrollbars(card, label) {
  const scrollable = await card.evaluate((root) => [root, ...root.querySelectorAll("*")]
    .filter((element) => {
      const style = getComputedStyle(element)
      const scrollsY = /auto|scroll/.test(style.overflowY) && element.scrollHeight > element.clientHeight
      const scrollsX = /auto|scroll/.test(style.overflowX) && element.scrollWidth > element.clientWidth
      const alwaysBars = style.overflowY === "scroll" || style.overflowX === "scroll"
      return scrollsY || scrollsX || alwaysBars || /auto/.test(style.overflowY + style.overflowX)
    })
    .map((element) => `${element.tagName.toLowerCase()}.${element.className}`))
  assert.deepEqual(scrollable, [], `${label}: the harness loading card must not contain scroll boxes`)
}

async function run(browser, viewport, tag) {
  slowRequests = 0
  answerFirstRead = null
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1, locale: "en-US" })
  const page = await context.newPage()
  await page.addInitScript(({ key, port }) => {
    localStorage.setItem(key, JSON.stringify([{
      id: "machine-loading",
      name: "Loading Test",
      config: { backend: "claude", host: "127.0.0.1", port, username: "harness", password: "testpw" }
    }]))
  }, { key: STORAGE_KEY, port: DAEMON_PORT })
  await page.clock.install()
  const fastRead = page.waitForResponse((response) => response.request().method() === "GET" && response.url().includes("/v1/agents/claude/experimental/session"))
  await page.goto(APP_ORIGIN, { waitUntil: "domcontentloaded" })
  const now = () => page.evaluate(() => Date.now())
  const opened = await now()

  const loadingRow = page.locator(".hr-native-machine-loading", { hasText: "DeepSeek Harness" }).first()
  await loadingRow.waitFor({ state: "visible", timeout: 15_000 })
  assert.match(await loadingRow.innerText(), /Harness connection/)
  assert.match(await loadingRow.innerText(), /DeepSeek Harness/)
  assert.match(await loadingRow.innerText(), /Starting…/)
  await assertNoScrollbars(loadingRow, `${tag} loading`)
  await shoot(page, `${tag}-1-loading`)

  const retryRow = page.locator(".hr-native-machine-loading", { hasText: "DeepSeek Harness" }).first()
  // The fast harness is on screen while the slow one is still being retried. The same card stays
  // in place; its harness rows update instead of a second coloured panel replacing it. A harness that
  // is still being started - first read or quick retries - keeps reading "Starting…", never "Retrying…".
  // A lone machine has no heading in the rail, so the Session count is read from the "All" tab.
  const allCount = page.locator('.hr-native-session-filters button[aria-keyshortcuts="1"] b')
  const sessionCount = async () => (await allCount.count()) ? (await allCount.first().innerText({ timeout: 1_000 })).trim() : ""
  // Moving the clock before the fast harness has answered would run out its 8 s budget too.
  await (await fastRead).finished()
  await waitFor(page, async () => (await sessionCount()) === "1", "the fast harness Session counted")
  assert.match(await retryRow.innerText(), /Starting…/)
  assert.equal(/Retrying…/.test(await retryRow.innerText()), false)
  await assertNoScrollbars(retryRow, `${tag} retrying`)
  await shoot(page, `${tag}-2-retrying`)

  // The cold adapter answers its first read 12 s in, after the 8 s budget gave up on it.
  await advanceClock(page, opened + 12_000 - await now())
  assert.equal(typeof answerFirstRead, "function", "the slow harness must have been read")
  answerFirstRead()
  await waitFor(page, async () => (await sessionCount()) === "2", "the slow harness Session counted", 40_000)
  await page.locator(".hr-native-machine-loading").first().waitFor({ state: "detached", timeout: 5_000 })
  await shoot(page, `${tag}-3-loaded`)
  await context.close()
}

const daemon = await startFakeDaemon()
const preview = startPreview()
let browser
try {
  await ready(APP_ORIGIN)
  browser = await chromium.launch()
  await run(browser, { width: 390, height: 820 }, "phone")
  await run(browser, { width: 1366, height: 768 }, "desktop")
  console.log("session loading indicator browser smoke passed")
} finally {
  await browser?.close()
  stopPreview(preview)
  try { daemon.closeAllConnections?.() } catch {}
  daemon.close()
}
