/**
 * Run a Windows command shim (npm installs agents as `.cmd` files, which only cmd.exe can run).
 *
 * `cmd /s /c` strips the first and last quote of the rest of its line, so the fully quoted line
 * gets one more pair; Node must not re-quote it (windowsVerbatimArguments). Without this a path
 * with a space ("C:\Users\John Smith\AppData\Roaming\npm\x.cmd") is split and cannot start.
 */
export function windowsShimInvocation(command, args, environment = process.env) {
  const line = [command, ...args].map(quoteWindowsArgument).join(" ")
  return {
    command: environment.ComSpec ?? "cmd.exe",
    args: ["/d", "/s", "/c", `"${line}"`],
    windowsVerbatimArguments: true
  }
}

function quoteWindowsArgument(value) {
  // A quote or line break would end the argument (or the whole command) inside cmd.exe.
  // shortcut: cmd.exe still expands %NAME% inside quotes, as Node's own `shell: true` does.
  if (/["\r\n]/.test(value)) throw new Error(`Cannot pass ${JSON.stringify(value)} through cmd.exe`)
  // A trailing backslash would otherwise escape the closing quote for the program's own parser.
  return `"${value.replace(/\\+$/, "$&$&")}"`
}
