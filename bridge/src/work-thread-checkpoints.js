import { createHash, randomUUID } from "node:crypto"
import { execFile } from "node:child_process"
import { copyFile, lstat, mkdir, readlink, rm, symlink } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import { withoutGatewayCredentials } from "./child-environment.js"

const execFileAsync = promisify(execFile)
const GIT_TIMEOUT_MS = 30_000

function taskKey(taskID) {
  return createHash("sha256").update(taskID).digest("hex").slice(0, 16)
}

async function defaultRunGit(args) {
  return execFileAsync("git", args, { maxBuffer: 8 * 1024 * 1024, timeout: GIT_TIMEOUT_MS, env: withoutGatewayCredentials() })
}

function safeRelative(relative) {
  if (!relative || path.isAbsolute(relative)) return false
  const normalized = path.normalize(relative)
  return normalized !== ".." && !normalized.startsWith(`..${path.sep}`)
}

function parseZeroList(value) {
  return String(value ?? "").split("\0").filter(Boolean)
}

// Windows without Developer Mode reads links but cannot create them, and restore recreates links only
// after `git clean -fd` has deleted them, so a link this machine cannot recreate must not count as saved.
async function canCreateSymlinks(directory) {
  if (process.platform !== "win32") return true
  const probe = path.join(directory, "symlink-probe")
  try {
    await mkdir(directory, { recursive: true })
    await symlink("symlink-probe-target", probe)
    await rm(probe, { force: true })
    return true
  } catch {
    return false
  }
}

export class WorkThreadCheckpointManager {
  constructor({ stateDirectory, runGit = defaultRunGit, idFactory = randomUUID, clock = () => new Date().toISOString() }) {
    this.stateDirectory = stateDirectory
    this.runGit = runGit
    this.idFactory = idFactory
    this.clock = clock
  }

  #directory(task, checkpointID) {
    return path.join(this.stateDirectory, "checkpoints", taskKey(task.id), checkpointID)
  }

  supported(task) {
    return Boolean(task?.workspace?.mode === "worktree" && task.workspace.path && task?.project?.kind === "git")
  }

  async create(task, { label = "Checkpoint", kind = "manual", runId = null } = {}) {
    if (!this.supported(task)) return null
    const checkpointID = this.idFactory()
    const directory = this.#directory(task, checkpointID)
    const workspace = task.workspace.path
    const head = String((await this.runGit(["-C", workspace, "rev-parse", "HEAD"])).stdout ?? "").trim()
    const stash = String((await this.runGit(["-C", workspace, "stash", "create", `TaskDesk checkpoint ${checkpointID}`])).stdout ?? "").trim()
    const commit = stash || head
    const untracked = parseZeroList((await this.runGit(["-C", workspace, "ls-files", "--others", "--exclude-standard", "-z"])).stdout)
    const copied = []
    // Keyed by workspace path: a link named `__proto__` must be an entry, not a prototype write.
    const symlinks = Object.create(null)
    let symlinksSupported
    let partial = false

    for (const relative of untracked) {
      if (!safeRelative(relative)) {
        partial = true
        continue
      }
      const source = path.resolve(workspace, relative)
      const root = path.resolve(workspace)
      const inside = path.relative(root, source)
      if (!safeRelative(inside)) {
        partial = true
        continue
      }
      let stat
      try { stat = await lstat(source) } catch { partial = true; continue }
      if (stat.isSymbolicLink()) {
        symlinksSupported ??= await canCreateSymlinks(directory)
        // Record the link itself; copyFile would follow it and store the target's content instead.
        if (!symlinksSupported) partial = true
        else try { symlinks[relative] = await readlink(source) } catch { partial = true }
        continue
      }
      // Nested git repos (listed as "dir/") and special files are never removed by `git clean -fd`,
      // so restore leaves them in place and there is nothing to copy.
      if (!stat.isFile()) continue
      const destination = path.join(directory, "untracked", relative)
      await mkdir(path.dirname(destination), { recursive: true })
      await copyFile(source, destination)
      copied.push(relative)
    }

    return {
      id: checkpointID,
      label,
      kind,
      runId: runId || null,
      createdAt: this.clock(),
      commit,
      baseHead: head,
      untrackedFiles: copied,
      untrackedSymlinks: symlinks,
      partial
    }
  }

  /** Throws when restore would fail; nothing is written except a throwaway symlink probe. */
  async assertRestorable(task, checkpoint) {
    if (!this.supported(task)) throw new Error("Restore is available only for TaskDesk-managed Git workspaces")
    if (!checkpoint?.id || !checkpoint?.commit) throw new Error("Checkpoint is incomplete")
    // A checkpoint saved while links could be created may be restored after that changed; check before
    // `git clean` deletes anything rather than fail halfway at the first link.
    const directory = this.#directory(task, checkpoint.id)
    if (Object.keys(checkpoint.untrackedSymlinks ?? {}).length && !(await canCreateSymlinks(directory))) {
      throw new Error("Restore aborted: this checkpoint holds symbolic links this machine cannot create (on Windows, enable Developer Mode). Nothing was changed.")
    }
  }

  /** Delete the files of a checkpoint that was never recorded on its task. */
  async discard(task, checkpoint) {
    await rm(this.#directory(task, checkpoint.id), { recursive: true, force: true })
  }

  async restore(task, checkpoint) {
    await this.assertRestorable(task, checkpoint)
    const workspace = task.workspace.path
    const directory = this.#directory(task, checkpoint.id)

    // Restore the captured tree without moving the task branch itself. The real branch HEAD remains
    // where it was; only the index/worktree are rewritten to the selected checkpoint.
    await this.runGit(["-C", workspace, "restore", `--source=${checkpoint.commit}`, "--staged", "--worktree", "--", "."])
    await this.runGit(["-C", workspace, "clean", "-fd"])

    for (const relative of checkpoint.untrackedFiles ?? []) {
      if (!safeRelative(relative)) continue
      const source = path.join(directory, "untracked", relative)
      const destination = path.resolve(workspace, relative)
      const root = path.resolve(workspace)
      if (!safeRelative(path.relative(root, destination))) continue
      await mkdir(path.dirname(destination), { recursive: true })
      await copyFile(source, destination)
    }

    for (const [relative, target] of Object.entries(checkpoint.untrackedSymlinks ?? {})) {
      if (!safeRelative(relative)) continue
      const destination = path.resolve(workspace, relative)
      if (!safeRelative(path.relative(path.resolve(workspace), destination))) continue
      await mkdir(path.dirname(destination), { recursive: true })
      await symlink(target, destination)
    }

    const status = await this.runGit(["-C", workspace, "status", "--porcelain=v1", "--untracked-files=all"])
    return {
      restored: true,
      checkpointId: checkpoint.id,
      changeCount: String(status.stdout ?? "").split(/\r?\n/).filter(Boolean).length
    }
  }
}
