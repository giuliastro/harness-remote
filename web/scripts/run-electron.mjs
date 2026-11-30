// Launch Electron from a terminal that may itself be an Electron child.
//
// OpenCode and VS Code export ELECTRON_RUN_AS_NODE=1 to their children. If it survives into
// `electron .`, Electron runs the main process as plain Node and the first `import { app } from
// "electron"` fails with "does not provide an export named 'BrowserWindow'". Drop it for the
// child only, so the terminal it was started from is untouched.
//
// Some Windows security setups refuse a freshly extracted Electron binary even when it is
// byte-identical to a copy that already runs (the path has no reputation yet). Setting
// HARNESS_REMOTE_ELECTRON, or writing the path into web/.electron-path.local, points the launcher
// at a known-good binary while the app still runs from this checkout. The local file is ignored by
// git so a machine-specific workaround never reaches the repository.
import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
delete process.env.ELECTRON_RUN_AS_NODE

const require = createRequire(import.meta.url)
const overrideFile = join(webRoot, ".electron-path.local")
const override = process.env.HARNESS_REMOTE_ELECTRON
  || (existsSync(overrideFile) ? readFileSync(overrideFile, "utf8").trim() : "")
if (override && !existsSync(override)) {
  console.error(`[electron] the configured binary does not exist: ${override}`)
  process.exit(1)
}

const electronPath = override || require("electron")
const child = spawn(electronPath, process.argv.slice(2), { stdio: "inherit" })
child.on("error", (error) => {
  console.error(`[electron] could not start ${electronPath}: ${error.message}`)
  process.exit(1)
})
child.on("exit", (code, signal) => {
  if (code === null) {
    console.error(`[electron] exited with signal ${signal}`)
    process.exit(1)
  }
  if (code === 1) {
    console.error("[electron] The app exited immediately. Another Harness Remote is probably still running: quit it from the tray (closing the window only hides it), then try again.")
  }
  process.exit(code)
})
