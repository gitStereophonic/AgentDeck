import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { chmod, link, lstat, mkdir, mkdtempDisposable, open, readdir, realpath, rename, symlink,
  writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { scratchRegistry } from './approval-scratch.mjs'
import { approvalQueue } from './approvals.mjs'
import { deviceApproval, fitsDevice } from './device-approvals.mjs'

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

test('scan binds contents, Git source, links and generated files to one snapshot', async t => {
  const { claude, create, scan } = await fixture(t)
  const git = (...args) => execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: claude.cwd, env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file' }
  })
  git('init', '-q')
  git('fetch', '-q', '--depth=1', '--no-tags', join(import.meta.dirname, '..'), 'HEAD')
  git('update-ref', 'HEAD', 'FETCH_HEAD')
  await writeFile(join(claude.cwd, '.gitignore'), ':local.log\nREADME.md\n')
  const path = await create(claude)
  await writeFile(join(path, 'LICENSE'), git('show', 'HEAD:LICENSE'))
  await writeFile(join(path, 'README.md'), 'draft')
  await writeFile(join(path, ':local.log'), 'local')
  await writeFile(join(path, 'new'), 'abc')
  await mkdir(join(path, '.next'))
  await writeFile(join(path, '.next', 'build'), 'out')
  await mkdir(join(path, 'node_modules'))
  const shortcut = join(path, 'node_modules', 'link')
  await symlink(claude.cwd, shortcut)
  const snapshot = await scan(claude, path)
  assert.equal(snapshot.files, 5)
  assert.equal(snapshot.links, 1)
  assert.equal(snapshot.directories, 3)
  assert.equal(snapshot.bytes, git('show', 'HEAD:LICENSE').length + 16)
  assert.equal(snapshot.dependencies, 1)
  assert.equal(snapshot.artifacts, 1)
  assert.equal(snapshot.head, git('rev-parse', 'HEAD').toString().trim())
  assert.deepEqual(snapshot.changes, [
    { path: ':local.log', kind: 'ignored' },
    { path: 'README.md', kind: 'modified' },
    { path: 'new', kind: 'untracked' }
  ])
  await writeFile(join(claude.cwd, 'outside'), 'changed')
  assert.deepEqual(await scan(claude, path), snapshot)
  await writeFile(join(path, 'new'), 'def')
  const changed = await scan(claude, path)
  assert.notEqual(changed.digest, snapshot.digest)
  await symlink('absent', shortcut + '-new')
  await rename(shortcut + '-new', shortcut)
  assert.notEqual((await scan(claude, path)).digest, changed.digest)
})

test('unverified changes stay visible and active handles prevent a snapshot', async t => {
  const { codex, create, scan } = await fixture(t)
  const path = await create(codex)
  const draft = join(path, 'draft')
  await writeFile(draft, 'example')

  for (const busy of [draft, path]) {
    const handle = await open(busy, 'r')

    try {
      await assert.rejects(scan(codex, path), { code: 'scratch_busy' })
    } finally {
      await handle.close()
    }
  }

  const inventory = await scan(codex, path)
  assert.equal(inventory.head, null)
  assert.deepEqual(inventory.changes, [{ path: 'draft', kind: 'unverified' }])
})

test('reject repositories, hard links, shared stores and oversized change lists', async t => {
  const { claude, create, scan } = await fixture(t)
  const repo = await create(claude)
  await mkdir(join(repo, 'nested'))
  await writeFile(join(repo, 'nested', '.GIT'), 'gitdir: other')
  await assert.rejects(scan(claude, repo), { code: 'scratch_repository' })
  const bare = await create(claude)

  for (const name of ['HEAD', 'objects', 'refs']) {
    await mkdir(join(bare, name))
  }

  await assert.rejects(scan(claude, bare), { code: 'scratch_repository' })
  const linked = await create(claude)
  await writeFile(join(claude.cwd, 'outside'), 'file')
  await link(join(claude.cwd, 'outside'), join(linked, 'alias'))
  await assert.rejects(scan(claude, linked), { code: 'scratch_unsafe_object' })
  const shared = await create(claude)
  await mkdir(join(shared, '.pnpm-store'))
  await assert.rejects(scan(claude, shared), { code: 'scratch_shared_store' })
  const large = await create(claude)

  for (let i = 0; i < 129; i++) {
    await writeFile(join(large, String(i)), '')
  }

  await assert.rejects(scan(claude, large), { code: 'scratch_preview_too_large' })
})

test('recheck the session after scanning and never share an in-flight scan', async t => {
  const { options, claude } = await fixture(t)
  let reads = 0
  const { create, scan } = scratchRegistry({
    ...options,
    identifySession: async caller => ({
      ...await options.identifySession(caller), startedAt: ++reads > 2 ? 20 : 10
    })
  })
  const path = await create(claude)
  const first = scan(claude, path)
  await assert.rejects(scan(claude, path), { code: 'scratch_scanning' })
  await assert.rejects(first, { code: 'session_changed' })
  assert.equal(reads, 3)
})

test('live registry and device codec bind a decision to the original copy without removing it', async t => {
  const { options, claude, codex } = await fixture(t)
  const registry = scratchRegistry(options)
  const queue = approvalQueue(assert.fail, { registry, fitsDevice, notify: assert.fail })
  const controller = new AbortController()
  t.after(() => controller.abort())
  const listed = () => queue.summary(0x50000000, true, true)
  const heartbeat = setInterval(listed, 1000)
  t.after(() => clearInterval(heartbeat))
  listed()

  for (const actor of [claude, codex]) {
    const { id: sessionId, ...owner } = actor
    const call = input => queue.scratch({ ...owner, sessionId }, input, controller.signal)
    const send = (...bytes) => deviceApproval(queue, Buffer.from(bytes))
    const { path } = await call({ action: 'create' })
    await writeFile(join(path, 'notes'), 'test')
    const { digest } = await call({ action: 'inspect', path })
    const result = call({ action: 'delete', target: 'scratch', path, digest })
    const until = Date.now() + 10000

    while (!queue.list(true).length && Date.now() < until) {
      const done = await Promise.race([result, new Promise(resolve => setTimeout(resolve, 25))])
      assert.equal(done, undefined)
    }

    const list = await send(20, 6)
    assert.equal(list[20], 11)
    const packet = await send(21, ...list.subarray(4, 20))
    assert.equal(packet[3], 11)
    const body = packet.subarray(21).toString('latin1').split('\n')
    assert.ok(body.includes('path ' + JSON.stringify(path)))
    assert.ok(body.includes('unverified "notes"'))
    const submitted = await send(22, ...packet.subarray(4, 20), ...Buffer.from('scratch'))
    assert.equal(submitted[3], 8)
    const response = await result
    assert.equal(response.status, 'verification_required')

    if (actor === codex) {
      await writeFile(join(path, 'notes'), 'edit')
    }

    const final = await call({ action: 'verify', path, digest, id: response.id })
    assert.equal(final.status, actor === claude ? 'approved' : 'stale')
    assert.deepEqual(await readdir(path), ['notes'])
  }
})

if (process.env.AGENTDECK_LARGE_SCRATCH === '1') {
  test('measure a large sparse dependency tree including broken links', async t => {
    const { claude, create, scan } = await fixture(t)
    const path = await create(claude)
    t.diagnostic('Synthetic root: ' + path)
    const modules = join(path, 'node_modules')
    mkdirSync(modules)

    for (let i = 0; i < 7199; i++) {
      mkdirSync(join(modules, String(i)))
    }

    for (let i = 0; i < 62618; i++) {
      const file = join(modules, String(i % 7199), 'item-' + i)
      writeFileSync(file, '')

      if (i < 1500) {
        truncateSync(file, 1024 * 1024)
      }
    }

    for (let i = 0; i < 179; i++) {
      symlinkSync('missing', join(modules, 'link-' + i))
    }

    await writeFile(join(path, 'first'), 'a')
    await writeFile(join(path, 'second'), 'b')
    const start = performance.now()
    const result = await scan(claude, path)
    t.diagnostic('Scan milliseconds: ' + Math.round(performance.now() - start))
    assert.equal(result.files, 62620)
    assert.equal(result.links, 179)
    assert.equal(result.directories, 7201)
    assert.equal(result.bytes, 1500 * 1024 * 1024 + 2)
    assert.deepEqual(result.changes.map(item => item.path), ['first', 'second'])
  })
}
