import assert from 'node:assert/strict'
import {
  armCompletionAudio,
  cancelCompletionAudio,
  observeCompletionStatuses,
  resetCompletionAudioForTests
} from './completion-audio.ts'

// Issue #233: the sound used to be tied to the first assistant fragment, so it played when the reply
// started rather than when the harness finished. These check the timing rules themselves rather than
// the shape of the source, so renaming a helper cannot make them pass vacuously.
//
// observeCompletionStatuses returns the sessions it completed; an empty result is "no sound".

const idle = (id) => ({ [id]: { type: 'idle' } })
const busy = (id) => ({ [id]: { type: 'busy' } })

function scenario(name, run) {
  resetCompletionAudioForTests()
  run()
  console.log(`  ok ${name}`)
}

scenario('a submitted prompt makes no sound on its own', () => {
  armCompletionAudio('ses_1')
  // The status poll that lands before the harness has picked the turn up still reads idle. Playing
  // here is the "sound at send time" the issue reported.
  assert.deepEqual(observeCompletionStatuses(idle('ses_1')), [])
})

scenario('a working status never plays the sound, however many times it is observed', () => {
  armCompletionAudio('ses_1')
  assert.deepEqual(observeCompletionStatuses(busy('ses_1')), [])
  assert.deepEqual(observeCompletionStatuses(busy('ses_1')), [])
})

scenario('the sound plays when the session goes from working to idle', () => {
  armCompletionAudio('ses_1')
  observeCompletionStatuses(busy('ses_1'))
  assert.deepEqual(observeCompletionStatuses(idle('ses_1')), ['ses_1'])
})

scenario('the sound plays exactly once, however often the status is polled', () => {
  armCompletionAudio('ses_1')
  observeCompletionStatuses(busy('ses_1'))
  assert.deepEqual(observeCompletionStatuses(idle('ses_1')), ['ses_1'])
  assert.deepEqual(observeCompletionStatuses(idle('ses_1')), [])
  assert.deepEqual(observeCompletionStatuses(idle('ses_1')), [])
})

scenario('retry, waiting and listening count as working, so the turn plays once at its real end', () => {
  armCompletionAudio('ses_1')
  assert.deepEqual(observeCompletionStatuses({ ses_1: { type: 'waiting' } }), [])
  assert.deepEqual(observeCompletionStatuses({ ses_1: { type: 'listening' } }), [])
  assert.deepEqual(observeCompletionStatuses({ ses_1: { type: 'retry' } }), [])
  assert.deepEqual(observeCompletionStatuses({ ses_1: { type: 'busy' } }), [])
  assert.deepEqual(observeCompletionStatuses(idle('ses_1')), ['ses_1'])
})

scenario('stopping a turn cancels the sound', () => {
  armCompletionAudio('ses_1')
  observeCompletionStatuses(busy('ses_1'))
  cancelCompletionAudio('ses_1')
  assert.deepEqual(observeCompletionStatuses(idle('ses_1')), [])
})

scenario('a new prompt must be seen working again before its own end plays', () => {
  armCompletionAudio('ses_1')
  observeCompletionStatuses(busy('ses_1'))
  armCompletionAudio('ses_1')
  assert.deepEqual(observeCompletionStatuses(idle('ses_1')), [], 'an idle read from before the new turn is not its end')
  observeCompletionStatuses(busy('ses_1'))
  assert.deepEqual(observeCompletionStatuses(idle('ses_1')), ['ses_1'])
})

scenario('a status poll that omits the armed session decides nothing', () => {
  armCompletionAudio('ses_1')
  observeCompletionStatuses(busy('ses_1'))
  assert.deepEqual(observeCompletionStatuses({ ses_other: { type: 'idle' } }), [])
  assert.deepEqual(observeCompletionStatuses(idle('ses_1')), ['ses_1'])
})

scenario('two sessions complete independently', () => {
  armCompletionAudio('ses_1')
  armCompletionAudio('ses_2')
  observeCompletionStatuses({ ses_1: { type: 'busy' }, ses_2: { type: 'busy' } })
  assert.deepEqual(observeCompletionStatuses({ ses_1: { type: 'idle' }, ses_2: { type: 'busy' } }), ['ses_1'])
  assert.deepEqual(observeCompletionStatuses({ ses_1: { type: 'idle' }, ses_2: { type: 'idle' } }), ['ses_2'])
})

// Whether the senders and the status read still reach these rules is completion-audio-regression's job.

console.log('completion audio timing tests passed')
