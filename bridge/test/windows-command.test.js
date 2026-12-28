import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { AcpClient } from "../src/acp-client.js"
import { resolveWindowsCommand, windowsShimInvocation } from "../src/windows-command.js"

test("runs an npm-style command shim from a path with a space", { skip: process.platform !== "win32" }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "John Smith "))
  try {
    await writeFile(path.join(root, "print-args.js"), "process.stdout.write(JSON.stringify(process.argv.slice(2)))")
    const shim = path.join(root, "agent.cmd")
    await writeFile(shim, `@echo off\r\n"${process.execPath}" "%~dp0print-args.js" %*\r\n`)
    const args = ["plain", "with space", "C:\\dir with space\\", "a&b|c<d>", ""]
    const env = { ...process.env, PATH: `${root};${process.env.PATH ?? ""}` }
    // The bare name must keep the shim's own directory when invoked from another cwd.
    for (const command of [shim, "agent.cmd"]) {
      const launch = windowsShimInvocation(command, args, env)
      const result = spawnSync(launch.command, launch.args, { env, encoding: "utf8", windowsHide: true, windowsVerbatimArguments: launch.windowsVerbatimArguments })
      assert.equal(result.status, 0, result.stderr)
      assert.deepEqual(JSON.parse(result.stdout), args)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("refuses arguments that would break out of cmd.exe quoting", () => {
  for (const value of ['a" & calc & "', "a\r\nb"]) {
    assert.throws(() => windowsShimInvocation("agent.cmd", [value]), /through cmd\.exe/)
  }
})

test("resolves a bare command name to its npm shim only when no .exe can start", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "bare-command-"))
  try {
    const shim = path.join(root, "agent.cmd")
    // npm writes a POSIX script beside the shim; it must never be selected.
    await writeFile(path.join(root, "agent"), "")
    await writeFile(shim, "")
    const environment = { PATH: root }
    assert.equal(resolveWindowsCommand("agent", environment), shim)
    assert.equal(resolveWindowsCommand("agent", { Path: root }), shim)
    for (const command of ["missing", "agent.cmd", shim, "./agent"]) {
      assert.equal(resolveWindowsCommand(command, environment), command)
    }
    await writeFile(path.join(root, "agent.exe"), "")
    assert.equal(resolveWindowsCommand("agent", environment), "agent")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("starts an ACP adapter from the bare name of its npm shim", { skip: process.platform !== "win32" }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "bare adapter "))
  let client
  try {
    await writeFile(path.join(root, "adapter.mjs"), `
      import { createInterface } from "node:readline"
      for await (const line of createInterface({ input: process.stdin })) {
        const { id } = JSON.parse(line)
        const result = { protocolVersion: 1, agentInfo: { name: process.argv[2], version: "1" }, agentCapabilities: {}, authMethods: [] }
        if (id !== undefined) console.log(JSON.stringify({ jsonrpc: "2.0", id, result }))
      }`)
    await writeFile(path.join(root, "bare-adapter.cmd"), `@echo off\r\n"${process.execPath}" "%~dp0adapter.mjs" %*\r\n`)
    client = new AcpClient({ command: "bare-adapter", args: ["--yes"], environment: { PATH: `${root};${process.env.PATH ?? ""}` } })
    await client.start(20_000)
    assert.equal(client.agentInfo?.name, "--yes")
  } finally {
    await client?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
