import assert from 'node:assert/strict'
import test from 'node:test'

const { api } = await import('./api.ts')
const { registerNativeSessionV3Adapter } = await import('./native-session-v3-adapter.ts')
const { buildConversationTimeline } = await import('./work-thread-timeline.ts')
const { mergeLatestMessageFeed } = await import('./message-pages.ts')

const originalLoadMessagePage = api.loadMessagePage
const originalListStatuses = api.listStatuses
const config = { backend: 'claude', host: '127.0.0.1', port: 4097, agentId: 'claude' }
const sessionID = 'claude-reload-reminted'
const target = {
  key: `machine:claude:${sessionID}`,
  ref: { machineID: 'machine', agentID: 'claude', sessionID, directory: '/repo' },
  machineID: 'machine', agentID: 'claude', agentLabel: 'Claude Code', backend: 'claude',
  transport: 'acp', sessionID, directory: '/repo', title: 'Long Session',
  external: false, modelsSupported: true, model: null, requiresExplicitClaim: false,
  canStop: true, config
}

const message = (id, role, text, created) => ({
  info: { id, role, sessionID, time: { created } },
  parts: [{ id: `${id}:text`, messageID: id, type: 'text', text }]
})

// A long Claude Code Session: older pages exist. When the bridge reopens it (an idle unload, or a
// turn another client wrote), the adapter replays it: Claude's own reply ids come back unchanged,
// but every prompt gets a fresh id and the moment of the reload as its time.
test('a reloaded Claude Session draws each prompt once, in place, not again under the last reply', async () => {
  const original = [
    message('u-a', 'user', 'first question', 1_000), message('msg_1', 'assistant', 'first answer', 1_001),
    message('u-b', 'user', 'second question', 2_000), message('msg_2', 'assistant', 'second answer', 2_001),
    message('u-c', 'user', 'third question', 3_000), message('msg_3', 'assistant', 'third answer', 3_001)
  ]
  const reloadAt = 90_000
  const reloaded = [
    message('r-a', 'user', 'first question', reloadAt), message('msg_1', 'assistant', 'first answer', reloadAt),
    message('r-b', 'user', 'second question', reloadAt), message('msg_2', 'assistant', 'second answer', reloadAt),
    message('r-c', 'user', 'third question', reloadAt), message('msg_3', 'assistant', 'third answer', reloadAt)
  ]
  let page = { messages: original, hasMore: true, before: 'older' }
  api.loadMessagePage = async () => page
  api.listStatuses = async () => ({ [sessionID]: { type: 'idle' } })
  const registration = registerNativeSessionV3Adapter(target, () => undefined)
  try {
    await registration.controller.loadMessagePage(config, sessionID, '/repo')
    let conversation = await registration.controller.refreshConversation(config, registration.conversation.id)
    let feed = { messages: original, hasMore: true, before: 'older' }

    page = { messages: reloaded, hasMore: true, before: 'older' }
    await registration.controller.loadMessagePage(config, sessionID, '/repo')
    conversation = await registration.controller.refreshConversation(config, registration.conversation.id)
    feed = mergeLatestMessageFeed(feed, page)

    assert.deepEqual(conversation.turns.map((turn) => turn.prompt), ['first question', 'second question', 'third question'], 'no turn is minted again for a replayed prompt')
    const timeline = buildConversationTimeline(conversation, { [sessionID]: feed.messages }, {})
    const prompts = timeline.filter((row) => row.info.role === 'user').map((row) => row.parts.find((part) => part.type === 'text')?.text)
    assert.deepEqual(prompts, ['first question', 'second question', 'third question'], 'each prompt drawn once')
    const order = timeline.map((row) => row.parts.find((part) => part.type === 'text')?.text)
    assert.deepEqual(order, ['first question', 'first answer', 'second question', 'second answer', 'third question', 'third answer'])
  } finally {
    registration.dispose()
    api.loadMessagePage = originalLoadMessagePage
    api.listStatuses = originalListStatuses
  }
})

test('replies the bridge streamed itself also come back under new ids: still one copy of everything', async () => {
  const original = [
    message('u-a', 'user', 'one', 1_000), message('live-1', 'assistant', 'reply one', 1_001),
    message('u-b', 'user', 'two', 2_000), message('live-2', 'assistant', 'reply two', 2_001),
    message('u-c', 'user', 'three', 3_000), message('msg_3', 'assistant', 'reply three', 3_001),
    message('u-d', 'user', 'four', 4_000), message('msg_4', 'assistant', 'reply four', 4_001)
  ]
  const reloaded = [
    message('r-a', 'user', 'one', 9_000), message('r-1', 'assistant', 'reply one', 9_000),
    message('r-b', 'user', 'two', 9_000), message('r-2', 'assistant', 'reply two', 9_000),
    message('r-c', 'user', 'three', 9_000), message('msg_3', 'assistant', 'reply three', 9_000),
    message('r-d', 'user', 'four', 9_000), message('msg_4', 'assistant', 'reply four', 9_000)
  ]
  const feed = mergeLatestMessageFeed({ messages: original, hasMore: true, before: 'older' }, { messages: reloaded, hasMore: true, before: 'older' })
  assert.deepEqual(feed.messages.map((m) => m.parts[0].text), ['one', 'reply one', 'two', 'reply two', 'three', 'reply three', 'four', 'reply four'])

  // A prompt genuinely sent twice in a row, with stable ids, is not mistaken for a replay.
  const repeated = [message('x1', 'user', 'continua', 1), message('y1', 'assistant', 'ok', 2)]
  const next = [message('x2', 'user', 'continua', 3), message('y2', 'assistant', 'ok', 4)]
  const both = mergeLatestMessageFeed({ messages: repeated, hasMore: true, before: 'older' }, { messages: [...repeated, ...next], hasMore: true, before: 'older' })
  assert.deepEqual(both.messages.map((m) => m.info.id), ['x1', 'y1', 'x2', 'y2'])
})
