import assert from 'node:assert/strict'
import { attachmentPart } from './attachments.ts'
import { sendNativeSessionPrompt } from './native-session-prompt.ts'

// Behavioral replacement for the old source-text guard in attachments.test.mjs: exercise the real
// prompt sender and inspect the wire body that would be sent to the harness bridge.
const originalFetch = globalThis.fetch
const calls = []
const attachment = attachmentPart('image/jpeg', 'photo.jpg', 'data:image/jpeg;base64,AAAA')

try {
  globalThis.fetch = async (input, init = {}) => {
    calls.push({ url: String(input), init })
    return new Response(JSON.stringify({ status: 'accepted' }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  }

  const sent = await sendNativeSessionPrompt(
    {
      machineID: 'attachment-machine',
      agentID: 'opencode',
      sessionID: 'ses_attachment',
      directory: '/tmp/project with spaces',
      config: {
        backend: 'opencode',
        host: 'attachment-machine.invalid',
        port: 4096,
        username: 'harness',
        password: 'secret'
      }
    },
    'Inspect this image',
    { providerID: 'openai', modelID: 'gpt-5', variant: 'high' },
    [attachment]
  )

  assert.equal(sent.status, 'accepted')
  assert.equal(calls.length, 1, 'a prompt must issue exactly one transport request')

  const request = calls[0]
  assert.equal(new URL(request.url).pathname, '/session/ses_attachment/prompt')
  assert.equal(request.init.method, 'POST')

  const body = JSON.parse(request.init.body)
  assert.equal(body.text, 'Inspect this image')
  assert.deepEqual(body.attachments, [attachment], 'the prompt must carry the supplied attachment unchanged')
  assert.equal(body.directory, '/tmp/project with spaces')
  assert.deepEqual(body.model, { providerID: 'openai', modelID: 'gpt-5' })
  assert.equal(body.variant, 'high')
} finally {
  globalThis.fetch = originalFetch
}

console.log('attachment transport behavioral tests passed')
