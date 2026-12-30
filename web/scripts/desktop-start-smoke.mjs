/**
 * Starts the real desktop app and checks that it comes up.
 *
 * The desktop unit tests import compiled modules one by one, and the packaged daemon checks run
 * Electron as plain Node. Neither notices an app that dies on launch, opens a blank window or loses
 * its preload bridge, so this drives the same entry point a user does.
 *
 * Usage: node scripts/desktop-start-smoke.mjs [packaged executable]
 * Without an argument it starts this checkout, which needs `npm run build:desktop` first.
 *
 * Pass: the renderer mounted something other than the crash screen, and the main process answered it
 * over the preload bridge. Electron's exit code is not judged: on the Windows runners it is sometimes
 * 1 after a clean run.
 */
import { spawn, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const START_TIMEOUT_MS = 90_000
const QUIT_TIMEOUT_MS = 20_000
const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const packaged = process.argv[2] ? resolve(process.argv[2]) : undefined
const command = packaged ?? createRequire(import.meta.url)("electron")

// A disposable profile and project root: the smoke must not read or change a developer's own
// machines, and a copy of the app that is already running must not swallow this launch.
const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "harness-remote-start-")))
const projectRoot = join(sandbox, "projects")
mkdirSync(projectRoot)

const env = { ...process.env, HARNESS_REMOTE_ROOT: projectRoot, HARNESS_REMOTE_TEST_QUIT_ON_CLOSE: "1" }
// Inherited from an Electron-based shell, this would run the app as plain Node.
delete env.ELECTRON_RUN_AS_NODE

const child = spawn(command, [
  ...(packaged ? [] : [webRoot]),
  `--user-data-dir=${join(sandbox, "profile")}`,
  "--remote-debugging-port=0"
], { env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" })

let output = ""
let startError
let exited = false
child.stdout.on("data", (chunk) => { output += chunk })
child.stderr.on("data", (chunk) => { output += chunk })
child.on("error", (error) => { startError = error })
const exit = new Promise((done) => child.on("exit", (code, signal) => { exited = true; done(signal ?? code) }))

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

async function pageSocketURL() {
  const port = output.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//)?.[1]
  if (!port) return undefined
  const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((response) => response.json())
  return targets.find((target) => target.type === "page" && target.url.startsWith("file:"))?.webSocketDebuggerUrl
}

async function connect(url) {
  const socket = new WebSocket(url)
  await new Promise((done, fail) => {
    socket.addEventListener("open", done, { once: true })
    socket.addEventListener("error", () => fail(new Error("could not attach to the app window")), { once: true })
  })
  const pending = new Map()
  let lastID = 0
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data)
    pending.get(message.id)?.(message)
    pending.delete(message.id)
  })
  return (method, params = {}) => new Promise((done) => {
    pending.set(++lastID, done)
    socket.send(JSON.stringify({ id: lastID, method, params }))
  })
}

const PROBE = `(async () => ({
  mounted: (document.getElementById("root")?.childElementCount ?? 0) > 0,
  crash: document.querySelector(".crash-screen pre")?.textContent ?? null,
  desktop: window.harnessDesktop?.platform.isDesktop === true,
  root: (await window.harnessDesktop?.getProjectRoots())?.environmentOverride ?? null
}))()`

function problemWith(state) {
  if (!state) return "the app window never answered"
  if (state.crash !== null) return `the app opened on its crash screen: ${state.crash}`
  if (!state.desktop) return "the preload bridge is missing"
  if (state.root !== projectRoot) return `the main process answered with an unexpected project root: ${state.root}`
  if (!state.mounted) return "the window stayed blank"
  return undefined
}

async function waitForApp() {
  const deadline = Date.now() + START_TIMEOUT_MS
  let send
  let problem = "the app window never opened"
  while (Date.now() < deadline) {
    if (startError) throw new Error(`could not start ${command}: ${startError.message}`)
    if (exited) throw new Error(`the app exited during startup (${await exit})`)
    if (!send) {
      const url = await pageSocketURL().catch(() => undefined)
      if (url) send = await connect(url)
    }
    if (send) {
      const reply = await Promise.race([
        send("Runtime.evaluate", { expression: PROBE, awaitPromise: true, returnByValue: true }),
        sleep(5_000)
      ])
      const thrown = reply?.result?.exceptionDetails
      problem = thrown
        ? `the app window reported ${thrown.exception?.description ?? thrown.text}`
        : problemWith(reply?.result?.result?.value)
      if (!problem) return send
    }
    await sleep(250)
  }
  throw new Error(`${problem} (gave up after ${START_TIMEOUT_MS / 1000} s)`)
}

function killTree() {
  if (exited || !child.pid) return
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" })
  else try { process.kill(-child.pid, "SIGKILL") } catch { /* already gone */ }
}

let failure
try {
  const send = await waitForApp()
  // Closing the window is how the app stops its embedded daemon, so prefer it to a kill.
  void send("Page.close")
  await Promise.race([exit, sleep(QUIT_TIMEOUT_MS)])
  if (!exited) console.warn(`the app was still running ${QUIT_TIMEOUT_MS / 1000} s after its window closed; stopping it`)
} catch (error) {
  failure = error
} finally {
  killTree()
  // Windows keeps the profile's files locked until the killed processes are really gone.
  await Promise.race([exit, sleep(5_000)])
  try {
    rmSync(sandbox, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 })
  } catch (error) {
    console.warn(`could not remove ${sandbox}: ${error.message}`)
  }
}

if (failure) {
  console.error(`desktop start smoke failed: ${failure.message}\n--- app output ---\n${output.trim() || "(none)"}`)
  process.exit(1)
}
console.log(`desktop start smoke passed on ${process.platform}${packaged ? " (packaged app)" : ""}`)
process.exit(0)
