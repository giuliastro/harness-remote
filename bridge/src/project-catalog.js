import { createHash } from "node:crypto"
import { readFile, readdir, realpath, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

let canonicalTemporaryRoot

function projectID(machineID, projectPath) {
  const digest = createHash("sha256").update(`${machineID}\0${projectPath}`).digest("hex").slice(0, 16)
  return `${machineID}:${digest}`
}

async function isGitProject(directory) {
  try {
    await stat(path.join(directory, ".git"))
    return true
  } catch {
    return false
  }
}

function isKnownTemporaryContainer(directory) {
  const parts = path.resolve(directory).split(/[\\/]+/).filter(Boolean).map((part) => part.toLowerCase())
  if (parts.includes(".worktrees")) return true
  for (let index = 0; index < parts.length - 1; index++) {
    if ((parts[index] === ".claude" || parts[index] === ".codex") && parts[index + 1] === "worktrees") return true
    if (parts[index] === ".codex" && parts[index + 1] === "sandboxes") return true
    if (parts[index] === ".opencode" && parts[index + 1] === "worktree") return true
    if (parts[index] === "worktrees" && /^[a-f0-9]{12}$/.test(parts[index + 1])) return true
  }
  return false
}

async function linkedWorktreeInfo(directory) {
  try {
    const markerPath = path.join(directory, ".git")
    const info = await stat(markerPath)
    if (!info.isFile() || info.size > 8_192) return undefined
    const marker = await readFile(markerPath, "utf8")
    const match = /^gitdir:[ \t]*(.+?)\s*$/i.exec(marker.trim())
    if (!match) return undefined
    const gitDir = path.resolve(directory, match[1])
    if (path.basename(path.dirname(gitDir)) !== "worktrees") return undefined
    const commondirText = await readFile(path.join(gitDir, "commondir"), "utf8")
    if (!commondirText.trim()) return undefined
    let primary
    try {
      const commonDir = await realpath(path.resolve(gitDir, commondirText.trim()))
      const candidate = await realpath(path.dirname(commonDir))
      if (path.basename(commonDir).toLowerCase() === ".git" && (await stat(commonDir)).isDirectory()) primary = candidate
    } catch {
      // Keep the linked-worktree classification when the primary checkout is unavailable.
    }
    return { primary }
  } catch {
    return undefined
  }
}

/** Classify a native session cwd using bounded filesystem evidence only; never invokes Git. */
export async function classifyProjectDirectory(directory) {
  if (typeof directory !== "string" || !path.isAbsolute(directory)) return { kind: "unknown" }
  let info
  try {
    info = await stat(directory)
  } catch (error) {
    return error?.code === "ENOENT" || error?.code === "ENOTDIR" ? { kind: "missing" } : { kind: "unknown" }
  }
  if (!info.isDirectory()) return { kind: "missing" }
  let canonical
  try { canonical = await realpath(directory) } catch { return { kind: "unknown" } }
  const generated = isKnownTemporaryContainer(directory) || isKnownTemporaryContainer(canonical)
  // Session commands can start in a repository subfolder. Look for the nearest Git checkout.
  for (let candidate = canonical, depth = 0; depth < 24; depth++) {
    if (await isGitProject(candidate)) {
      const linked = await linkedWorktreeInfo(candidate)
      if (linked) return { kind: "worktree", ...(linked.primary ? { root: linked.primary } : {}) }
      return generated ? { kind: "temporary" } : { kind: "git", root: candidate }
    }
    const parent = path.dirname(candidate)
    if (parent === candidate) break
    candidate = parent
  }
  canonicalTemporaryRoot ??= realpath(tmpdir()).catch(() => tmpdir())
  if (generated || insideRoot(await canonicalTemporaryRoot, canonical)) return { kind: "temporary" }
  return { kind: "directory", root: canonical }
}

export async function mapBounded(items, limit, mapper) {
  const output = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (next < items.length) {
      const index = next++
      output[index] = await mapper(items[index])
    }
  })
  await Promise.all(workers)
  return output
}

export function insideRoot(root, candidate) {
  const relative = path.relative(root, candidate)
  // On Windows another drive or UNC share makes path.relative return an absolute path, not "..\".
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

export async function discoverProjects({ machineID, roots }) {
  const projects = new Map()
  for (const configuredRoot of roots) {
    let root
    try {
      root = await realpath(configuredRoot)
    } catch {
      continue
    }

    const add = async (candidate, configured = false) => {
      const resolved = await realpath(candidate)
      if (!configured && !insideRoot(root, resolved)) return
      if (projects.has(resolved) && (!configured || projects.get(resolved).configured)) return
      const git = await isGitProject(resolved)
      const linked = !configured && await linkedWorktreeInfo(resolved)
      if (!configured && (linked || isKnownTemporaryContainer(candidate) || isKnownTemporaryContainer(resolved))) return
      if (!configured && !git) return
      projects.set(resolved, {
        id: projectID(machineID, resolved),
        machineId: machineID,
        name: path.basename(resolved) || resolved,
        path: resolved,
        kind: git ? "git" : "directory",
        configured
      })
    }

    await add(root, true)
    let entries = []
    try {
      entries = await readdir(root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      try {
        await add(path.join(root, entry.name), false)
      } catch {
        // A disappearing or unreadable child should not make the catalog unavailable.
      }
    }
  }
  return [...projects.values()].sort((left, right) => left.name.localeCompare(right.name) || left.path.localeCompare(right.path))
}
