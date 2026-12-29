import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// A machine daemon advertises the harnesses it hosts (bridge/src/machine-registry.js). A harness
// installed outside the Harness Remote repository is one of them, under an id this client has
// never heard of. The client must route to it by that id instead of silently falling back to
// another harness: a fallback sends the user's prompt to the wrong agent.

const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8')
const sources = [
  'native-session-discovery.ts',
  'native-session-routing.ts',
  'cross-machine-continuation.ts',
  'components/cross-machine-continue-panel.tsx',
  'components/work-thread-conversation.tsx',
  'taskClient.ts'
].map(read)

for (const source of sources) {
  assert.doesNotMatch(source, /function supportedBackend\(/, 'a supportedBackend() copy still falls back for an unknown id')
  assert.doesNotMatch(source, /value === "opencode" \|\| value === "opencode2" \|\| value === "omp"/, 'a hard-coded backend chain still decides routing')
}

const { isBackendKind } = await import('./types.ts')
assert.equal(isBackendKind('agentknit'), true)
assert.equal(isBackendKind('example-agent'), true)
assert.equal(isBackendKind('codex'), true)
assert.equal(isBackendKind('Bad Id'), false)
assert.equal(isBackendKind(''), false)
assert.equal(isBackendKind('opencode/../etc'), false)
assert.equal(isBackendKind('a'.repeat(65)), false, 'a backend id is bounded like a daemon agent id')

// The bridge decides which external ids exist and this client decides which ids it can route to, so
// the two rules must be the same one.
const { ACP_PROVIDER_ID } = await import('../../bridge/src/acp-provider-kit.js')
assert.ok(read('types.ts').includes(String(ACP_PROVIDER_ID)), 'types.ts applies another backend id rule than the bridge')
assert.equal(isBackendKind('a'.repeat(64)), true)

// Every harness this client ships with is an id an external profile cannot claim.
const { BACKEND_KINDS } = await import('./types.ts')
const { reservedBackendIDs } = await import('../../bridge/src/harness-profiles.js')
assert.deepEqual([...BACKEND_KINDS].sort(), reservedBackendIDs().sort())

const { nativeSessionConfig } = await import('./native-session-discovery.ts')
const base = { backend: 'opencode', host: '127.0.0.1', port: 4097, username: 'harness', password: 'secret' }
const agent = { id: 'example-agent', label: 'Example Agent', backend: 'example-agent', transport: 'acp', managed: true, state: 'available', capabilities: {} }
const config = nativeSessionConfig(base, agent)
assert.equal(config.backend, 'example-agent', 'an advertised agent keeps its own backend id')
assert.equal(config.agentId, 'example-agent')

const { modelCatalogConfig } = await import('./taskClient.ts')
const scoped = modelCatalogConfig({ backend: 'opencode', host: '127.0.0.1', port: 4097, username: 'harness', password: 'secret' }, 'example-agent')
assert.equal(scoped.backend, 'example-agent', 'the model catalog is addressed to the selected agent')
assert.equal(scoped.agentId, 'example-agent')

console.log('external backend tests passed')
