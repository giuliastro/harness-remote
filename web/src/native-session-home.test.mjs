import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { needsRailLifecycleStream } from "./components/native-session-home.tsx"
import { createTranslator } from "./i18n.ts"
import { federatedSessionBucket } from "./native-session-federation.ts"
import { agentLoadAfterRead, sessionPresentation, appendCursorPage, compareProjectGroups, firstMatchingOlderPage, projectGroups, reconcileStableSessionRecords, refreshCursorPage, sameCursorPageLineage } from "./components/native-session-home-base.tsx"
import { mergedAttentionSessionCount } from "./components/native-session-home-attention.tsx"
import { canCreateNativeSession } from "./native-session-create.ts"
import { secondarySessionReason } from "./session-library.ts"
import { classifyNativeSessionAttention, sessionNeedsAttention } from "./native-session-attention.ts"

const byID = (record) => record.id
assert.equal(sameCursorPageLineage({ firstPageCursor: "page-2", nextCursor: "page-4" }, { firstPageCursor: "page-2", nextCursor: "page-4" }), true,
  "a refresh with the same first and tail cursors must retain its matching-page probe cache")
assert.equal(sameCursorPageLineage({ firstPageCursor: "page-2", nextCursor: "page-4" }, { firstPageCursor: "page-3", nextCursor: "page-4" }), false,
  "a changed first-page cursor invalidates probe pages from the prior native history")
assert.equal(sameCursorPageLineage({ firstPageCursor: "page-2", nextCursor: "page-4" }, { firstPageCursor: "page-2", nextCursor: "page-5" }), false,
  "a changed tail cursor invalidates probe pages from the prior native history")
const probedOlderPages = [
  { records: [{ id: "status-miss", status: "idle", project: "a" }] },
  { records: [{ id: "query-miss", status: "completed", project: "b" }] },
  { records: [{ id: "matching-older", status: "completed", project: "a" }] }
]
assert.equal(firstMatchingOlderPage(probedOlderPages, (record) => record.status === "completed" && record.project === "a"), 2,
  "filtered pagination must skip cached older pages until the first page containing a matching Session")
assert.equal(firstMatchingOlderPage(probedOlderPages.slice(0, 2), (record) => record.status === "failed"), -1,
  "filtered pagination must stay hidden when every discovered older page misses the active filter")

let cursorPage = refreshCursorPage(undefined, [
  { id: "recent-1", title: "Recent one" },
  { id: "recent-2", title: "Recent two" }
], "page-2", byID)
assert.deepEqual(cursorPage, {
  records: [
    { id: "recent-1", title: "Recent one" },
    { id: "recent-2", title: "Recent two" }
  ],
  firstPageCursor: "page-2",
  nextCursor: "page-2",
  loadedOlder: false
})

cursorPage = appendCursorPage(cursorPage, [
  { id: "older-1", title: "Older" },
  { id: "recent-2", title: "Updated at the page boundary" }
], "page-3", byID)
assert.equal(cursorPage.loadedOlder, true)
assert.equal(cursorPage.nextCursor, "page-3")
assert.equal(cursorPage.records.find((record) => record.id === "recent-2").title, "Updated at the page boundary")

cursorPage = refreshCursorPage(cursorPage, [
  { id: "newest", title: "Newest" },
  { id: "recent-1", title: "Fresh status/title" }
], "new-page-2", byID)
assert.deepEqual(new Set(cursorPage.records.map(byID)), new Set(["newest", "recent-1", "recent-2", "older-1"]))
assert.equal(cursorPage.records.find((record) => record.id === "recent-1").title, "Fresh status/title")
assert.equal(cursorPage.firstPageCursor, "new-page-2", "a failed old tail can restart from the latest first-page cursor")
assert.equal(cursorPage.nextCursor, "page-3", "a recurring refresh must not silently jump an in-progress older-page chain")

const replacementPage = refreshCursorPage({
  records: [{ id: "stale", title: "Stale" }],
  firstPageCursor: "old",
  nextCursor: "old",
  loadedOlder: false
}, [{ id: "current", title: "Current" }], undefined, byID)
assert.deepEqual(replacementPage.records.map(byID), ["current"], "the native page cache remains exact before manual pagination; visual stability belongs to the rail reconciliation layer")

function stableItem(backend, id, updated, status = "idle", directory = "/repo") {
  return {
    machine: { id: "machine-1", name: "Machine", config: {} },
    machineID: "daemon-1",
    record: {
      key: `${backend}:${id}`,
      agentId: backend,
      agentLabel: backend,
      backend,
      transport: backend === "opencode" ? "http" : "acp",
      abortSupported: true,
      modelsSupported: true,
      renameSupported: true,
      deleteSupported: true,
      session: {
        id,
        title: id,
        directory,
        time: { created: updated - 100, updated }
      },
      status: { type: status }
    }
  }
}

const stableKeys = (records) => records.map((entry) => entry.record.session.id)

const workspaceItem = (backend, id, updated, directory, kind, root, machineID = "daemon-1") => {
  const item = stableItem(backend, id, updated, "idle", directory)
  item.machine = { ...item.machine, id: machineID }
  item.machineID = machineID
  item.record.session.projectDirectory = { kind, root }
  return item
}
const mainPath = "C:/Software/Harness"
// A linked worktree is a real checkout the user chose, not a helper workspace. Only the paths
// Harness Remote generates for tasks (".worktrees/...", ".claude/worktrees/...") stay secondary.
assert.equal(secondarySessionReason({
  directory: "C:/Software/Harness-feature",
  projectDirectory: { kind: "worktree", root: mainPath }
}), undefined, "a user-created git worktree must remain a first-class Project")
assert.equal(secondarySessionReason({
  directory: "C:/Software/Harness/.worktrees/task",
  projectDirectory: { kind: "worktree", root: mainPath }
}), "worktree", "a generated worktree remains a secondary Session")
assert.equal(secondarySessionReason({
  directory: "C:/Software/Harness/.claude/worktrees/task"
}), "worktree", "legacy discovery without projectDirectory still recognises generated workspaces")
assert.equal(secondarySessionReason({ directory: "C:/Software/Harness-feature" }), undefined,
  "legacy discovery without projectDirectory keeps a real checkout first-class")
const mainItems = [
  workspaceItem("deepseek", "deepseek-old", 400, mainPath, "git", mainPath),
  workspaceItem("pi", "pi-later", 800, "C:/Software/Harness/src", "git", "c:/software/harness"),
  workspaceItem("omp", "omp-undated", 0, mainPath, "git", mainPath),
  workspaceItem("opencode", "opencode", 600, mainPath, "git", mainPath)
]
const helper = workspaceItem("opencode", "helper", 950, mainPath, "git", mainPath)
helper.record.session.parentID = "opencode"
const library = projectGroups([
  ...mainItems,
  helper,
  // Recently used linked worktree: must join its Project and be eligible for Recent.
  workspaceItem("codex", "linked", 1_200, "C:/Software/Harness-feature", "worktree", mainPath),
  // Generated task workspace: stays in "Other sessions".
  workspaceItem("codex", "generated", 1_250, "C:/Software/Harness/.worktrees/task", "worktree", mainPath),
  workspaceItem("claude", "gone", 1_300, "C:/Software/gone", "missing"),
  workspaceItem("claude", "temporary", 1_400, "C:/Temp/sandbox", "temporary"),
  workspaceItem("pi", "notes", 1_100, "C:/Notes", "directory"),
  workspaceItem("pi", "other-machine", 1_000, mainPath, "git", mainPath, "daemon-2")
], "Other sessions")
const ranked = library.filter((group) => group.machine.id === "daemon-1")
  .sort((left, right) => compareProjectGroups(left, right, new Set()))
// Recency alone orders unpinned Projects: a git checkout does not outrank a folder used later.
assert.deepEqual(ranked.map((group) => group.name), ["Harness", "Notes", "Other sessions"])
assert.equal(ranked[0].secondary, false, "a linked worktree joins its Project instead of Other sessions")
assert.equal(ranked[2].secondary, true)
assert.deepEqual(stableKeys(ranked[0].sessions), ["linked", "pi-later", "opencode", "deepseek-old", "omp-undated"])
assert.deepEqual(stableKeys(ranked[2].sessions), ["temporary", "gone", "generated", "helper"])
assert.notEqual(library.find((group) => group.machine.id === "daemon-2").pinKey, ranked[1].pinKey)
const pin = new Set([ranked[1].pinKey])
assert.deepEqual(ranked.sort((left, right) => compareProjectGroups(left, right, pin)).map((group) => group.name), ["Notes", "Harness", "Other sessions"])
mainItems[0].record.session.time.updated = 900
assert.deepEqual(stableKeys(projectGroups(mainItems, "Other sessions")[0].sessions), ["deepseek-old", "pi-later", "opencode", "omp-undated"])

for (const backend of ["opencode", "codex", "claude", "omp", "pi"]) {
  let rail = reconcileStableSessionRecords([], [
    stableItem(backend, "older", 100),
    stableItem(backend, "middle", 200),
    stableItem(backend, "recent", 300)
  ])
  assert.deepEqual(stableKeys(rail), ["recent", "middle", "older"], `${backend}: first render may use native recency`)

  rail = reconcileStableSessionRecords(rail, [
    stableItem(backend, "older", 900, "busy"),
    stableItem(backend, "recent", 700, "idle"),
    stableItem(backend, "middle", 800, "done")
  ], { keepMissing: () => true })
  assert.deepEqual(stableKeys(rail), ["recent", "middle", "older"], `${backend}: Working/Done timestamp changes must not move existing rows`)
  assert.equal(rail.find((entry) => entry.record.session.id === "older").record.status.type, "busy", `${backend}: stable layout must still accept fresh live metadata`)

  rail = reconcileStableSessionRecords(rail, [
    stableItem(backend, "recent", 700, "idle")
  ], { keepMissing: () => true })
  assert.deepEqual(stableKeys(rail), ["recent", "middle", "older"], `${backend}: a transient first-page omission must not make already-visible Sessions disappear`)

  const authoritativeRail = reconcileStableSessionRecords(rail, [
    stableItem(backend, "recent", 700, "idle")
  ])
  assert.deepEqual(stableKeys(authoritativeRail), ["recent"], `${backend}: an explicit authoritative refresh must prune Sessions absent from a successful native read`)

  rail = reconcileStableSessionRecords(rail, [
    stableItem(backend, "older", 950, "done"),
    stableItem(backend, "middle", 800, "done"),
    stableItem(backend, "recent", 700, "idle")
  ], { keepMissing: () => true })
  assert.deepEqual(stableKeys(rail), ["recent", "middle", "older"], `${backend}: completion must update in place rather than teleport the row`)
  assert.equal(rail.find((entry) => entry.record.session.id === "older").record.status.type, "done", `${backend}: terminal state must reconcile onto the retained row`)

  rail = reconcileStableSessionRecords(rail, [
    stableItem(backend, "new", 1_000),
    stableItem(backend, "older", 950, "done"),
    stableItem(backend, "middle", 800, "done"),
    stableItem(backend, "recent", 700, "idle")
  ], { keepMissing: () => true })
  assert.deepEqual(stableKeys(rail), ["new", "recent", "middle", "older"], `${backend}: a genuinely new Session may enter at the top without reordering existing rows`)

  rail = reconcileStableSessionRecords(rail, [
    ...rail,
    stableItem(backend, "very-old", 10)
  ], { keepMissing: () => true, newPosition: "back" })
  assert.deepEqual(stableKeys(rail), ["new", "recent", "middle", "older", "very-old"], `${backend}: Load older must append rather than disturb the visible list`)

  const deletedKey = `daemon-1:${backend}:middle`
  rail = reconcileStableSessionRecords(rail, rail.filter((entry) => entry.record.session.id !== "middle"), {
    deletedKeys: new Set([deletedKey]),
    keepMissing: () => true
  })
  assert.equal(stableKeys(rail).includes("middle"), false, `${backend}: an explicit delete must beat stable-layout retention immediately`)
}

let projectStableRail = reconcileStableSessionRecords([], [
  stableItem("codex", "project-a", 300, "idle", "/repo-a"),
  stableItem("codex", "project-b", 200, "idle", "/repo-b")
])
projectStableRail = reconcileStableSessionRecords(projectStableRail, [
  stableItem("codex", "project-b-new", 400, "idle", "/repo-b"),
  stableItem("codex", "project-a", 300, "idle", "/repo-a"),
  stableItem("codex", "project-b", 200, "idle", "/repo-b")
], { keepMissing: () => true })
assert.deepEqual(
  stableKeys(projectStableRail),
  ["project-a", "project-b-new", "project-b"],
  "new activity in an existing Project must enter at that Project's front without moving the Project itself"
)

for (const [backend, transport] of [
  ["opencode", "http"],
  ["omp", "acp"],
  ["pi", "acp"],
  ["claude", "acp"],
  ["codex", "acp"]
]) {
  assert.equal(canCreateNativeSession({
    id: backend,
    label: backend,
    backend,
    transport,
    managed: true,
    state: "available",
    capabilities: { sessions: true, prompt: true }
  }), true, `${backend} must be available in New Session when its native transport is writable`)
}

assert.equal(canCreateNativeSession({
  id: "claude",
  label: "Claude",
  backend: "claude",
  transport: "acp",
  managed: true,
  state: "unavailable",
  capabilities: { sessions: true, prompt: true }
}), false, "an unavailable harness must not be offered for native create")

const railAgent = (backend, state = "available", capabilities = { sessions: true, prompt: true }) => ({
  id: `${backend}-${state}`,
  label: backend,
  backend,
  transport: backend === "opencode" ? "http" : "acp",
  managed: true,
  state,
  capabilities
})

// The daemon's unscoped stream carries only its primary harness (Codex by launch priority), so an
// OMP turn that ended while another Session was open never reached the rail.
for (const backend of ["opencode", "omp", "pi", "claude", "codex"]) {
  assert.equal(needsRailLifecycleStream(railAgent(backend)), true, `an available ${backend} agent without attention capabilities needs the persistent routed rail stream`)
}
for (const state of ["configured", "unavailable", "starting", "error"]) {
  assert.equal(needsRailLifecycleStream(railAgent("opencode", state)), false, `OpenCode ${state} must not be started just because the Session rail is visible`)
  assert.equal(needsRailLifecycleStream(railAgent("omp", state)), false, `OMP ${state} must not be started just because the Session rail is visible`)
}
assert.equal(needsRailLifecycleStream(railAgent("opencode", "available", { sessions: false, prompt: true })), false, "a harness without native Sessions does not need a Session rail stream")
assert.equal(needsRailLifecycleStream(railAgent("opencode", "available", { sessions: true, prompt: true, questions: true })), false, "question capability already has an Attention-owned routed stream")
assert.equal(needsRailLifecycleStream(railAgent("codex", "available", { sessions: true, prompt: true, permissions: true })), false, "permission capability already has an Attention-owned routed stream")

const permission = {
  id: "permission-1",
  sessionID: "session-1",
  permission: "edit",
  patterns: ["src/**"],
  metadata: {},
  always: []
}
const question = {
  id: "question-1",
  sessionID: "session-1",
  questions: [{ question: "Which option?", header: "Choice", options: [] }]
}

assert.deepEqual(classifyNativeSessionAttention({ status: { type: "working" }, permissions: [permission], questions: [question] }), {
  kind: "authorization",
  requiresUserAction: true,
  failClosed: true,
  reason: "permission"
}, "an explicit harness permission must outrank generic working/question state")
assert.deepEqual(classifyNativeSessionAttention({ questions: [question] }), {
  kind: "recoverable",
  requiresUserAction: true,
  failClosed: true,
  reason: "question"
}, "a harness question needs input but must not be flattened into authorization")
for (const type of ["rejected", "permission-denied", "forbidden", "fail_closed"]) {
  const state = classifyNativeSessionAttention({ status: { type } })
  assert.equal(state.kind, "rejected", `${type} must remain fail-closed rather than looking retryable`)
  assert.equal(state.failClosed, true)
  assert.equal(state.requiresUserAction, false)
}
for (const type of ["error", "failed", "needs-attention", "blocked", "disconnected", "offline"]) {
  assert.equal(classifyNativeSessionAttention({ status: { type } }).kind, "recoverable", `${type} must surface as recoverable attention`)
  assert.equal(sessionNeedsAttention({ status: { type } }), true)
}
for (const type of ["completed", "done", "finished", "succeeded"]) {
  assert.equal(classifyNativeSessionAttention({ status: { type } }).kind, "informational", `${type} is informational rather than a request for action`)
  assert.equal(sessionNeedsAttention({ status: { type } }), false)
}
for (const type of ["working", "waiting", "retry", "busy", "running", "in_progress", "ready", "something-new"]) {
  assert.equal(classifyNativeSessionAttention({ status: { type } }).kind, "none", `${type} must not be promoted into attention without evidence`)
}

assert.equal(mergedAttentionSessionCount(
  new Set(["machine:agent:one", "machine:agent:two"]),
  new Set(["machine:agent:two", "machine:agent:three"])
), 3, "the nav attention count must be a Session-identity union rather than double-counting Inbox overlap")

const source = readFileSync(new URL("./components/native-session-home-base.tsx", import.meta.url), "utf8")
const wrapperSource = readFileSync(new URL("./components/native-session-home.tsx", import.meta.url), "utf8")
assert.match(wrapperSource, /lifecycleRevision=\{liveRevision\}/, "validated lifecycle edges must reach the federated read without restoring volatile source identity")
assert.match(source, /\[revision, refreshToken, authoritativeRefreshToken, lifecycleRevision, discoveryReady, discoverySignature, endpointSignature, deletedKeys\]/, "lifecycle edges must trigger one index read while adapter process/PID changes stay out of the effect keys")
assert.match(source, /presentationOverrides/, "live detail status must survive selecting another Session")
assert.match(source, /\{ \.\.\.current, \[selectedKey\]: selectedState \}/, "the status bridge must be keyed by native Session identity")
assert.match(source, /reconcileStableSessionRecords\(current, freshRecords/, "native refreshes must reconcile into stable visual positions instead of replacing the rail order")
assert.match(source, /keepMissing: \(item\)/, "already-visible Sessions must survive transient native-index omissions while their source still exists")
assert.match(source, /newPosition: "back"/, "explicit older-page loading must append new rows instead of reordering the rail")
assert.doesNotMatch(source, /selectedActivityAnchor/, "layout stability must not be a selected-row-only timestamp workaround")
assert.doesNotMatch(source, /\[expandedProjects, selectedKey, selectedState\]/, "Working/Done changes must not force the selected row to scroll again")
assert.match(source, /presentationOverrides\[targetKey\]/, "non-selected rows must retain their last observed live state until discovery reconciles them")
assert.match(source, /attentionSessionKeys\?\.has\(targetKey\)[\s\S]*return "attention"/, "structured pending requests must override stale discovery state in the federated rail")
assert.match(source, /onAttentionKeysChange\?\.\(attentionKeys\)/, "the rail must expose attention identities so global counts can be deduplicated")
assert.match(source, /createMachineID/, "native Session creation must have an explicit machine selection independent of the list filter")
assert.match(source, /createMachines\.map/, "the create panel must render the available machine choices")
assert.match(source, /setExpandedProjects/, "a selected Session below the compact preview must be made visible")
assert.match(source, /scrollIntoView\(\{ block: "nearest"/, "the selected Session must be kept in the visible list viewport")
assert.match(source, /nextFinishedKeys\(finished, previous, current\)/, "Working to Ready must mark the Session until it is clicked")
assert.match(source, /projectFederatedSession\(\{[\s\S]*?\}, liveStateForItem\(item\), unseenKeys\.has\(recordKey\(item\)\)\)/, "an unopened Ready result must be projected into the Attention bucket")
assert.match(source, /onUnseenReadyCountChange\?\.\(visibleUnseenOnlyCount\)/, "the published unseen count must exclude hidden Sessions and those Attention already counts")
assert.match(source, /countVisibleFinishedKeys\(\s*unseenKeysOutsideAttention\(unseenKeys, attentionKeys\),\s*new Set\(\[\.\.\.putAwayKeys, \.\.\.\(showHidden \? \[\] : hiddenKeys\)\]\),\s*false\s*\)/, "hidden finished Sessions must stay marked internally but leave the published count until shown again")
assert.doesNotMatch(source, /onUnseenReadyCountChange\?\.\(unseenKeys\.size\)/, "the raw unseen set must not be published while hide rules can remove Sessions from the list")
assert.match(source, /clearFinished\(targetKey\)\s+open\(item\)/, "clicking a finished Session must clear its mark")
assert.match(source, /\["pointerdown", "pointermove", "keydown", "wheel", "touchstart"\][\s\S]*document\.visibilityState === "visible"\) clearFinished\(selectedKey\)/, "the open Session's mark must clear at the user's next interaction with a visible page")
assert.match(source, /snapshot && state === "online" && !error/, "a reconnect-grace machine must not remain writable just because its last snapshot is cached")
assert.match(source, /disabled=\{!loaded \|\| createMachines\.length === 0\}/, "New Session must stay disabled until Session and Project bootstrap has settled")
assert.match(source, /if \(!loaded \|\| createMachines\.length === 0\) return/, "the create handler must enforce the same bootstrap gate as the button")
assert.doesNotMatch(source, /t\("sf\.findingSessions"\)/, "the central workspace status, not the rail, must own the startup explanation")
assert.doesNotMatch(source, /t\("sf\.loadingSessions"\)/, "machine cards must not repeat the central Session-loading status")
assert.doesNotMatch(source, /!loaded \? <LoadingIcon size=\{15\} \/>/, "New Session keeps its stable label while bootstrap disables it")
assert.doesNotMatch(source, /\{!loaded && loading \? <div className="hr-native-home-empty">/, "the rail must not render a second loading panel")
assert.match(source, /selectReadyNativeSessionSources\(sources\)/, "Session discovery must use per-machine probe readiness")
assert.match(source, /Promise\.all\(readySources\.map/, "Session discovery must start for the settled machines without waiting for loading siblings")
assert.match(source, /if \(!discoveryReady\) \{[\s\S]*setLoading\(true\)[\s\S]*return/, "the rail must remain explicitly loading until machine discovery can produce real Session results")
assert.match(source, /discoverAgentNativeSessionPageSkippingEmpty\(machine\.config, agent\)/, "recurring discovery must stop at the first populated native Session page")
assert.match(source, /result\.pages\.some\(\(entry\) => entry\.page === null && !entry\.launchFailure\)[\s\S]*3_000 \* discoveryRetry\.current\.attempt/, "a cold adapter that misses the discovery budget must be retried briefly instead of staying at zero until the periodic refresh")
assert.match(source, /launchFailure: nativeSessionLaunchFailure\(error\)/, "a harness read must keep the reason it failed")
assert.match(source, /const error = read\.launchFailure \?\? \(read\.retriesSpent \? read\.errorMessage : null\)\s*if \(error\) return \{ state: "failed", error \}/, "a harness the daemon cannot launch, or that keeps failing after the quick retries, must show its error instead of retrying for ever")
assert.match(source, /return read\.errorMessage \? AGENT_RETRYING : AGENT_LOADING/, "a harness that only missed the discovery budget is still starting and must not read as retrying")
assert.match(source, /t\(load\.state === "failed" \? "sf\.harnessFailedState" : "sf\.harnessLoadingState"\)/, "while a harness is still being started, including quick retries, the connection box must read Starting")
assert.doesNotMatch(source, /sf\.harnessRetryingState/, "Retrying must not be shown next to a harness that is still being started")
assert.match(source, /sf\.harnessFailedState[\s\S]*<code>\{load\.error\}<\/code>/, "the harness connection box must show the launch error")
assert.match(source, /machine\.config\.username,[\s\S]*machine\.config\.password/, "a corrected machine credential must invalidate the Session index")
assert.match(source, /onRefreshCompleteRef\.current\?\.\(refreshToken\)/, "a requested Session refresh must settle only after its index read completes")
assert.doesNotMatch(source, /discoverMachineNativeSessions/, "the recurring rail must not eagerly flatten every Session page")
assert.match(source, /entry\.nextCursor[\s\S]*loadOlderSessions/, "older native Session pages must require an explicit user action")
assert.match(source, /while \(cursor && !cancelled\)[\s\S]*records\.some\(matchesActiveFilters\)/, "active filters must scan later pages only until a matching older Session is cached")
assert.match(source, /firstMatchingOlderPage\(entry\.olderProbePages \|\| \[\], matchesActiveFilters\)/, "the load-older button must require a cached older page that matches every active filter")
assert.match(source, /page: await discoverAgentNativeSessionPageSkippingEmpty\(machine.config, agent\)/, "first discovery must traverse empty pages within its budget")
assert.match(source, /const page = await discoverAgentNativeSessionPageSkippingEmpty\(entry.machine.config, entry.agent, cursor\)/, "manual continuation must also traverse empty pages")
assert.doesNotMatch(source, /hasOlderSessions =[^\n]*sessionCount > 0/, "an unscanned tail must remain reachable even when no Sessions have been found yet")
assert.match(source, /refreshCursorPage\(authoritativeRefresh \? undefined : existing, firstRecords, page\.nextCursor/, "automatic first-page refreshes must preserve the manual pagination tail while explicit Refresh rebuilds native truth")
assert.match(source, /authoritativeRefreshToken !== authoritativeRefreshApplied\.current/, "only an explicit Refresh token may switch the rail into authoritative pruning")
assert.match(source, /agent\.processID/, "adapter restarts must invalidate connection-bound ACP cursors")
assert.match(source, /pageCacheSignature\.current !== machineSignature/, "the page cache must still follow agent processes because ACP cursors are connection-bound")
assert.match(source, /const loaded = discoveryReady && loadedSignature === endpointSignature/, "an agent starting, exiting or restarting must not send the rail and workspace back to first-load")
assert.doesNotMatch(source, /setLoadedSignature\(machineSignature\)/, "the first-load gate must be keyed by machine endpoints, not by volatile agent lifecycle")

const inboxSource = readFileSync(new URL("./components/native-session-home-attention.tsx", import.meta.url), "utf8")
assert.match(inboxSource, /loadNativeSessionAttentionIndex/, "the global Inbox must use the capability-driven pending-request index")
assert.match(inboxSource, /startNativeSessionAttentionLiveRefresh/, "the global Inbox must use its dedicated attention event path")
assert.match(inboxSource, /!result\.complete && previous[\s\S]*items: previous\.index\.items/, "a partial refresh must fail closed and preserve known pending attention")
assert.match(inboxSource, /openAttentionSession[\s\S]*discoverAgentNativeSessionPage/, "native history lookup must happen only when a user opens an Inbox item or notification")
assert.match(inboxSource, /attentionSessionKeys=\{inboxSessionKeys\}/, "the Inbox must feed pending Session identities into the existing federated filter instead of starting a second discovery path")
assert.match(inboxSource, /mergedAttentionSessionCount\(baseAttentionKeys, inboxSessionKeys\)/, "mobile nav attention must union native and Inbox identities")
assert.match(inboxSource, /Authorization required/, "global permissions must remain visibly distinct from generic attention")
assert.doesNotMatch(inboxSource, /startTaskDeskSessionLiveRefresh|loadMessagePage|continueConversation|stopConversation/, "global attention must stay outside transcript and Session writer paths")

const attentionSource = readFileSync(new URL("./components/work-thread-attention.tsx", import.meta.url), "utf8")
assert.match(attentionSource, /classifyNativeSessionAttention/, "the detail surface must use the shared attention state model")
assert.match(attentionSource, /Authorization required/, "permissions must be visibly distinct from generic input")
assert.match(attentionSource, /blocked until you allow or deny/, "authorization UI must explain that the agent remains blocked")
assert.match(attentionSource, /If you do nothing, this request remains blocked/, "authorization UI must state the consequence of no response")

{
  const en = createTranslator("en")
  const it = createTranslator("it")
  const listening = { status: { type: "listening", background: 2, source: "claude-journal" } }
  assert.deepEqual(sessionPresentation(listening, en), { state: "working", label: "Listening · 2 in background" }, "a listening Session is active, never Ready")
  assert.equal(sessionPresentation(listening, it).label, "In ascolto · 2 in background")
  assert.equal(federatedSessionBucket(listening.status), "active", "listening counts as live for the Live filter and sorting")
  const quiet = { status: { type: "busy", quietSince: Date.now() - 20 * 60_000 } }
  assert.deepEqual(sessionPresentation(quiet, en), { state: "working", label: "Working · quiet 20 min" })
  assert.equal(sessionPresentation(quiet, it).label, "In corso · fermo da 20 min")
  assert.equal(sessionPresentation({ status: { type: "busy" } }, en).label, "Working", "a busy Session without quietSince keeps the plain label")
}

// A harness that already answered stays quiet on a slow or transiently failing read. MiMo's listing
// can exceed the per-harness budget, and any adapter restart cleared the page cache, so harnesses
// kept flashing "Starting…" again in the desktop app.
{
  const read = (fields) => agentLoadAfterRead({ answered: false, page: false, launchFailure: null, errorMessage: null, retriesSpent: false, ...fields })
  assert.equal(read({ page: true }), null, "an answer clears the box")
  assert.deepEqual(read({}), { state: "loading" }, "a harness that never answered and timed out is still starting")
  assert.deepEqual(read({ errorMessage: "boom" }), { state: "retrying" })
  assert.equal(read({ answered: true }), null, "a slow read of a harness that answered before does not bring Starting back")
  assert.equal(read({ answered: true, errorMessage: "boom" }), null, "nor does an error the quick retries may still clear")
  assert.deepEqual(read({ answered: true, errorMessage: "boom", retriesSpent: true }), { state: "failed", error: "boom" }, "a lasting error is shown")
  assert.deepEqual(read({ answered: true, launchFailure: "spawn mimo ENOENT" }), { state: "failed", error: "spawn mimo ENOENT" }, "a launch failure is shown")
  assert.match(source, /else if \(!answeredScopes\.current\.scopes\.has\(scope\)\) next\[scope\] = AGENT_LOADING/, "the indicator follows answered harnesses, not the page cache an adapter restart clears")
}

// The rail keeps two rows of chrome: the status tabs are the header, then search + filters + New
// Session. The filter panel and the New Session popover float over the list instead of pushing it
// down, and a single machine spends no section header above its Sessions.
{
  const scrollAt = source.indexOf('className="hr-native-home-scroll"')
  assert.ok(source.indexOf('className="hr-native-session-filters"') < source.indexOf('className="hr-native-session-search"'), "status tabs must head the rail above the search row")
  assert.match(source, /hr-native-filter-panel/, "the rail must offer a filter panel")
  assert.match(source, /hr-native-filter-chips/, "active filters must stay visible as chips")
  assert.ok(source.indexOf("hr-native-filter-panel") < scrollAt, "the filter panel must live in the fixed header, not the scrolling list")
  assert.ok(source.indexOf('className="hr-native-create-panel"') < scrollAt, "New Session must float over the list instead of pushing it down")
  assert.match(source, /hideMachineHeading/, "one machine must not spend a section header above its Sessions")
  assert.match(source, /const railConnecting = !loaded \|\| machineGroups\.some/, "the connection phase must hide the stranded New Session button")
  assert.match(source, /\{showNewSession \? \(/, "the rail toolbar must wait until a harness can create a Session")
}

// Search is a flat result list; the harness filter is a multi-select; the rail has shortcuts.
{
  assert.match(source, /const searchResults = useMemo/, "search must flatten the matches")
  assert.match(source, /renderSessionRow\(item, group, true\)/, "the flat search list must reuse the row renderer with Project context")
  assert.match(source, /hr-native-search-results/, "the rail must render a flat results header")
  assert.match(source, /aria-keyshortcuts="Control\+F Meta\+F \/"/, "the search must advertise its shortcut")
  assert.match(source, /toggleAgentFilter\(backendFilterValue/, "harness filters must toggle as a multi-select")
  const workbenchCss = readFileSync(new URL("./session-first-workbench.css", import.meta.url), "utf8")
  assert.match(workbenchCss, /\.hr-native-session-search input:focus-visible \{[^}]*box-shadow: none !important/, "the inner search input must not draw its own focus ring")
}

console.log("native Session Home library, stable rail lifecycle, create parity, attention semantics and selection UX tests passed")
