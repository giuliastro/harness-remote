import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { TaskDeskConversation } from './components/taskdesk-conversation'
import { LANGUAGE_STORAGE_KEY } from './appPreferences'

// The live line is translated; without a saved language it would follow the machine's locale.
globalThis.localStorage ??= { getItem: (key) => key === LANGUAGE_STORAGE_KEY ? 'en' : null, setItem() {}, removeItem() {} }

function render(overrides = {}) {
  return renderToStaticMarkup(createElement(TaskDeskConversation, {
    messages: [],
    agentLabel: 'OpenCode 2',
    agentBackend: 'opencode2',
    draft: '',
    onDraftChange() {},
    onSend() {},
    ...overrides
  }))
}

// Reopening a busy Session knows its runtime status before its history arrives. Only the history
// loader should appear until we can tell whether the assistant already has a bubble in that turn.
for (const loadingState of [{ loading: true }, { ready: false }]) {
  for (const pendingState of [{ waiting: true }, { sending: true, showWaitingIndicator: false }]) {
    const html = render({ ...loadingState, ...pendingState, starting: true })
    assert.match(html, /Loading conversation/)
    assert.doesNotMatch(html, /uw-message-pending/)
    assert.doesNotMatch(html, /hr-live-row/)
  }
}

const resumed = render({ waiting: true })
assert.match(resumed, /uw-message-pending/)
assert.match(resumed, /<header><strong>OpenCode 2<\/strong><\/header>/, 'the identity row says who, not what')
assert.match(resumed, /role="status">Working…</)

const freshSend = render({ sending: true, showWaitingIndicator: false, starting: true })
assert.match(freshSend, /uw-message-pending/)
assert.match(freshSend, /role="status">Starting…</)

// One turn, one live line - and the composer does not repeat it.
const user = { info: { id: 'u', role: 'user', time: { created: 1 } }, parts: [{ id: 'up', type: 'text', text: 'Hi' }] }
const reply = (parts) => ({ info: { id: 'a', role: 'assistant', time: { created: 2 } }, parts, taskdesk: { active: true } })
const tool = (status) => ({ id: 't', type: 'tool', tool: 'bash', state: { status, input: { command: 'npm test' } } })
const count = (html, pattern) => (html.match(pattern) || []).length
for (const parts of [[], [tool('running')], [tool('completed')], [{ id: 'x', type: 'text', text: 'Answer' }], [{ id: 'r', type: 'reasoning', text: 'Hm', time: { start: 1 } }]]) {
  const html = render({ messages: [user, reply(parts)], waiting: true, showWaitingIndicator: false })
  assert.equal(count(html, /hr-act-spinner/g), 1, 'exactly one thing moves')
  assert.doesNotMatch(html, /is working/)
}
const runningTool = render({ messages: [user, reply([tool('running')])], waiting: true, showWaitingIndicator: false })
assert.equal(count(runningTool, /npm test/g), 1, 'a running command is named once')
assert.doesNotMatch(runningTool, /hr-act-tool-row/, 'and joins the finished work only when it ends')
const asking = render({ messages: [user, reply([tool('running')])], waiting: true, showWaitingIndicator: false, attention: true })
assert.match(asking, /Waiting for your answer/)
assert.doesNotMatch(asking, /hr-act-spinner/, 'nothing spins while the agent waits for the user')

// The summary's time starts where the live clock did: at the prompt, not at the first step.
const finished = render({ messages: [
  { ...user, info: { ...user.info, time: { created: 1_000 } } },
  { info: { id: 'a', role: 'assistant', time: { created: 35_000 } }, parts: [{ ...tool('completed'), state: { status: 'completed', input: { command: 'npm test' }, time: { start: 36_000, end: 63_000 } } }, { id: 'x', type: 'text', text: 'Done.' }] }
] })
assert.match(finished, /Worked for 1m 2s/)
assert.doesNotMatch(finished, /hr-live|hr-act-spinner/)

const hydrated = render({ waiting: true, showWaitingIndicator: false })
assert.doesNotMatch(hydrated, /uw-message-pending/)

// Waiting for the model catalog: the composer is blocked, and it has to say so rather than look idle.
const modelsLoading = render({ composerDisabled: true, composerBusyLabel: 'Loading models…', draft: 'hello' })
assert.match(modelsLoading, /class="uw-composer-shell busy" aria-busy="true"/)
assert.match(modelsLoading, /<div class="uw-composer-busy" id="uw-composer-busy" role="status" aria-live="polite">/)
assert.match(modelsLoading, /<span>Loading models…<\/span>/)
assert.match(modelsLoading, /<textarea[^>]*disabled=""[^>]*aria-disabled="true"[^>]*aria-describedby="uw-composer-busy"/)
assert.doesNotMatch(modelsLoading, /id="uw-composer-hint"/, 'the busy row replaces the footer hint instead of repeating it')
assert.match(modelsLoading, /<button type="button" class="uw-button uw-button-primary" disabled=""/)

const modelsReady = render({ draft: 'hello' })
assert.doesNotMatch(modelsReady, /uw-composer-busy|aria-busy|aria-disabled/)
assert.match(modelsReady, /class="uw-composer-shell"/)
assert.match(modelsReady, /<small id="uw-composer-hint">/)

console.log('conversation history loading and reply indicator rendering passed')
