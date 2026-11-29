import assert from "node:assert/strict"
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { classifyProjectDirectory, discoverProjects } from "../src/project-catalog.js"

/**
 * The catalog reports canonical paths, because a project id has to stay the same however the root
 * was reached and the boundary check has to compare resolved paths. The temporary directory is not
 * canonical on two of the three platforms this repository builds for: macOS hands out
 * `/var/folders/...`, a symlink to `/private/var/folders/...`, and Windows hands out the 8.3 form
 * `C:\Users\RUNNER~1\...` of `C:\Users\runneradmin\...`. Comparing against the raw `mkdtemp` result
 * therefore asserted the platform's alias rather than the value under test, and passed only on Linux.
 */
async function tempRoot(prefix) {
  return realpath(await mkdtemp(path.join(os.tmpdir(), prefix)))
}

test("discovers configured roots and immediate Git projects without recursive scanning", async () => {
  const root = await tempRoot("harness-projects-")
  try {
    const gitProject = path.join(root, "alpha")
    const plainDirectory = path.join(root, "notes")
    const nestedGit = path.join(plainDirectory, "nested")
    await mkdir(path.join(gitProject, ".git"), { recursive: true })
    await mkdir(path.join(nestedGit, ".git"), { recursive: true })
    await writeFile(path.join(root, "README.txt"), "root")

    const projects = await discoverProjects({ machineID: "machine-1", roots: [root] })
    assert.deepEqual(projects.map((project) => ({ name: project.name, kind: project.kind, configured: project.configured })), [
      { name: "alpha", kind: "git", configured: false },
      { name: path.basename(root), kind: "directory", configured: true }
    ])
    assert.ok(projects.every((project) => project.machineId === "machine-1"))
    assert.ok(projects.every((project) => project.id.startsWith("machine-1:")))
    assert.equal(projects.some((project) => project.path === nestedGit), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("project ids remain stable for the same machine and canonical path", async () => {
  const root = await tempRoot("harness-project-id-")
  try {
    const first = await discoverProjects({ machineID: "machine-1", roots: [root] })
    const second = await discoverProjects({ machineID: "machine-1", roots: [root] })
    const otherMachine = await discoverProjects({ machineID: "machine-2", roots: [root] })
    assert.equal(first[0].id, second[0].id)
    assert.notEqual(first[0].id, otherMachine[0].id)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("an unreadable or missing configured root does not hide valid roots", async () => {
  const root = await tempRoot("harness-project-roots-")
  try {
    const projects = await discoverProjects({ machineID: "machine-1", roots: [path.join(root, "missing"), root] })
    assert.equal(projects.length, 1)
    assert.equal(projects[0].path, root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("symlinked children cannot escape the configured root boundary", async () => {
  const root = await tempRoot("harness-project-boundary-")
  const outside = await tempRoot("harness-project-outside-")
  try {
    await mkdir(path.join(outside, ".git"), { recursive: true })
    await symlink(outside, path.join(root, "external"), "dir")
    const projects = await discoverProjects({ machineID: "machine-1", roots: [root] })
    assert.equal(projects.some((project) => project.path === outside), false)
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test("classifies ordinary, linked worktree, submodule, missing, and known temporary paths from fake metadata", async () => {
  const root = await tempRoot("harness-classify-")
  try {
    const primary = path.join(root, "repo")
    const worktree = path.join(root, "repo-worktree")
    const linkedGitDir = path.join(primary, ".git", "worktrees", "linked")
    const submodule = path.join(root, "submodule")
    const temp = path.join(root, "worktrees", "abcdef012345")
    await mkdir(path.join(primary, ".git"), { recursive: true })
    await mkdir(linkedGitDir, { recursive: true })
    await mkdir(worktree, { recursive: true })
    await writeFile(path.join(worktree, ".git"), `gitdir: ${path.relative(worktree, linkedGitDir)}\n`)
    await writeFile(path.join(linkedGitDir, "commondir"), "../..\n")
    await mkdir(path.join(root, "modules", "child"), { recursive: true })
    await mkdir(submodule, { recursive: true })
    await writeFile(path.join(submodule, ".git"), `gitdir: ${path.relative(submodule, path.join(root, "modules", "child"))}\n`)
    await mkdir(temp, { recursive: true })

    assert.deepEqual(await classifyProjectDirectory(primary), { kind: "git", root: primary })
    assert.deepEqual(await classifyProjectDirectory(worktree), { kind: "worktree", root: primary })
    const nested = path.join(worktree, "src", "nested")
    await mkdir(nested, { recursive: true })
    assert.deepEqual(await classifyProjectDirectory(nested), { kind: "worktree", root: primary })
    assert.deepEqual(await classifyProjectDirectory(submodule), { kind: "git", root: submodule })
    assert.deepEqual(await classifyProjectDirectory(temp), { kind: "temporary" })
    assert.deepEqual(await classifyProjectDirectory(path.join(root, "deleted")), { kind: "missing" })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("catalog omits auto-discovered linked worktrees and known temporary folders but keeps configured roots", async () => {
  const root = await tempRoot("harness-catalog-filter-")
  try {
    const primary = path.join(root, "repo")
    const linked = path.join(root, "repo-worktree")
    const linkedGitDir = path.join(primary, ".git", "worktrees", "linked")
    const temporary = path.join(root, "worktrees", "abcdef012345")
    await mkdir(path.join(primary, ".git"), { recursive: true })
    await mkdir(linkedGitDir, { recursive: true })
    await mkdir(linked, { recursive: true })
    await writeFile(path.join(linked, ".git"), `gitdir: ${path.relative(linked, linkedGitDir)}\n`)
    await writeFile(path.join(linkedGitDir, "commondir"), "../..\n")
    await mkdir(temporary, { recursive: true })
    const projects = await discoverProjects({ machineID: "machine-1", roots: [root] })
    const withConfiguredTemporary = await discoverProjects({ machineID: "machine-1", roots: [root, temporary] })
    assert.equal(projects.some((project) => project.path === linked), false)
    assert.equal(projects.some((project) => project.path === temporary), false)
    assert.ok(projects.some((project) => project.path === root && project.configured))
    assert.ok(withConfiguredTemporary.some((project) => project.path === temporary && project.configured))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
