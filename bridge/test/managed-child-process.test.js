import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { windowsShimInvocation } from "../src/windows-command.js"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import test from "node:test"
import { closeOwnedChildProcess, ownChildProcess } from "../src/managed-child-process.js"

test("waits for native child exit and escalates when SIGTERM can be ignored", async () => {
  const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); process.stdout.write('ready\\n'); setInterval(() => {}, 1000)"], {
    stdio: ["ignore", "pipe", "ignore"]
  })
  ownChildProcess(child)
  await once(child.stdout, "data")

  const startedAt = Date.now()
  const closing = closeOwnedChildProcess(child, { graceMs: 100 })
  assert.equal(closeOwnedChildProcess(child, { graceMs: 1 }), closing, "concurrent closes must reuse one promise")
  await closing

  // Windows terminates children immediately for SIGTERM; installing a JS handler cannot ignore it.
  // Unix must instead exhaust the grace period and escalate for this child.
  if (process.platform === "win32") {
    assert.equal(child.signalCode, "SIGTERM", "Windows must observe native termination before close resolves")
  } else {
    assert.equal(child.signalCode, "SIGKILL", "the child that ignored SIGTERM must receive SIGKILL")
    assert.ok(Date.now() - startedAt >= 75, "close must wait through the SIGTERM grace period")
  }
})

test("close resolves for a child that already exited", async () => {
  const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" })
  ownChildProcess(child)
  await once(child, "exit")
  await closeOwnedChildProcess(child)
  assert.equal(child.exitCode, 0)
})

test("processTree close kills the grandchild behind a Windows .cmd shim", { skip: process.platform !== "win32" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "managed-child-tree-"))
  try {
    const pidFile = join(dir, "grandchild.pid")
    const script = join(dir, "adapter.js")
    await writeFile(script, `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`)
    const shim = join(dir, "adapter.cmd")
    await writeFile(shim, `@echo off\r\n"${process.execPath}" "${script}"\r\n`)
    const launch = windowsShimInvocation(shim, [])
    const child = spawn(launch.command, launch.args, { stdio: "ignore", windowsHide: true, windowsVerbatimArguments: launch.windowsVerbatimArguments })
    ownChildProcess(child, { processTree: true })
    let grandchild
    for (let i = 0; i < 100 && !grandchild; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50))
      grandchild = Number(await readFile(pidFile, "utf8").catch(() => "")) || undefined
    }
    assert.ok(grandchild, "grandchild must start")
    await closeOwnedChildProcess(child)
    const alive = (() => { try { process.kill(grandchild, 0); return true } catch { return false } })()
    assert.equal(alive, false, "the adapter behind cmd.exe must not survive close")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
