import assert from 'node:assert/strict'
import { unwrapPayload } from './machinePayload.ts'

assert.deepEqual(unwrapPayload({ projects: [] }), { projects: [] })
assert.deepEqual(unwrapPayload('{"projects":[]}'), { projects: [] })
assert.deepEqual(unwrapPayload('\uFEFF{"projects":[]}'), { projects: [] })
assert.deepEqual(unwrapPayload({ data: '{"projects":[]}' }), { projects: [] })
assert.deepEqual(unwrapPayload({ data: { data: { projects: [] } } }), { projects: [] })
assert.equal(unwrapPayload('<html>not json</html>'), '<html>not json</html>')

console.log('machine payload tests passed')
