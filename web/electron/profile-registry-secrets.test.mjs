import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

const { ProfileRegistry } = await import('../dist-electron/electron/profile-registry.js')

// Reversible stand-in for safeStorage: the point is what reaches disk, not the cipher.
const codec = {
  encrypt: (text) => Buffer.from(text, 'utf8').reverse().toString('base64'),
  decrypt: (text) => Buffer.from(text, 'base64').reverse().toString('utf8')
}
const unavailable = { encrypt: () => null, decrypt: () => { throw new Error('no keyring') } }
// A keyring backend: opens only what it sealed, like safeStorage after a backend switch.
const keyring = (name) => ({
  encrypt: (text) => `${name}:${Buffer.from(text, 'utf8').toString('base64')}`,
  decrypt: (text) => {
    if (!text.startsWith(`${name}:`)) throw new Error('sealed by another keyring')
    return Buffer.from(text.slice(name.length + 1), 'base64').toString('utf8')
  }
})

const saved = { id: 'm1', backend: 'opencode', host: 'build.example', port: 4097, username: 'harness', password: 'hunter2-secret' }

async function withFile(run) {
  const directory = await mkdtemp(join(tmpdir(), 'harness-remote-secrets-'))
  try { await run(join(directory, 'profiles.json')) } finally { await rm(directory, { recursive: true, force: true }) }
}

test('saved passwords never reach disk in the clear and survive a restart', async () => {
  await withFile(async (file) => {
    await new ProfileRegistry(file, codec).replace([saved])
    assert.equal((await readFile(file, 'utf8')).includes(saved.password), false)
    const reloaded = new ProfileRegistry(file, codec)
    await reloaded.load()
    assert.deepEqual(reloaded.get('m1'), saved)
  })
})

test('a plaintext file from an earlier release is sealed on load', async () => {
  await withFile(async (file) => {
    await writeFile(file, `${JSON.stringify([saved])}\n`)
    const registry = new ProfileRegistry(file, codec)
    await registry.load()
    assert.deepEqual(registry.get('m1'), saved)
    assert.equal((await readFile(file, 'utf8')).includes(saved.password), false)
  })
})

test('without secure storage the file stays readable instead of losing the password', async () => {
  await withFile(async (file) => {
    await new ProfileRegistry(file, unavailable).replace([saved])
    const reloaded = new ProfileRegistry(file, unavailable)
    await reloaded.load()
    assert.equal(reloaded.get('m1').password, saved.password)
  })
})

test('an unreadable file loads as empty and its passwords come back once the keyring opens it again', async () => {
  await withFile(async (file) => {
    await new ProfileRegistry(file, codec).replace([saved])
    const locked = new ProfileRegistry(file, unavailable)
    await locked.load()
    assert.deepEqual(locked.ids(), [])
    // The renderer holds no password, so its startup sync blanks it in the live file.
    const { password: _omitted, ...bare } = saved
    await locked.replace([bare])
    assert.equal(locked.get('m1').password, '')

    const unlocked = new ProfileRegistry(file, codec)
    await unlocked.load()
    assert.equal(unlocked.get('m1').password, saved.password)
    const again = new ProfileRegistry(file, codec)
    await again.load()
    assert.equal(again.get('m1').password, saved.password, 'the recovered password is written back')
  })
})

test('a keyring that flips between backends loses neither session\'s passwords', async () => {
  await withFile(async (file) => {
    const [a, b] = [keyring('a'), keyring('b')]
    const { password: _omitted, ...bare } = saved
    const copies = async () => (await readdir(dirname(file))).filter((name) => name.includes('.unreadable')).length

    await new ProfileRegistry(file, a).replace([saved])
    const onB = new ProfileRegistry(file, b)
    await onB.load()
    await onB.load()
    assert.equal(await copies(), 1, 'reloading the same unreadable file keeps one copy')
    await onB.replace([{ ...bare, password: 'retyped-on-b' }])

    // Back on a: b's file is unreadable, so it is kept too, and the renderer's sync blanks the password.
    const onA = new ProfileRegistry(file, a)
    await onA.load()
    assert.equal(await copies(), 2, 'a distinct unreadable file gets its own copy')
    await onA.replace([bare])
    const reopenedOnA = new ProfileRegistry(file, a)
    await reopenedOnA.load()
    assert.equal(reopenedOnA.get('m1').password, saved.password, 'a reopens its own copy')
    assert.equal(await copies(), 1, 'a\'s spent copy is removed; b\'s is kept')

    const backOnB = new ProfileRegistry(file, b)
    await backOnB.load()
    await backOnB.replace([bare])
    const reopenedOnB = new ProfileRegistry(file, b)
    await reopenedOnB.load()
    assert.equal(reopenedOnB.get('m1').password, 'retyped-on-b', 'b reopens the copy of its own session')
  })
})

test('a machine sharing another machine\'s endpoint keeps its own saved password', async () => {
  await withFile(async (file) => {
    const registry = new ProfileRegistry(file, codec)
    const twin = { ...saved, id: 'm2', password: 'twin-secret' }
    await registry.replace([saved, twin])
    const { password: _a, ...bareA } = saved
    const { password: _b, ...bareB } = twin
    await registry.replace([bareA, bareB])
    assert.equal(registry.get('m1').password, saved.password)
    assert.equal(registry.get('m2').password, twin.password)
    assert.equal(registry.withSavedPassword(bareB).password, twin.password, 'a connection test for m2 sends m2\'s password')
  })
})

test('an omitted password is inherited only for the same endpoint', async () => {
  await withFile(async (file) => {
    const registry = new ProfileRegistry(file, codec)
    await registry.replace([saved])
    const { password: _omitted, ...bare } = saved
    const keeps = await registry.replace([bare])
    assert.deepEqual(keeps.unchangedProfileIDs, ['m1'])
    await registry.replace([{ ...bare, host: 'BUILD.example' }])
    assert.equal(registry.get('m1').password, saved.password, 'host case is not a different endpoint')

    for (const moved of [{ host: 'other.example' }, { port: 4098 }, { username: 'someone-else' }, { host: 'https://build.example' }]) {
      await registry.replace([saved])
      await registry.replace([{ ...bare, ...moved }])
      assert.equal(registry.get('m1').password, '', `${JSON.stringify(moved)} must not receive the saved password`)
    }
  })
})

test('an explicit password replaces the saved one', async () => {
  await withFile(async (file) => {
    const registry = new ProfileRegistry(file, codec)
    await registry.replace([saved])
    const change = await registry.replace([{ ...saved, password: 'rotated' }])
    assert.deepEqual(change.changedProfileIDs, ['m1'])
    assert.equal(registry.get('m1').password, 'rotated')
  })
})

test('a probe draft inherits a saved password but never the desktop runtime credential', async () => {
  await withFile(async (file) => {
    const registry = new ProfileRegistry(file, codec)
    await registry.replace([saved])
    registry.setRuntimeProfile({ id: 'desktop-local-runtime', backend: 'opencode', host: '127.0.0.1', port: 4111, username: 'runtime', password: 'runtime-secret' })
    const { password: _omitted, ...bare } = saved
    assert.equal(registry.withSavedPassword(bare).password, saved.password)
    const local = { id: 'probe', backend: 'opencode', host: '127.0.0.1', port: 4111, username: 'runtime' }
    assert.equal(registry.withSavedPassword(local).password, '')
  })
})
