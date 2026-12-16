import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { WorkThreadCheckpointManager } from "../src/work-thread-checkpoints.js"

test("an untracked symlink is checkpointed as a link, not partial, and recreated by restore", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "checkpoint-symlink-"))
  try {
    const workspace = path.join(root, "ws")
    await mkdir(path.join(workspace, "target"), { recursive: true })
    const link = path.join(workspace, "link")
    try { await symlink("target", link) } catch (error) {
      if (error.code === "EPERM") return t.skip("symlinks need privilege on this OS")
      throw error
    }
    const outputs = { "rev-parse": "head", "stash": "", "ls-files": "link\0", "status": "" }
    const manager = new WorkThreadCheckpointManager({
      stateDirectory: path.join(root, "state"),
      // `clean` is simulated by the rm below, so every git call can be a no-op.
      runGit: async (args) => ({ stdout: outputs[args[2]] ?? "" })
    })
    const task = { id: "t", workspace: { mode: "worktree", path: workspace }, project: { kind: "git" } }

    const checkpoint = await manager.create(task)
    assert.equal(checkpoint.partial, false)
    assert.deepEqual({ ...checkpoint.untrackedSymlinks }, { link: "target" })

    await rm(link, { recursive: true, force: true })
    await manager.restore(task, checkpoint)
    assert.equal(await readlink(link), "target")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("on Windows without symlink privilege an untracked link makes the checkpoint partial", async (t) => {
  if (process.platform !== "win32") return t.skip("Windows only")
  const root = await mkdtemp(path.join(os.tmpdir(), "checkpoint-junction-"))
  try {
    try {
      await symlink("anything", path.join(root, "probe"))
      return t.skip("this machine can create symlinks")
    } catch {}
    const workspace = path.join(root, "ws")
    await mkdir(path.join(workspace, "target"), { recursive: true })
    // Junctions need no privilege and lstat reports them as links, like a link checked out elsewhere.
    await symlink(path.join(workspace, "target"), path.join(workspace, "link"), "junction")
    const outputs = { "rev-parse": "head", "stash": "", "ls-files": "link\0", "status": "" }
    const manager = new WorkThreadCheckpointManager({
      stateDirectory: path.join(root, "state"),
      runGit: async (args) => ({ stdout: outputs[args[2]] ?? "" })
    })
    const task = { id: "t", workspace: { mode: "worktree", path: workspace }, project: { kind: "git" } }

    const checkpoint = await manager.create(task)
    assert.equal(checkpoint.partial, true)
    assert.deepEqual({ ...checkpoint.untrackedSymlinks }, {})
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("restoring links on a machine that cannot create them stops before git touches the workspace", async (t) => {
  if (process.platform !== "win32") return t.skip("Windows only")
  const root = await mkdtemp(path.join(os.tmpdir(), "checkpoint-restore-links-"))
  try {
    try {
      await symlink("anything", path.join(root, "probe"))
      return t.skip("this machine can create symlinks")
    } catch {}
    const calls = []
    const manager = new WorkThreadCheckpointManager({
      stateDirectory: path.join(root, "state"),
      runGit: async (args) => { calls.push(args[2]); return { stdout: "" } }
    })
    const task = { id: "t", workspace: { mode: "worktree", path: path.join(root, "ws") }, project: { kind: "git" } }
    const checkpoint = { id: "cp", commit: "c", untrackedFiles: [], untrackedSymlinks: { link: "target" } }

    await assert.rejects(manager.restore(task, checkpoint), /symbolic links.*Nothing was changed/)
    assert.deepEqual(calls, [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("a nested git repo is not partial and survives restore untouched", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "checkpoint-nested-"))
  try {
    const workspace = path.join(root, "ws")
    await mkdir(path.join(workspace, "nested", ".git"), { recursive: true })
    await writeFile(path.join(workspace, "nested", "f.txt"), "keep")
    const outputs = { "rev-parse": "head", "stash": "", "ls-files": "nested/\0", "status": "" }
    const manager = new WorkThreadCheckpointManager({
      stateDirectory: path.join(root, "state"),
      runGit: async (args) => ({ stdout: outputs[args[2]] ?? "" })
    })
    const task = { id: "t", workspace: { mode: "worktree", path: workspace }, project: { kind: "git" } }

    const checkpoint = await manager.create(task)
    assert.equal(checkpoint.partial, false)
    await manager.restore(task, checkpoint)
    assert.equal(await readFile(path.join(workspace, "nested", "f.txt"), "utf8"), "keep")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
