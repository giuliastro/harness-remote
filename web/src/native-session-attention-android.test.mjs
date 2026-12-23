import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { findAndroidActivationTarget, parseAndroidAttentionActivation } from "./native-session-attention-android.ts"

const moduleSource = readFileSync(new URL("./native-session-attention-android.ts", import.meta.url), "utf8")
const homeSource = readFileSync(new URL("./components/native-session-home-attention.tsx", import.meta.url), "utf8")

assert.deepEqual(
  parseAndroidAttentionActivation("harnessremote://attention?machineID=machine-1&agentID=opencode&sessionID=session-123"),
  { machineID: "machine-1", agentID: "opencode", sessionID: "session-123" }
)
assert.deepEqual(
  parseAndroidAttentionActivation("harnessremote://attention?machineID=machine%201&agentID=a%2Fb&sessionID=session%2D1"),
  { machineID: "machine 1", agentID: "a/b", sessionID: "session-1" }
)

assert.deepEqual(
  parseAndroidAttentionActivation("harnessremote://attention?machineID=m&agentID=a&sessionID=s&connectionID=vpn%202"),
  { machineID: "m", agentID: "a", sessionID: "s", connectionID: "vpn 2" }
)

{
  // Two saved connections whose daemons report one machine ID.
  const target = (connectionID) => ({ connectionID, machineID: "m", agent: { id: "a" } })
  const [first, second] = [target("lan"), target("vpn")]
  const activation = { machineID: "m", agentID: "a", sessionID: "s", connectionID: "vpn" }
  const source = (id, state) => ({ machine: { id }, state })

  assert.equal(findAndroidActivationTarget(activation, [first, second], []), second)
  assert.equal(findAndroidActivationTarget(activation, [first], [source("vpn", "loading")]), undefined)
  assert.equal(findAndroidActivationTarget(activation, [first], [source("vpn", "online")]), undefined,
    "the posting connection's harness is still starting")
  assert.equal(findAndroidActivationTarget(activation, [first], [source("vpn", "offline")]), first)
  assert.equal(findAndroidActivationTarget({ ...activation, connectionID: undefined }, [first, second], []), first)
}

for (const invalid of [
  "https://example.com/?machineID=m&agentID=a&sessionID=s",
  "harnessremote://pair?machineID=m&agentID=a&sessionID=s",
  "harnessremote://attention?machineID=m&agentID=a",
  "harnessremote://attention?machineID=&agentID=a&sessionID=s",
  "harnessremote://attention?machineID=m%0A&agentID=a&sessionID=s",
  "not a url"
]) {
  assert.equal(parseAndroidAttentionActivation(invalid), null, `must reject ${invalid}`)
}

assert.equal(
  parseAndroidAttentionActivation(`harnessremote://attention?machineID=${"m".repeat(513)}&agentID=a&sessionID=s`),
  null,
  "an overlong native identity must not become an activation"
)

assert.match(moduleSource, /App\.addListener\("appUrlOpen"/)
assert.match(moduleSource, /App\.getLaunchUrl\(\)/)
assert.match(moduleSource, /MAX_SEEN_ACTIVATIONS = 50/, "activation replay memory must stay bounded")
assert.match(moduleSource, /attentionAuthority\(parsed\) !== "attention"/)

assert.match(homeSource, /subscribeAndroidAttentionActivation\(activateAttention\)/)
assert.match(homeSource, /selectedNativeSessionFromKey\(props\.selectedKey\)[\s\S]*syncVisibleNativeSession\(visible\)/)
assert.match(homeSource, /pendingActivationRef\.current = activation/)
assert.match(homeSource, /pendingActivationRef\.current = null[\s\S]*openAttentionSession\(target, pending\.sessionID\)/)
assert.doesNotMatch(homeSource, /subscribeAndroidAttentionActivation[\s\S]*loadMessages/)
