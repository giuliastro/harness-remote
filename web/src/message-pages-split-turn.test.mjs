import assert from 'node:assert/strict'
import { mergeLatestMessagePage } from './message-pages.ts'
import { groupConversationParts } from './conversation-parts.ts'

const user = (id, text) => ({ info: { id, role: 'user', sessionID: 's' }, parts: [{ id: `${id}:t`, type: 'text', text }] })
const text = (id, value) => ({ id, type: 'text', text: value })
const tool = (id, callID) => ({ id, type: 'tool', tool: 'Bash', callID, state: { status: 'completed' } })

// While the turn runs, Claude Code's reply is one message: every step's narration and tool call.
const live = [
  user('u1', 'Fix the bug'),
  {
    info: { id: 'msg_A', role: 'assistant', sessionID: 's' },
    parts: [
      text('a1', 'Looking at the code.'), tool('a2', 'call_1'),
      text('a3', 'Found it, fixing.'), tool('a4', 'call_2'),
      text('a5', 'Tests pass. Done: the bug is fixed.')
    ]
  }
]

// Once it is idle, the journal files each step as its own message; the first keeps the live id.
const journal = [
  user('u1', 'Fix the bug'),
  { info: { id: 'msg_A', role: 'assistant', sessionID: 's' }, parts: [text('j1', 'Looking at the code.'), tool('j2', 'call_1')] },
  { info: { id: 'msg_B', role: 'assistant', sessionID: 's' }, parts: [text('j3', 'Found it, fixing.'), tool('j4', 'call_2')] },
  { info: { id: 'msg_C', role: 'assistant', sessionID: 's' }, parts: [text('j5', 'Tests pass. Done: the bug is fixed.')] }
]

const merged = mergeLatestMessagePage(live, journal)
assert.deepEqual(merged.map((message) => message.info.id), ['u1', 'msg_A', 'msg_B', 'msg_C'])
assert.equal(merged[1].parts.length, 2, 'the live copy of the first step is replaced by its journal step, not kept with every step in it')

// Rendered as one turn, the narration stays in Activity and only the last text is the answer.
const turnParts = merged.filter((message) => message.info.role === 'assistant').flatMap((message) => message.parts)
const groups = groupConversationParts(turnParts)
assert.deepEqual(groups.map((group) => group.kind), ['activity', 'content'])
assert.deepEqual(groups[1].parts.map((part) => part.text), ['Tests pass. Done: the bug is fixed.'])

// A journal that has not caught up yet still cannot cut the live reply short.
const lagging = [
  user('u1', 'Fix the bug'),
  { info: { id: 'msg_A', role: 'assistant', sessionID: 's' }, parts: [text('j1', 'Looking at the code.'), tool('j2', 'call_1')] }
]
const kept = mergeLatestMessagePage(live, lagging)
assert.equal(kept[1], live[1], 'a journal behind the live reply keeps the complete live copy')

// The same holds for a step whose text alone moved (no tool call to prove it).
const textOnlyLive = [user('u2', 'Hi'), { info: { id: 'msg_X', role: 'assistant', sessionID: 's' }, parts: [text('x1', 'First part. '), text('x2', 'Second part, filed later.')] }]
const textOnlyJournal = [user('u2', 'Hi'), { info: { id: 'msg_X', role: 'assistant', sessionID: 's' }, parts: [text('y1', 'First part. ')] }, { info: { id: 'msg_Y', role: 'assistant', sessionID: 's' }, parts: [text('y2', 'Second part,') ] }, { info: { id: 'msg_Z', role: 'assistant', sessionID: 's' }, parts: [text('y3', ' filed later.')] }]
assert.equal(mergeLatestMessagePage(textOnlyLive, textOnlyJournal)[1].parts.length, 1, 'text spread over later steps counts as moved')

// A journal page that lands before the final text was filed must not erase the live answer.
const liveTail = [
  user('u3', 'Go'),
  { info: { id: 'live-1', role: 'assistant', sessionID: 's' }, parts: [text('l1', 'Checking.'), tool('l2', 'call_live')] },
  { info: { id: 'live-2', role: 'assistant', sessionID: 's' }, parts: [text('l3', 'The answer is 42.')] }
]
const laggingPage = [
  user('u3', 'Go'),
  { info: { id: 'journal-1', role: 'assistant', sessionID: 's' }, parts: [text('j1', 'Checking.'), tool('j2', 'call_journal')] }
]
const rescued = mergeLatestMessagePage(liveTail, laggingPage)
assert.ok(rescued.some((message) => message.parts.some((part) => part.text === 'The answer is 42.')), 'a live final text survives a journal page that has not filed it yet')

const caughtUp = [
  user('u3', 'Go'),
  { info: { id: 'journal-1', role: 'assistant', sessionID: 's' }, parts: [text('j1', 'Checking.'), tool('j2', 'call_journal')] },
  { info: { id: 'journal-2', role: 'assistant', sessionID: 's' }, parts: [text('j3', 'The answer is 42.')] }
]
const deduped = mergeLatestMessagePage(liveTail, caughtUp)
assert.equal(deduped.filter((message) => message.parts.some((part) => part.text === 'The answer is 42.')).length, 1, 'the caught-up page does not duplicate the rescued answer')

// The page may already carry the next prompt: the rescued answer must stay before it, or the
// previous reply is attached to the new turn and its text disappears behind the new Activity.
const timed = (id, role, created, parts) => ({ info: { id, role, sessionID: 's', time: { created } }, parts })
const liveBeforeNext = [
  timed('u3', 'user', 1, [text('t1', 'Go')]),
  timed('live-1', 'assistant', 2, [text('l1', 'Checking.'), tool('l2', 'call_live')]),
  timed('live-2', 'assistant', 3, [text('l3', 'The answer is 42.')])
]
const pageWithNextPrompt = [
  timed('u3', 'user', 1, [text('t1', 'Go')]),
  timed('journal-1', 'assistant', 2, [text('j1', 'Checking.'), tool('j2', 'call_journal')]),
  timed('u4', 'user', 4, [text('t4', 'Next prompt')])
]
const ordered = mergeLatestMessagePage(liveBeforeNext, pageWithNextPrompt)
const answerAt = ordered.findIndex((message) => message.parts.some((part) => part.text === 'The answer is 42.'))
const nextAt = ordered.findIndex((message) => message.info.id === 'u4')
assert.ok(answerAt >= 0 && nextAt >= 0 && answerAt < nextAt, 'a rescued answer stays before the next prompt')

console.log('message page split-turn merge tests passed')
