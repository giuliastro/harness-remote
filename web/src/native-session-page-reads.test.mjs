import assert from 'node:assert/strict'
import { api } from './api.ts'

// A page already being read is shared, so a slow harness answers one read instead of a queue of identical ones.
const originalFetch = globalThis.fetch
const calls = []
const answers = []

try {
  globalThis.fetch = (input) => {
    calls.push(String(input))
    return new Promise((resolve) => answers.push(() => resolve(new Response(JSON.stringify([{ id: 'one' }]), { status: 200, headers: { 'content-type': 'application/json' } }))))
  }
  const codex = { host: '127.0.0.1', port: 4096, username: 'user', password: 'secret', agentId: 'codex' }
  const claude = { ...codex, agentId: 'claude' }
  const together = [api.listGlobalSessionPage(codex), api.listGlobalSessionPage({ ...codex }), api.listGlobalSessionPage(claude), api.listGlobalSessionPage(codex, 'next')]
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(calls.length, 3, 'the same harness page in flight is one request; another harness or cursor is its own')
  answers.splice(0).forEach((answer) => answer())
  const pages = await Promise.all(together)
  assert.deepEqual(pages.map((page) => page.sessions.map((session) => session.id)), [['one'], ['one'], ['one'], ['one']], 'every caller gets the answer')
  const later = api.listGlobalSessionPage(codex)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(calls.length, 4, 'once answered, the next read asks again')
  answers.splice(0).forEach((answer) => answer())
  await later
} finally {
  globalThis.fetch = originalFetch
}
console.log('native Session page reads share an identical read already in flight')
