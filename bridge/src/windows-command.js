import path from "node:path"
import { findExecutable } from "./executable-discovery.js"

/**
 * Run a Windows command shim (npm installs agents as `.cmd` files, which only cmd.exe can run).
 *
 * `cmd /s /c` strips the first and last quote of the rest of its line, so the fully quoted line
 * gets one more pair; Node must not re-quote it (windowsVerbatimArguments). Without this a path
 * with a space ("C:\Users\John Smith\AppData\Roaming\npm\x.cmd") is split and cannot start.
 */
export function windowsShimInvocation(command, args, environment = process.env) {
  // When cmd.exe finds a bare, quoted batch name on PATH, %~dp0 can expand to the
  // working directory. npm shims use it to locate both Node and their entry point.
  const found = /[\\/]/.test(command) ? null
    : findExecutable(command, { pathValue: environment.PATH ?? environment.Path ?? "", platform: "win32" })
  const line = [found ? path.resolve(found) : command, ...args].map(quoteWindowsArgument).join(" ")
  return {
    command: environment.ComSpec ?? "cmd.exe",
    args: ["/d", "/s", "/c", `"${line}"`],
    windowsVerbatimArguments: true
  }
}

/**
 * Resolve a bare command name to its npm shim. Windows' own process lookup only tries `.exe`, so
 * `npx` fails with ENOENT although `npx.cmd` is on PATH. A name that lookup can start is unchanged.
 */
export function resolveWindowsCommand(command, environment = process.env) {
  if (/[\\/]/.test(command) || path.extname(command)) return command
  const options = { pathValue: environment.PATH ?? environment.Path ?? "", platform: "win32" }
  if (findExecutable(`${command}.exe`, options)) return command
  const found = findExecutable(command, options)
  return found && /\.(cmd|bat)$/i.test(found) ? path.resolve(found) : command
}

function quoteWindowsArgument(value) {
  // A quote or line break would end the argument (or the whole command) inside cmd.exe.
  // shortcut: cmd.exe still expands %NAME% inside quotes, as Node's own `shell: true` does.
  if (/["\r\n]/.test(value)) throw new Error(`Cannot pass ${JSON.stringify(value)} through cmd.exe`)
  // A trailing backslash would otherwise escape the closing quote for the program's own parser.
  return `"${value.replace(/\\+$/, "$&$&")}"`
}
