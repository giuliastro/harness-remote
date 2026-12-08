import { spawnSync } from "node:child_process"

export const FIREWALL_RULE_NAME = "Harness Remote (Node.js)"

/**
 * One rule per Node executable, replaced rather than duplicated on repeated use. It covers every
 * network profile because Windows marks most new Wi-Fi networks Public, where a Private-only rule
 * would not let the phone in. The added rule is scoped to this daemon's port, so other Node
 * listeners on other ports stay blocked. The delete deliberately carries no port filter:
 * filtering it would miss the previous unscoped rule (and a rule left by an earlier port).
 * netsh rejects a localport with no protocol ("ports can only be specified when the protocol is
 * TCP or UDP"), so the add must carry protocol=tcp — without it the delete has already removed
 * the old rule and the add fails, leaving no rule at all (#712 review).
 */
export function firewallRuleCommand(program, port) {
  const normalizedPort = Number(port)
  if (!Number.isInteger(normalizedPort) || normalizedPort < 1 || normalizedPort > 65_535) {
    throw new Error("--port must be an integer between 1 and 65535")
  }
  const rule = `name="${FIREWALL_RULE_NAME}" program="${program}"`
  return `netsh advfirewall firewall delete rule ${rule} & netsh advfirewall firewall add rule ${rule} dir=in action=allow enable=yes profile=any protocol=tcp localport=${normalizedPort}`
}

/**
 * Explicit, user-requested change: Windows shows its administrator prompt. The command travels
 * through the environment so the program path is never interpolated into PowerShell source.
 */
export function allowNodeThroughWindowsFirewall({
  program = process.execPath,
  port,
  platform = process.platform,
  run = spawnSync
} = {}) {
  if (platform !== "win32") return { ok: false, message: "--allow-firewall only applies to Windows; nothing was changed." }
  let command
  try {
    command = firewallRuleCommand(program, port)
  } catch (error) {
    return { ok: false, message: error.message }
  }
  const script = "$p = Start-Process -FilePath cmd.exe -ArgumentList ('/d /s /c \"' + $env:HR_FIREWALL_COMMAND + '\"') -Verb RunAs -WindowStyle Hidden -Wait -PassThru; exit $p.ExitCode"
  const result = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
    env: { ...process.env, HR_FIREWALL_COMMAND: command },
    windowsHide: true,
    encoding: "utf8"
  })
  if (result.status === 0) return { ok: true, message: `Windows Firewall now allows incoming connections to ${program}.` }
  return { ok: false, message: "Windows Firewall was not changed (administrator permission was not granted)." }
}
