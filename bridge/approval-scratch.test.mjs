import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtempDisposable, readdir, realpath, rename, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { scratchRegistry } from './approval-scratch.mjs'

async function fixture(t) {
  const temp = await mkdtempDisposable(join(tmpdir(), 'agentdeck-registry-'))
  t.after(() => temp.remove())
  const dir = await realpath(temp.path)
  const cwd = join(dir, 'project')
  const base = join(dir, 'pool')
  await mkdir(cwd)
  await mkdir(base, { mode: 0o700 })
  const id = randomUUID()
  const claude = { agent: 0, id, cwd, pid: 42 }
  const codex = { agent: 1, id, cwd, turn: 'turn-1' }
  const state = { trust: 'trusted', startedAt: 10, turn: codex.turn }
  const options = {
    base,
    trust: async path => path === cwd ? state.trust : 'not_listed',
    identifySession: async caller => ({
      ...caller, session: 'Example',
      ...(caller.agent === 0 ? { startedAt: state.startedAt } : { turn: state.turn })
    })
  }

  return { claude, codex, options, state, ...scratchRegistry(options) }
}

test('only fresh private roots in this Bridge instance can enter the registry', async t => {
  const { claude, options, create, inspect, revoke } = await fixture(t)
  const other = join(options.base, 'agentdeck-scratch-example')
  await mkdir(other, { mode: 0o700 })
  const path = await create({ ...claude, path: other })
  const info = await lstat(path, { bigint: true })
  assert.equal(dirname(path), options.base)
  assert.equal(info.mode & 0o777n, 0o700n)
  assert.deepEqual(await readdir(path), [])
  assert.deepEqual(await inspect(claude, path), {
    path, session: 'Example', turn: undefined, dev: String(info.dev), ino: String(info.ino)
  })
  await mkdir(join(path, 'copy'))

  for (const candidate of [options.base, other, path + '/', path + '/copy', path + '/copy/..', claude.cwd]) {
    await assert.rejects(inspect(claude, candidate), { code: 'scratch_unknown' })
  }

  await assert.rejects(scratchRegistry(options).inspect(claude, path), { code: 'scratch_unknown' })
  await assert.rejects(create({ ...claude, cwd: join(path, 'copy') }), { code: 'invalid_session' })
  const pending = inspect(claude, path)
  assert.equal(revoke(path), true)
  assert.equal(revoke(path), false)
  await assert.rejects(pending, { code: 'scratch_unknown' })
  assert.deepEqual(await readdir(path), ['copy'])
})

test('agent, session, Claude process lifetime and project inode must match', async t => {
  const { claude, codex, state, create, inspect } = await fixture(t)
  const path = await create(claude)

  for (const stranger of [codex, { ...claude, id: randomUUID() }, { ...claude, pid: 43 }]) {
    await assert.rejects(inspect(stranger, path), { code: 'session_changed' })
  }

  state.startedAt++
  await assert.rejects(inspect(claude, path), { code: 'session_changed' })
  state.startedAt--
  assert.equal((await inspect(claude, path)).path, path)
  await rename(claude.cwd, claude.cwd + '-old')
  await mkdir(claude.cwd)
  await assert.rejects(inspect(claude, path), { code: 'session_changed' })
})

test('Codex requires current trust and a live turn within the same thread', async t => {
  const { codex, state, create, inspect } = await fixture(t)
  const path = await create(codex)
  state.trust = 'not_listed'
  await assert.rejects(inspect(codex, path), { code: 'untrusted_project' })
  await assert.rejects(create(codex), { code: 'untrusted_project' })
  state.trust = 'trusted'
  state.turn = ''
  await assert.rejects(inspect({ ...codex, turn: undefined }, path), { code: 'session_changed' })
  state.turn = 'turn-2'
  await assert.rejects(inspect(codex, path), { code: 'session_changed' })
  const next = { ...codex, turn: state.turn }
  await assert.rejects(inspect({ ...next, id: randomUUID() }, path), { code: 'session_changed' })
  assert.equal((await inspect(next, path)).turn, state.turn)
})

test('reject absent or inconsistent live sessions before allocating any storage', async t => {
  const { claude, options } = await fixture(t)
  const live = await options.identifySession(claude)

  for (const response of [null, { ...live, cwd: '/' }, { ...live, id: randomUUID() },
    { ...live, pid: 99 }, { ...live, startedAt: 0 }, { ...live, session: ' ' }]) {
    const registry = scratchRegistry({ ...options, identifySession: async () => response })
    await assert.rejects(registry.create(claude), { code: 'session_changed' })
  }

  await chmod(options.base, 0o777)
  await assert.rejects(scratchRegistry(options).create(claude), { code: 'scratch_changed' })
  assert.deepEqual(await readdir(options.base), [])
})

test('reject aliases and replacements even if the original root is moved back', async t => {
  const { claude, options, create, inspect } = await fixture(t)
  const alias = claude.cwd + '-alias'
  await symlink(claude.cwd, alias)
  await assert.rejects(create({ ...claude, cwd: alias }), { code: 'scratch_changed' })
  await assert.rejects(create({ ...claude, cwd: claude.cwd + '/.' }), { code: 'scratch_changed' })
  const path = await create(claude)
  await rename(path, path + '-old')
  await mkdir(path, { mode: 0o700 })
  await assert.rejects(inspect(claude, path), { code: 'scratch_changed' })
  await rename(path, path + '-new')
  await rename(path + '-old', path)
  await assert.rejects(inspect(claude, path), { code: 'scratch_unknown' })
  const linked = await create(claude)
  await rename(linked, linked + '-real')
  await symlink(linked + '-real', linked)
  await assert.rejects(inspect(claude, linked), { code: 'scratch_changed' })
  const shared = await create(claude)
  await chmod(shared, 0o755)
  await assert.rejects(inspect(claude, shared), { code: 'scratch_changed' })
  const moved = await create(claude)
  await rename(options.base, options.base + '-moved')
  await symlink(options.base + '-moved', options.base)
  await assert.rejects(inspect(claude, moved), { code: 'scratch_changed' })
  await assert.rejects(create(claude), { code: 'scratch_changed' })
})
