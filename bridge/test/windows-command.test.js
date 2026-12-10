import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { windowsShimInvocation } from "../src/windows-command.js"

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
