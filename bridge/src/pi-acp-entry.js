// Launch the pinned adapter through its public SDK entry point. The stock CLI does not send
// PI's lifecycle events over ACP, including compaction and extension runs without a prompt RPC.
import { createRequire } from "node:module"
import path from "node:path"
import { pathToFileURL } from "node:url"

const originalLog = console.error
for (const method of ["log", "info", "warn", "debug"]) console[method] = originalLog

const bins = (process.env.PATH ?? "").split(path.delimiter).filter((entry) => path.basename(entry) === ".bin")
let entry
for (const bin of bins) {
  try {
    entry = createRequire(path.resolve(bin, "harness-remote.cjs")).resolve("@automatalabs/pi-acp")
    break
  } catch (error) {
    if (error.code !== "MODULE_NOT_FOUND") throw error
  }
}
if (!entry) throw new Error("Cannot find package '@automatalabs/pi-acp' on the npm exec PATH")

const { runAcp, resolveDeps } = await import(pathToFileURL(entry).href)
const deps = await resolveDeps()
const { createAgentSession } = deps
const { connection, agent } = await runAcp({
  deps: {
    ...deps,
    async createAgentSession(options) {
      const created = await createAgentSession(options)
      const sessionId = options.sessionManager.getSessionId()
      let running = false
      let compacting = false
      let active = false
      created.session.subscribe((event) => {
        switch (event.type) {
          case "agent_start": running = true; break
          case "agent_settled": running = false; break
          case "compaction_start": compacting = true; break
          case "compaction_end": compacting = false; break
          default: return
        }
        const next = running || compacting
        if (next === active) return
        active = next
        const notification = {
          jsonrpc: "2.0", method: "_harness_remote/pi_activity", params: { sessionId, active }
        }
        process.stdout.write(`${JSON.stringify(notification)}\n`)
      })
      return created
    }
  }
})

let closing = false
async function shutdown(code) {
  if (closing) return
  closing = true
  const timer = setTimeout(() => process.exit(1), 66_000)
  try {
    await agent.dispose()
    process.exitCode = code
  } catch (error) {
    originalLog("PI shutdown cleanup failed:", error)
    process.exitCode = 1
  } finally {
    clearTimeout(timer)
    process.exit(process.exitCode)
  }
}
void connection.closed.then(() => shutdown(0), () => shutdown(1))
process.on("SIGTERM", () => { void shutdown(0) })
process.on("SIGINT", () => { void shutdown(0) })
process.stdin.resume()
