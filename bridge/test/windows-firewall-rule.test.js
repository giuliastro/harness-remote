import assert from "node:assert/strict"
import test from "node:test"
import { allowNodeThroughWindowsFirewall, firewallRuleCommand } from "../src/windows-firewall-rule.js"

const NODE = "C:\Program Files\nodejs\node.exe"

test("the firewall rule replaces any previous rule for this Node and allows inbound only on the daemon port, on every profile", () => {
  const command = firewallRuleCommand(NODE, 4097)
  assert.match(command, /^netsh advfirewall firewall delete rule name="Harness Remote \(Node\.js\)" program="C:\Program Files\nodejs\node\.exe" & /)
  assert.match(command, /add rule name="Harness Remote \(Node\.js\)" program="C:\Program Files\nodejs\node\.exe" dir=in action=allow enable=yes profile=any protocol=tcp localport=4097$/)
  // The protocol=tcp above is load-bearing: netsh rejects localport without a protocol, and
  // the delete runs first, so a rejected add would leave no rule at all (#712 review).
  // The delete stays port-less so it also removes the legacy rule that had no localport.
  assert.doesNotMatch(command.split(" & ")[0], /localport=/)
})

test("allowing the firewall elevates once and reports the outcome", () => {
  let call
  const ok = allowNodeThroughWindowsFirewall({
    program: NODE,
    port: 4097,
    platform: "win32",
    run: (file, args, options) => { call = { file, script: args.at(-1), command: options.env.HR_FIREWALL_COMMAND }; return { status: 0 } }
  })
  assert.equal(ok.ok, true)
  assert.equal(call.file, "powershell.exe")
  assert.match(call.script, /-Verb RunAs/)
  assert.doesNotMatch(call.script, /nodejs/, "the program path must not be interpolated into PowerShell source")
  assert.equal(call.command, firewallRuleCommand(NODE, 4097))

  const denied = allowNodeThroughWindowsFirewall({ program: NODE, port: 4097, platform: "win32", run: () => ({ status: 1 }) })
  assert.equal(denied.ok, false)
  assert.match(denied.message, /not changed/)
})

test("an invalid port is rejected without running the elevated command", () => {
  for (const port of [undefined, 0, 65_536, 4097.5, "4097 & calc.exe"]) {
    let ran = false
    const result = allowNodeThroughWindowsFirewall({ program: NODE, port, platform: "win32", run: () => { ran = true; return { status: 0 } } })
    assert.equal(ran, false, `port ${String(port)} must not reach the elevated command`)
    assert.equal(result.ok, false)
    assert.match(result.message, /--port must be an integer between 1 and 65535/)
  }
  assert.throws(() => firewallRuleCommand(NODE, "4097 & calc.exe"), /--port must be/)
  assert.match(firewallRuleCommand(NODE, "4097"), /localport=4097$/)
})

test("--allow-firewall changes nothing outside Windows", () => {
  let ran = false
  const result = allowNodeThroughWindowsFirewall({ platform: "linux", run: () => { ran = true; return { status: 0 } } })
  assert.equal(ran, false)
  assert.equal(result.ok, false)
  assert.match(result.message, /only applies to Windows/)
})
