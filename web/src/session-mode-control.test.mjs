import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { api } from './api.ts'
import { SessionModeList, SessionModeMenu, nextSessionModeState } from './components/session-mode-control.tsx'

const config = { backend: 'claude', host: 'mode-machine.invalid', port: 4097, username: 'harness', password: 'secret' }
const originalFetch = globalThis.fetch
const calls = []
const claudeModes = {
  loaded: true,
  currentModeId: 'default',
  modes: [
    { id: 'default', name: 'Manual', description: 'Always ask before making changes' },
    { id: 'acceptEdits', name: 'Accept edits', description: 'Automatically accept all file edits' },
    { id: 'bypassPermissions', name: 'Bypass permissions', description: 'Accepts all permissions', unrestricted: true }
  ]
}

try {
  globalThis.fetch = async (input, init = {}) => {
    calls.push({ url: new URL(String(input)), init })
    return new Response(JSON.stringify(claudeModes), { status: 200, headers: { 'content-type': 'application/json' } })
  }

  // A background read must never ask the bridge to open the Session; only the picker does.
  await api.loadSessionModes(config, 'ses-1', '/repo with spaces')
  assert.equal(calls[0].url.pathname, '/session/ses-1/mode')
  assert.equal(calls[0].url.searchParams.get('load'), null)
  assert.equal(calls[0].url.searchParams.get('directory'), '/repo with spaces')

  await api.loadSessionModes(config, 'ses-1', '/repo', true)
  assert.equal(calls[1].url.searchParams.get('load'), '1')
  assert.equal(calls[1].url.searchParams.get('directory'), '/repo')

  await api.setSessionMode(config, 'ses-1', 'acceptEdits', '/repo')
  assert.equal(calls[2].url.pathname, '/session/ses-1/mode')
  assert.equal(calls[2].init.method, 'POST')
  assert.deepEqual(JSON.parse(String(calls[2].init.body)), { modeId: 'acceptEdits' })

  await api.setSessionPermissionMode(config, 'ses-1', 'auto', '/repo')
  assert.equal(calls[3].url.pathname, '/session/ses-1/permission')
  assert.equal(calls[3].init.method, 'POST')
  assert.deepEqual(JSON.parse(String(calls[3].init.body)), { modeId: 'auto' })
} finally {
  globalThis.fetch = originalFetch
}

const modes = (state, extra = {}) => ({
  state,
  busy: false,
  error: null,
  current: state?.modes.find((mode) => mode.id === state.currentModeId),
  refresh: async () => {},
  open: async () => {},
  select: async () => true,
  selectPermission: async () => true,
  ...extra
})

// The list shows the harness's own names and descriptions, marks the current one, and flags a
// mode that removes approvals.
const list = renderToStaticMarkup(createElement(SessionModeList, { modes: modes(claudeModes) }))
assert.match(list, /role="radiogroup"/)
assert.equal((list.match(/role="radio"/g) || []).length, 3)
assert.match(list, /aria-checked="true"[^>]*class="tdw-mode-option selected"[\s\S]*Manual/)
assert.match(list, /class="tdw-mode-option unrestricted"[\s\S]*Bypass permissions/)
assert.match(list, /Automatically accept all file edits/)

// A harness with native modes keeps them and adds a second, independent tool-permission choice.
const withPermissions = {
  ...claudeModes,
  permission: {
    currentModeId: 'auto',
    modes: [
      { id: 'ask', name: 'Ask', description: 'Decide each permission request the harness sends' },
      { id: 'auto', name: 'Auto approve', description: "Approve the harness's permission requests automatically", unrestricted: true }
    ]
  }
}
const split = renderToStaticMarkup(createElement(SessionModeList, { modes: modes(withPermissions) }))
assert.equal((split.match(/role="radiogroup"/g) || []).length, 2)
assert.equal((split.match(/role="radio"/g) || []).length, 5)
assert.match(split, /Tool permissions/)
assert.match(split, /aria-checked="true"[^>]*class="tdw-mode-option selected unrestricted"[\s\S]*Auto approve/)

// A harness that advertises no modes says so instead of an empty list, and hides the toolbar control.
const none = { loaded: true, modes: [] }
assert.match(renderToStaticMarkup(createElement(SessionModeList, { modes: modes(none) })), /tdw-mode-note/)
assert.equal(renderToStaticMarkup(createElement(SessionModeMenu, { modes: modes(none) })), '')

// Before the Session is open the toolbar still offers the picker, which is what opens it.
const unknown = renderToStaticMarkup(createElement(SessionModeMenu, { modes: modes({ loaded: false, modes: [] }) }))
assert.match(unknown, /class="tdw-mode-trigger"/)

// While the mode is still being read the control says so and cannot be used: a working "Choose mode"
// that the real mode then replaced seconds later read as a choice that did not stick.
const resolving = renderToStaticMarkup(createElement(SessionModeMenu, { modes: modes(null, { resolving: true }) }))
assert.match(resolving, /class="tdw-mode-trigger"[^>]*disabled=""/)
assert.match(resolving, /aria-busy="true"/)
assert.doesNotMatch(resolving, /Choose mode/)
assert.doesNotMatch(unknown, /disabled=""/, "once the read gave up, the picker opens the Session")

// A read that answers "not loaded" means the bridge does not know right now (a large transcript was
// evicted, the Session is reopening), not that the mode changed. Showing it reset the control to
// "Choose mode" for about a second while the user was typing.
const notKnownNow = { loaded: false, modes: [] }
assert.equal(nextSessionModeState(claudeModes, notKnownNow), claudeModes, 'an unknown answer keeps the last known modes')
assert.equal(nextSessionModeState(null, notKnownNow), notKnownNow, 'with nothing known yet the unknown answer is shown')
const switched = { ...claudeModes, currentModeId: 'acceptEdits' }
assert.equal(nextSessionModeState(claudeModes, switched), switched, 'a real answer always wins')

// One tap switches, an unrestricted mode included: there is no confirmation step any more.
assert.doesNotMatch(list, /confirming|tdw-mode-option-warning|again to confirm/i)

// An unrestricted current mode tints the toolbar control.
const bypass = { ...claudeModes, currentModeId: 'bypassPermissions' }
assert.match(renderToStaticMarkup(createElement(SessionModeMenu, { modes: modes(bypass) })), /tdw-mode-control unrestricted/)

// A failed switch is reported in the list.
assert.match(renderToStaticMarkup(createElement(SessionModeList, { modes: modes(claudeModes, { error: 'boom' }) })), /role="alert"[^>]*>[^<]*boom/)

console.log('session mode control tests passed')
