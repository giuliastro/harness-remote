import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import test from "node:test"

const chat = readFileSync(new URL("./components/work-thread-conversation.tsx", import.meta.url), "utf8")
const picker = readFileSync(new URL("./components/model-picker.tsx", import.meta.url), "utf8")
const observer = readFileSync(new URL("./components/native-session-observer.tsx", import.meta.url), "utf8")

test("the shared Session chat signature is not recomputed on every keystroke", () => {
  assert.match(chat, /const conversationSignature = useMemo\(\(\) => runtimeSignature\(conversation\), \[conversation\]\)/)
  assert.doesNotMatch(chat, /^\s*const conversationSignature = runtimeSignature\(conversation\)\s*$/m)
})

test("the Session composer draft is persisted on a debounce, not on every keystroke", () => {
  assert.match(chat, /const DRAFT_PERSIST_DEBOUNCE_MS = \d+/)
  assert.match(chat, /window\.setTimeout\(\(\) => persistDraft\(draftStorageKey, draftRef\.current\), DRAFT_PERSIST_DEBOUNCE_MS\)/)
  assert.match(chat, /useEffect\(\(\) => \(\) => persistDraft\(draftStorageKey, draftRef\.current\)/)
  assert.doesNotMatch(chat, /if \(draft\) localStorage\.setItem\(draftStorageKey, draft\)/)
})

test("a private-mode storage failure cannot break Session typing", () => {
  const persist = chat.match(/const persistDraft = useCallback[\s\S]*?\n  \}, \[\]\)/)?.[0] || ""
  assert.match(persist, /try \{/)
  assert.match(persist, /\} catch \{/)
})

test("the working clock only ticks while a turn is running", () => {
  // The toolbar has no clock of its own; the live row does, and it is mounted only during a turn.
  assert.doesNotMatch(chat, /setInterval\(tick/)
  const activity = readFileSync(new URL("./components/activity-timeline.tsx", import.meta.url), "utf8")
  assert.match(activity, /if \(!running \|\| !since\) return/)
  assert.match(readFileSync(new URL("./components/taskdesk-message-content.tsx", import.meta.url), "utf8"), /\{liveAssistant \? <LiveRow/)
})

test("an empty model catalog is a resolved native Session state, not a dead disabled control", () => {
  assert.match(picker, /const empty = !loading && models\.length === 0/)
  // Empty catalogs can retain a known native model; rendered fallback cases have behavioral
  // coverage in model-picker-current-model.test.mjs.
  assert.match(picker, /Chosen by the coding agent/)
  assert.doesNotMatch(picker, /disabled=\{disabled \|\| loading \|\| models\.length === 0\}/)
  assert.match(observer, /deferModelFallback/)
})

test("a model catalog failure keeps history readable but native mutations gated", () => {
  assert.match(chat, /const \[modelError, setModelError\] = useState<string \| null>\(null\)/)
  assert.match(chat, /setModelError\(reason instanceof Error \? reason\.message : String\(reason\)\)/)
  assert.match(chat, /tdw-field-note/)
  assert.match(chat, /Model catalog unavailable\. Sending is paused until a model can be verified\./)
  assert.match(chat, /modelBootstrapBlocked/)
  assert.match(chat, /composerDisabled=\{!interactionEnabled \|\| modelBootstrapBlocked\}/)
  assert.match(chat, /unavailableHint=\{modelError \|\| undefined\}/)
  assert.match(chat, /const presentedTimeline = useMemo/)
  assert.match(chat, /messages=\{presentedTimeline\}/)
  assert.equal(existsSync(new URL("./components/conversation-workspace.tsx", import.meta.url)), false)
})
