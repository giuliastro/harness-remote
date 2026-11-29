import assert from 'node:assert/strict'
import { api } from './api.ts'

// A page already being read is shared, so a slow harness answers one read instead of a queue of identical ones.
const originalFetch = globalThis.fetch
const calls = []
const pending = []

try {
  globalThis.fetch = (input, init) => {
    calls.push({ url: String(input), headers: init.headers })
    return new Promise((resolve, reject) => pending.push({ resolve, reject }))
  }
  const codex = { backend: 'codex', host: '127.0.0.1', port: 4096, username: 'user', password: 'secret', agentId: 'codex' }
  const claude = { ...codex, agentId: 'claude' }
  const otherPassword = { ...codex, password: 'different-secret' }
  const otherBackend = { ...codex, backend: 'claude' }
  const together = [
    api.listGlobalSessionPage(codex),
    api.listGlobalSessionPage({ ...codex }),
    api.listGlobalSessionPage(claude),
    api.listGlobalSessionPage(codex, 'next'),
    api.listGlobalSessionPage(otherPassword),
    api.listGlobalSessionPage(otherBackend)
  ]
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(calls.length, 5, 'same effective request dedupes; agent, cursor, password and backend differences are isolated')
  assert.equal(calls[0].headers.Authorization, calls[1].headers.Authorization)
  assert.notEqual(calls[0].headers.Authorization, calls[3].headers.Authorization, 'different passwords send different Authorization headers')
  assert.notEqual(calls[0].headers['X-Harness-Backend'], calls[4].headers['X-Harness-Backend'], 'different backends send different routing headers')
  const answer = (entry, id = 'one') => entry.resolve(new Response(JSON.stringify([{ id }]), { status: 200, headers: { 'content-type': 'application/json' } }))
  pending.splice(0).forEach((entry, index) => answer(entry, String(index)))
  const pages = await Promise.all(together)
  assert.deepEqual(pages.map((page) => page.sessions.map((session) => session.id)), [['0'], ['0'], ['1'], ['2'], ['3'], ['4']], 'every caller gets its own request answer')
  const later = api.listGlobalSessionPage(codex)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(calls.length, 6, 'once answered, the next read asks again')
  answer(pending.shift())
  await later

  const failedTogether = [api.listGlobalSessionPage(codex), api.listGlobalSessionPage({ ...codex })]
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(calls.length, 7, 'concurrent callers share the request that will fail')
  pending.shift().reject(new Error('temporary failure'))
  const failed = await Promise.allSettled(failedTogether)
  assert.deepEqual(failed.map((result) => result.status), ['rejected', 'rejected'])

  const retry = api.listGlobalSessionPage(codex)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(calls.length, 8, 'a failed in-flight read is removed so a retry can start')
  answer(pending.shift(), 'retried')
  assert.deepEqual((await retry).sessions.map((session) => session.id), ['retried'])
} finally {
  globalThis.fetch = originalFetch
}
console.log('native Session page reads dedupe only identical effective requests and retry failures')
