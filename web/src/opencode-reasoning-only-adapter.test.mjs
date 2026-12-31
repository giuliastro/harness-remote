import assert from 'node:assert/strict'
import test from 'node:test'

class MemoryStorage {
  #values = new Map()
  getItem(key) { return this.#values.has(key) ? this.#values.get(key) : null }
  setItem(key, value) { this.#values.set(key, String(value)) }
  removeItem(key) { this.#values.delete(key) }
  clear() { this.#values.clear() }
}

const originalStorage = globalThis.localStorage
const originalWindow = globalThis.window
const originalFetch = globalThis.fetch
const storage = new MemoryStorage()
globalThis.window ??= globalThis
globalThis.localStorage = storage

const { api } = await import('./api.ts')
const originalLoadMessagePage = api.loadMessagePage
const originalListStatuses = api.listStatuses
const { registerNativeSessionV3Adapter } = await import('./native-session-v3-adapter.ts')

const CONFIG = {
  backend: 'opencode',
  host: '127.0.0.1',
  port: 4097,
  username: 'harness',
  password: 'pw',
  agentId: 'opencode'
}
const MODEL = { providerID: 'opencode', modelID: 'mimo-v2.5-free' }
const SESSION_ID = 'reasoning-only-session'
const DIRECTORY = '/repo'
const PROMPT = 'What does this software do?'
const FINAL = 'This software controls native coding-agent sessions.'

function target() {
  return {
    key: `machine:opencode:${SESSION_ID}`,
    ref: { machineID: 'machine', agentID: 'opencode', sessionID: SESSION_ID, directory: DIRECTORY },
    machineID: 'machine',
    agentID: 'opencode',
    agentLabel: 'OpenCode',
    backend: 'opencode',
    transport: 'http',
    sessionID: SESSION_ID,
    directory: DIRECTORY,
    title: 'Existing OpenCode Session',
    external: true,
    modelsSupported: true,
    model: MODEL,
    requiresExplicitClaim: false,
    canStop: true,
    config: CONFIG
  }
}

function userMessage() {
  return {
    info: {
      id: 'native-user-1',
      role: 'user',
      sessionID: SESSION_ID,
      time: { created: 1000 },
      model: MODEL
    },
    parts: [{ id: 'native-user-1:text', messageID: 'native-user-1', type: 'text', text: PROMPT }]
  }
}

function reasoningOnlyAssistant() {
  return {
    info: {
      id: 'native-assistant-1',
      role: 'assistant',
      sessionID: SESSION_ID,
      time: { created: 1001, completed: 1002 },
      finish: 'stop',
      providerID: MODEL.providerID,
      modelID: MODEL.modelID
    },
    parts: [{
      id: 'native-assistant-1:reasoning',
      messageID: 'native-assistant-1',
      type: 'reasoning',
      text: 'I should answer the user, but no final answer has been persisted.'
    }]
  }
}

function finalAssistant() {
  return {
    info: {
      id: 'native-assistant-1',
      role: 'assistant',
      sessionID: SESSION_ID,
      time: { created: 1001, completed: 1003 },
      finish: 'stop',
      providerID: MODEL.providerID,
      modelID: MODEL.modelID
    },
    parts: [
      {
        id: 'native-assistant-1:reasoning',
        messageID: 'native-assistant-1',
        type: 'reasoning',
        text: 'I should answer the user.'
      },
      {
        id: 'native-assistant-1:text',
        messageID: 'native-assistant-1',
        type: 'text',
        text: FINAL
      }
    ]
  }
}

function rejectedAssistant(error) {
  return {
    info: {
      id: 'native-assistant-1',
      role: 'assistant',
      sessionID: SESSION_ID,
      time: { created: 1001, completed: 1002 },
      finish: 'tool-calls',
      providerID: MODEL.providerID,
      modelID: MODEL.modelID
    },
    parts: [{
      id: 'native-assistant-1:tool',
      messageID: 'native-assistant-1',
      type: 'tool',
      tool: 'bash',
      callID: 'call-1',
      state: { status: 'error', input: {}, error, time: { start: 1001, end: 1002 } }
    }]
  }
}

function bareAssistant(info) {
  return {
    info: { id: 'native-assistant-1', role: 'assistant', sessionID: SESSION_ID, time: { created: 1001 }, ...info },
    parts: []
  }
}

/** A prompt OpenCode accepted, on a controlled clock. OpenCode omits an idle Session from its statuses. */
async function acceptedTurn(t) {
  storage.clear()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const native = { messages: [], statuses: {}, reads: 0 }
  api.loadMessagePage = async () => {
    native.reads += 1
    return { messages: native.messages, hasMore: false }
  }
  api.listStatuses = async () => native.statuses
  globalThis.fetch = async () => new Response(JSON.stringify({ status: 'accepted', clientRequestId: 'request-1' }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  })

  const { controller, conversation, dispose } = registerNativeSessionV3Adapter(target(), () => {})
  t.after(dispose)
  await controller.loadMessagePage(CONFIG, SESSION_ID, DIRECTORY)
  await controller.continueConversation(CONFIG, conversation.id, { prompt: PROMPT, model: MODEL })
  return {
    native,
    dispose,
    readTail: () => controller.loadMessagePage(CONFIG, SESSION_ID, DIRECTORY, undefined, 200, true),
    refresh: () => controller.refreshConversation(CONFIG, conversation.id),
    advance: async (ms) => {
      t.mock.timers.tick(ms)
      await new Promise((resolve) => setImmediate(resolve))
    }
  }
}

const BUSY = { [SESSION_ID]: { type: 'busy' } }
const NO_RESPONSE = /ended this request without a response/

/** OpenCode carried on after the denial, then stopped on reasoning without an answer. */
function continuedWithoutAnswer() {
  const reasoning = reasoningOnlyAssistant()
  reasoning.info.id = 'native-assistant-2'
  return [userMessage(), rejectedAssistant(DENIED), reasoning]
}

const DENIED = 'The user rejected permission to use this specific tool call.'
for (const { name, assistant, settles } of [
  { name: 'a denied tool', assistant: rejectedAssistant(DENIED), settles: true },
  { name: 'a denied tool with an Error prefix', assistant: rejectedAssistant(`Error: ${DENIED}`), settles: true },
  { name: 'a dismissed question', assistant: rejectedAssistant('The user dismissed this question'), settles: true },
  { name: 'a provider error', assistant: bareAssistant({ error: { name: 'ProviderError', message: 'overloaded' } }), settles: true },
  { name: 'a denial with feedback', assistant: rejectedAssistant('The user rejected permission to use this specific tool call with the following feedback: use rg'), settles: false },
  { name: 'an ordinary tool failure', assistant: rejectedAssistant('command not found'), settles: false },
  { name: 'an empty assistant envelope', assistant: bareAssistant({}), settles: false }
]) {
  test(`OpenCode turn after ${name} ${settles ? 'settles without an error' : 'keeps running'}`, async (t) => {
    const { native, readTail, refresh, advance } = await acceptedTurn(t)
    native.messages = [userMessage(), assistant]
    await readTail()
    assert.equal((await refresh()).status, 'running', 'one observation is not enough: OpenCode may continue')

    await advance(850)
    await readTail()
    const confirmed = await refresh()
    assert.equal(confirmed.status, settles ? 'completed' : 'running')
    assert.equal(confirmed.error, null, 'a turn that stopped here is not a missing response')

    // OpenCode can carry on (continue_loop_on_deny, a provider retry), so a busy edge takes it back.
    native.statuses = BUSY
    assert.equal((await refresh()).status, 'running')
  })
}

test('a denial that OpenCode continues before it is confirmed still fails when no answer follows', async (t) => {
  const { native, readTail, refresh, advance } = await acceptedTurn(t)
  native.messages = [userMessage(), rejectedAssistant(DENIED)]
  native.statuses = BUSY
  await readTail()
  assert.equal((await refresh()).status, 'running')

  native.messages = continuedWithoutAnswer()
  await advance(2_000)
  await readTail()
  native.statuses = {}
  await advance(15_000)
  const ended = await refresh()
  assert.equal(ended.status, 'failed')
  assert.match(ended.error.message, NO_RESPONSE)
})

test('a settled denial that OpenCode continues late still fails when no answer follows', async (t) => {
  const { native, readTail, refresh, advance } = await acceptedTurn(t)
  native.messages = [userMessage(), rejectedAssistant(DENIED)]
  await readTail()
  await advance(850)
  await readTail()
  assert.equal((await refresh()).status, 'completed')

  native.statuses = BUSY
  assert.equal((await refresh()).status, 'running')
  native.messages = continuedWithoutAnswer()
  await readTail()
  native.statuses = {}
  await advance(15_000)
  const ended = await refresh()
  assert.equal(ended.status, 'failed')
  assert.match(ended.error.message, NO_RESPONSE)
})

for (const { name, assistant } of [
  { name: 'a denial', assistant: rejectedAssistant(DENIED) },
  { name: 'a provider error', assistant: bareAssistant({ error: { name: 'ProviderError', message: 'overloaded' } }) }
]) {
  test(`${name} first seen just before the silent-turn deadline is not a missing response`, async (t) => {
    const { native, readTail, refresh, advance } = await acceptedTurn(t)
    await advance(14_900)
    native.messages = [userMessage(), assistant]
    await readTail()
    await advance(100)
    const pending = await refresh()
    assert.equal(pending.status, 'running')
    assert.equal(pending.error, null)

    await advance(750)
    await readTail()
    const settled = await refresh()
    assert.equal(settled.status, 'completed')
    assert.equal(settled.error, null)
  })
}

test('a busy status that arrives after the Session closed does not start reading it again', async (t) => {
  const { native, dispose, readTail, refresh, advance } = await acceptedTurn(t)
  native.messages = [userMessage(), rejectedAssistant(DENIED)]
  await readTail()
  await advance(850)
  await readTail()

  let answer
  api.listStatuses = () => new Promise((resolve) => { answer = resolve })
  const inFlight = refresh()
  dispose()
  answer(BUSY)
  await inFlight
  const reads = native.reads
  await advance(15_000)
  assert.equal(native.reads, reads)
})

test('OpenCode idle + finish=stop + reasoning-only never becomes successful Ready', async () => {
  storage.clear()
  let page = { messages: [], hasMore: false }
  api.loadMessagePage = async () => page
  api.listStatuses = async () => ({ [SESSION_ID]: { type: 'idle' } })
  globalThis.fetch = async () => new Response(JSON.stringify({ status: 'accepted', clientRequestId: 'request-1' }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  })

  const updates = []
  const registration = registerNativeSessionV3Adapter(target(), (conversation) => updates.push(conversation))
  try {
    // Normal mounted Sessions have already loaded their initial native tail before the user sends.
    await registration.controller.loadMessagePage(CONFIG, SESSION_ID, DIRECTORY)

    const accepted = await registration.controller.continueConversation(
      CONFIG,
      registration.conversation.id,
      { prompt: PROMPT, model: MODEL }
    )
    assert.equal(accepted.status, 'running', 'accepted OpenCode prompt starts optimistically running')

    // This is the real field failure: OpenCode persisted completed reasoning with finish=stop but no
    // user-visible text. It is activity, not proof that the requested turn produced an answer.
    page = { messages: [userMessage(), reasoningOnlyAssistant()], hasMore: false }
    await registration.controller.loadMessagePage(CONFIG, SESSION_ID, DIRECTORY, undefined, 200, true)

    const firstIdle = await registration.controller.refreshConversation(CONFIG, registration.conversation.id)
    assert.equal(firstIdle.status, 'running', 'one idle edge cannot turn reasoning-only activity into success')

    await new Promise((resolve) => setTimeout(resolve, 850))
    const stableIdle = await registration.controller.refreshConversation(CONFIG, registration.conversation.id)
    assert.equal(
      stableIdle.status,
      'running',
      'even stable native idle cannot report Ready until the durable transcript contains final assistant text'
    )
    assert.equal(stableIdle.error, null, 'the bounded no-final recovery owns eventual failure presentation')

    // Once OpenCode really persists final text, the exact same turn settles normally and immediately.
    page = { messages: [userMessage(), finalAssistant()], hasMore: false }
    await registration.controller.loadMessagePage(CONFIG, SESSION_ID, DIRECTORY, undefined, 200, true)
    const completed = updates.at(-1)
    assert.equal(completed.status, 'completed', 'durable final text is authoritative completion proof')
    assert.equal(completed.error, null)
  } finally {
    registration.dispose()
    api.loadMessagePage = originalLoadMessagePage
    api.listStatuses = originalListStatuses
    globalThis.fetch = originalFetch
    if (originalStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = originalStorage
    if (originalWindow === undefined) delete globalThis.window
    else globalThis.window = originalWindow
  }
})
