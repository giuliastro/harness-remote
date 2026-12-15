import { spawnSync } from "node:child_process"

const ownedChildren = new Set()
const treeOwned = new WeakSet()
const closePromises = new WeakMap()
const finishedChildren = new WeakSet()
const failedSpawns = new WeakSet()
let exitHookInstalled = false

function exited(child) {
  return child.exitCode !== null && child.exitCode !== undefined
    || child.signalCode !== null && child.signalCode !== undefined
    || finishedChildren.has(child)
    || failedSpawns.has(child)
}

function drop(child) {
  ownedChildren.delete(child)
}

export function stopWindowsProcessTree(processID) {
  // `cmd /c adapter` leaves the real adapter as a grandchild that outlives cmd.exe. taskkill /T
  // targets only this managed tree, unlike a name- or port-based kill which could hit an unrelated process.
  // Synchronous on the gateway's event loop, so a hung taskkill must not hang the gateway with it.
  spawnSync("taskkill", ["/pid", String(processID), "/t", "/f"], { stdio: "ignore", windowsHide: true, timeout: 5_000 })
}

function terminate(child, signal) {
  // The tree must be killed while its cmd.exe root is alive; afterwards the grandchildren cannot be found.
  if (process.platform === "win32" && treeOwned.has(child) && Number.isInteger(child.pid)) {
    try { stopWindowsProcessTree(child.pid) } catch { /* fall through to the direct kill */ }
  }
  child.kill(signal)
}

function installExitHook() {
  if (exitHookInstalled) return
  exitHookInstalled = true
  process.once("exit", () => {
    for (const child of ownedChildren) {
      if (exited(child)) continue
      try {
        terminate(child, "SIGKILL")
      } catch {
        // Process exit is the last-resort cleanup path; there is no recovery work to do here.
      }
    }
  })
}

/**
 * Track a child started by this process so shutdown can reap it even if its owner is abandoned.
 * `processTree` marks a child launched through a Windows .cmd shim: closing it kills the whole tree.
 * Only set it for real spawned children; their PID is handed to taskkill.
 */
export function ownChildProcess(child, { processTree = false } = {}) {
  if (!child || typeof child.kill !== "function") throw new TypeError("A child process is required")
  if (exited(child)) return child
  if (processTree) treeOwned.add(child)
  installExitHook()
  ownedChildren.add(child)
  child.once("exit", () => {
    finishedChildren.add(child)
    drop(child)
  })
  // A failed spawn emits `error` and then `close`, without a child PID or `exit` event.
  child.once("error", () => {
    if (child.pid === undefined) {
      failedSpawns.add(child)
      drop(child)
    }
  })
  child.once("close", () => {
    finishedChildren.add(child)
    drop(child)
  })
  return child
}

/** Terminate an owned child and wait until Node observes its exit. Concurrent closes share a promise. */
export function closeOwnedChildProcess(child, { graceMs = 1_000 } = {}) {
  if (!child) return Promise.resolve()
  const existing = closePromises.get(child)
  if (existing) return existing
  if (exited(child)) {
    drop(child)
    return Promise.resolve()
  }

  const closing = new Promise((resolve) => {
    let settled = false
    let killTimer
    const finish = () => {
      if (settled) return
      settled = true
      finishedChildren.add(child)
      if (killTimer) clearTimeout(killTimer)
      child.removeListener("exit", finish)
      child.removeListener("close", finish)
      child.removeListener("error", onError)
      drop(child)
      resolve()
    }
    const onError = () => {
      // Spawn failures have no process to wait for. For a real child, the `close` event still
      // follows an `exit` event and is the point at which stdio resources are fully released.
      if (child.pid === undefined) {
        failedSpawns.add(child)
        finish()
      }
    }

    child.once("exit", finish)
    child.once("close", finish)
    child.once("error", onError)
    try {
      terminate(child, "SIGTERM")
    } catch {
      // A failed signal can happen in the narrow race with natural exit; the timer still forces
      // the last-resort signal if Node has not reported that exit yet.
    }
    if (!settled) {
      killTimer = setTimeout(() => {
        if (settled) return
        try {
          terminate(child, "SIGKILL")
        } catch {
          // Keep waiting for the exit event; callers need the observed lifecycle boundary.
        }
      }, Math.max(0, graceMs))
      killTimer.unref?.()
    }
  })
  closePromises.set(child, closing)
  return closing
}
