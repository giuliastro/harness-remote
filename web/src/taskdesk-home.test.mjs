import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import test from "node:test"

const read = (name) => readFileSync(new URL(name, import.meta.url), "utf8")

test("Harness Remote boots directly into the Session-first control plane", () => {
  const main = read("./main.tsx")
  const machineStorage = read("./workspaceMachines.ts")
  const standalone = read("./components/standalone-universal-workspace.tsx")

  assert.match(main, /function HarnessRemoteBoundary\(\)/)
  assert.match(main, /loadWorkspaceMachines/)
  assert.doesNotMatch(main, /<App key=/)
  assert.doesNotMatch(main, /ConnectServerWizard/)
  assert.match(machineStorage, /harness-remote\.workspace\.machines\.v1/)
  assert.match(standalone, /<NativeSessionsWorkspace/)
  assert.match(standalone, /<NativeSessionHome/)
  assert.match(standalone, /<NativeSessionObserver/)
  assert.doesNotMatch(standalone, /ConversationWorkspace/)
  assert.doesNotMatch(standalone, /TaskDeskWorkspace/)
  assert.doesNotMatch(standalone, /legacyView/)
  assert.doesNotMatch(standalone, />Conversations</)
})

test("the removed Conversation-first product UI stays deleted", () => {
  assert.equal(existsSync(new URL("./components/conversation-workspace.tsx", import.meta.url)), false)
  assert.equal(existsSync(new URL("./components/conversation-detail.tsx", import.meta.url)), false)
  assert.equal(existsSync(new URL("./v3-conversation-detail.test.mjs", import.meta.url)), false)

  const standalone = read("./components/standalone-universal-workspace.tsx")
  assert.doesNotMatch(standalone, /New conversation/i)
  assert.doesNotMatch(standalone, /Conversation filters/i)
  assert.doesNotMatch(standalone, /ConversationSettingsModal/)
})

test("primary product surface is Machine -> Project -> native Session", () => {
  const shell = read("./components/standalone-universal-workspace.tsx")
  const publicHome = read("./components/native-session-home.tsx")
  const home = read("./components/native-session-home-base.tsx")
  const attentionHome = read("./components/native-session-home-attention.tsx")
  const observer = read("./components/native-session-observer.tsx")
  const sharedChat = read("./components/work-thread-conversation.tsx")

  assert.match(shell, /const \[runtimes, setRuntimes\]/)
  assert.match(shell, /state: "loading" \| "online" \| "offline"/)
  assert.match(shell, /<NativeSessionHome[\s\S]*sources=\{runtimes\}/)
  assert.match(shell, /const requestRefresh = useCallback\([\s\S]*setRevision[\s\S]*setAuthoritativeListRevision[\s\S]*setListRevision/, 'explicit refresh must re-read machines and mark the native Session pass authoritative')
  assert.match(shell, /authoritativeRefreshToken=\{authoritativeListRevision\}/, 'only the explicit refresh token may prune externally deleted Sessions')
  assert.match(shell, /onRefreshComplete=\{completeSessionRefresh\}/, 'the top bar must remain busy until its requested Session refresh settles')
  assert.match(shell, /<NativeSessionObserver/)
  assert.match(publicHome, /native-session-home-attention/, 'the public Session rail must compose the global Attention Inbox')
  assert.match(home, /hr-native-machine-group/)
  assert.match(home, /hr-native-project-group/)
  assert.match(home, /hr-native-session-row/)
  assert.match(home, /projectGroups\(shownRecords, secondaryLabel\)/)
  assert.match(attentionHome, /<NativeSessionHomeBase/, 'the Inbox must wrap rather than replace the mature Session browser')
  assert.match(attentionHome, /Authorization required/, 'permissions must be globally visible as authorization, not generic attention')
  assert.match(observer, /<WorkThreadConversation/)
  assert.match(sharedChat, /buildConversationTimeline/)
  assert.match(sharedChat, /<TaskDeskConversation/)
})

test("Session-first workspace keeps machines projects harness filters models and settings", () => {
  const standalone = read("./components/standalone-universal-workspace.tsx")
  const home = read("./components/native-session-home-base.tsx")
  const observer = read("./components/native-session-observer.tsx")

  assert.match(standalone, /MachineManager/)
  assert.match(standalone, /discoverMachine/)
  assert.match(standalone, /persistThemePreference/)
  assert.match(standalone, /persistLanguage/)
  assert.match(home, /machineFilter/)
  assert.match(home, /agentFilter/)
  // The shared harness select still filters by agent id; a Mahurley logo filters by backend
  // (`backend:<name>`) so the same backend on two machines with different agent ids stays visible.
  assert.match(home, /choices\.set\(item\.record\.agentId/, 'the shared harness select keeps one entry per agent id')
  assert.match(home, /for \(const \{ machine, snapshot \} of sources\)[\s\S]*snapshot\?\.agents \?\? \[\][\s\S]*count: 0/, 'the harness select includes catalog agents with zero Sessions')
  assert.match(home, /machineFilter && machine\.id !== machineFilter/, 'the harness catalog follows the selected machine')
  assert.match(home, /matchesAgentFilter\(agentFilter, item\.record\.agentId, item\.record\.backend\)/, 'Session filtering accepts an agent id or a backend filter')
  assert.match(home, /matchesAgentFilter\(agentFilter, entry\.agent\.id, entry\.agent\.backend\)/, 'older-page targets follow the same filter')
  assert.match(home, /setAgentFilter\(selected \? "" : backendFilterValue\(agent\.backend\)\)/, 'a logo filters by backend across machines')
  assert.match(home, /!isBackendFilter\(agentFilter\) && !agentChoices\.some/, 'a backend filter is not reset by a machine-only scope change')
  assert.match(home, /nativeCreateAgents\(snapshot: MachineSnapshot\): MachineAgentHost\[\] \{[\s\S]*agent\.transport === "acp" \|\| agent\.transport === "http"/, 'New Session retains supported installed harnesses for visibility')
  assert.match(home, /disabled=\{creating \|\| !canCreateNativeSession\(agent\)\}/, 'unavailable New Session harness controls are disabled')
  assert.match(home, /agent\.state === "unavailable" \? ` · \$\{t\("detail\.unavailable"\)\}`/, 'unavailable harnesses use the existing localized status label')
  assert.match(home, /createNativeSessionTarget/)
  assert.match(home, /New Session|sf\.newSession/)
  assert.match(observer, /NATIVE_SESSION_MODEL_SCOPE/)
  assert.match(observer, /deferModelFallback/)
})

test("desktop-owned local machine protects its connection and exposes its project folder settings", () => {
  const standalone = read("./components/standalone-universal-workspace.tsx")

  assert.match(standalone, /isDesktopLocalMachine/)
  assert.match(standalone, /const runtimeOwned = isDesktopLocalMachine\(machine\)/)
  assert.match(standalone, /data-runtime-owned=\{runtimeOwned \|\| undefined\}/)
  assert.match(standalone, /t\("machine\.managedByApp"\)/)
  assert.match(standalone, /data-machine-edit/)
  assert.match(standalone, /<MachineFolderSummary folders=\{machineFolders\[machine\.id\]\}/)
  assert.match(standalone, /<MachineEditor key=\{draft\.id\} machine=\{draft\}/)
  assert.match(standalone, /if \(isDesktopLocalMachine\(machine\)\) return[\s\S]*const remove = \(machine: WorkspaceMachine\) => \{[\s\S]*if \(isDesktopLocalMachine\(machine\)\) return/)
  assert.match(standalone, /\{!runtimeOwned \? \([\s\S]*setConfirmRemoveID\(machine\.id\)[\s\S]*\) : null\}/)
  assert.match(standalone, /state === "offline" \? <button[^>]*data-machine-retry/, 'runtime-owned machines must keep the normal health retry action')
})

test("native Session metadata actions belong to the open Session, not the navigation rail", () => {
  const standalone = read("./components/standalone-universal-workspace.tsx")
  const home = read("./components/native-session-home-base.tsx")
  const actions = read("./components/native-session-actions.tsx")
  const rename = read("./components/native-session-rename.tsx")

  assert.match(standalone, /<NativeSessionActions\s+target=\{selected\}/)
  assert.match(standalone, /onDeleteStarted=\{handleSessionDeleteStarted\}/)
  assert.match(standalone, /onDeleteFailed=\{handleSessionDeleteFailed\}/)
  assert.match(actions, /api\.deleteSession/)
  assert.match(actions, /target\.deleteSupported/)
  // Rename edits the heading the header already shows, so it lives on that heading rather than in a
  // panel that covers it. It still writes through the owning harness, and still only when the
  // harness reports that it can.
  assert.match(standalone, /<NativeSessionTitle target=\{selected\}/)
  assert.match(rename, /api\.renameSession/)
  assert.match(rename, /target\.renameSupported/)
  assert.doesNotMatch(actions, /api\.renameSession/)
  assert.doesNotMatch(home, /api\.renameSession/)
  assert.doesNotMatch(home, /api\.deleteSession/)
})

test("new Session creates a real harness-owned Session in the selected Project", () => {
  const create = read("./native-session-create.ts")

  assert.match(create, /api\.createSession\(config, title\?\.trim\(\) \|\| undefined, undefined, directory\)/)
  assert.match(create, /writerOwned: true/)
  assert.doesNotMatch(create, /createTask/)
  assert.doesNotMatch(create, /createCheckpoint/)
  assert.doesNotMatch(create, /prepareWorktree/)
})

test("Session chat keeps bounded paging live events attention Stop and startup feedback", () => {
  const chat = read("./components/work-thread-conversation.tsx")
  const shared = read("./components/taskdesk-conversation.tsx")
  const parts = read("./conversation-parts.ts")
  const activityCss = read("./activity-timeline.css")
  const activityView = read("./components/activity-timeline.tsx")
  const i18n = read("./i18n.ts")
  const attentionHome = read("./components/native-session-home-attention.tsx")

  assert.match(chat, /INITIAL_PAGE_SIZE = 200/)
  assert.match(chat, /OLDER_PAGE_SIZE = 500/)
  assert.match(chat, /ACTIVE_RECONCILE_MS = 5_000/)
  assert.match(chat, /startTaskDeskSessionLiveRefresh/)
  assert.match(chat, /currentTurnHasAssistantSignal/)
  assert.match(chat, /preparingReply/)
  assert.match(chat, /api\.loadQuestions/)
  assert.match(chat, /api\.loadPermissions/)
  assert.match(chat, /onStop=\{working && interactionEnabled \? stop : undefined\}/)
  assert.match(attentionHome, /loadNativeSessionAttentionIndex/, 'global attention must use the small capability-driven read model')
  assert.match(attentionHome, /startNativeSessionAttentionLiveRefresh/, 'global attention must use a dedicated live controller')
  assert.doesNotMatch(attentionHome, /startTaskDeskSessionLiveRefresh|loadMessagePage|continueConversation|stopConversation/, 'global attention events must not read transcripts or invoke Session writers')
  assert.match(shared, /ThinkingIndicator/)
  assert.match(shared, /sending \|\| \(waiting && showWaitingIndicator\)/)
  assert.match(parts, /if \(forceRunning\) return "running"/)
  assert.doesNotMatch(parts, /state\?\.status === "error"\)\) return "error"/)
  assert.match(activityCss, /\.hr-activity\.is-running/)
  assert.match(activityView, /running \? t\("act\.working"\)/)
  assert.match(i18n, /'act\.working': 'Working'/)
})

test("Session UI preserves stable autoscroll memoized rows and mobile keyboard behavior", () => {
  const source = read("./components/taskdesk-conversation.tsx")
  const mobileCss = read("./taskdesk-mobile-navigation.css")

  assert.match(source, /const MessageBubble = memo/)
  assert.match(source, /NEAR_BOTTOM_PX = 96/)
  assert.match(source, /nearBottomRef\.current = false/)
  assert.match(source, /window\.cancelAnimationFrame\(followFrameRef\.current\)/)
  assert.doesNotMatch(source, /previousHeight/)
  assert.match(source, /\[messages, loading, ready, sending\]/)
  assert.match(source, /window\.requestAnimationFrame/)
  assert.match(mobileCss, /env\(safe-area-inset-bottom/)
})
