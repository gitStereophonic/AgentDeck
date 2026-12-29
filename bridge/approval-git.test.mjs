import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtempDisposable, readdir, realpath, rename, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { approvalQueue } from './approvals.mjs'
import { deviceApproval, fitsDevice } from './device-approvals.mjs'
import { approvalGit, approvalGitFailure } from './git.mjs'

function git(cwd, ...args) {
  return execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file' }
  }).trim()
}

test('Git approvals in a workspace with nested repositories', async t => {
  const temp = await mkdtempDisposable(join(tmpdir(), 'agentdeck-git-'))
  const root = await realpath(temp.path)

  if (process.env.AGENTDECK_KEEP_TEST_DIR) {
    t.diagnostic('Git fixture: ' + root)
  } else {
    t.after(() => temp.remove())
  }

  const cwd = join(root, 'projects')
  const repo = join(cwd, 'group', 'app')
  const sibling = join(root, 'projects-other')
  const agent = { cwd, sessionId: randomUUID(), name: 'Fixture', pid: 42, kind: 'interactive', startedAt: 1 }
  const proposal = { action: 'commit', text: 'Update example', worktree: repo }
  const post = { action: 'post', target: 'Create MR in team/app', text: 'Title\nBody "quoted"\n', worktree: repo }
  async function reject(dir, path, reason = 'invalid_worktree') {
    for (const input of [proposal, post]) {
      await assert.rejects(approvalGit(dir, { ...input, worktree: path }),
        error => approvalGitFailure(error) === reason)
    }
  }

  // Fetch only HEAD into a named fixture branch even when CI checks out a detached revision
  git(root, 'init', '-q', '-b', 'empty', repo)
  git(repo, 'fetch', '-q', '--depth=1', '--no-tags', join(import.meta.dirname, '..'), 'HEAD:refs/heads/fixture')
  git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/fixture')
  git(repo, 'read-tree', 'HEAD')
  await writeFile(join(repo, 'example.txt'), 'example')
  git(repo, 'add', 'example.txt')
  git(root, 'init', '-q', sibling)
  git(cwd, 'init', '-q', 'another')

  await t.test('uses the explicit root and its index without guessing a repository', async () => {
    await reject(cwd, undefined, 'checkout_missing')
    const scope = await approvalGit(cwd, proposal)
    assert.equal(scope.root, repo)
    assert.equal(scope.branch, 'refs/heads/fixture')
    assert.deepEqual(scope.files, ['example.txt'])
    assert.equal(scope.head, git(repo, 'rev-parse', 'HEAD'))
    assert.ok(scope.registration)
    assert.deepEqual(await approvalGit(cwd, proposal), scope)
    const direct = await approvalGit(dirname(repo), proposal)
    assert.deepEqual(direct.files, scope.files)
    assert.notEqual(direct.registration, scope.registration)
  })

  await t.test('post keeps ordinary checkout defaults when selecting the same root explicitly', async () => {
    const plain = { ...post, worktree: undefined }
    const direct = await approvalGit(repo, plain)
    assert.deepEqual(direct, { root: repo, branch: 'refs/heads/fixture', head: git(repo, 'rev-parse', 'HEAD') })
    const { registration, ...scope } = await approvalGit(cwd, post)
    assert.ok(registration)
    assert.deepEqual(scope, direct)
  })

  await t.test('post binds the ADV preview to the exact repository, destination and message', async () => {
    const ready = Promise.withResolvers()
    const queue = approvalQueue(async () => [agent], {
      fitsDevice(view) {
        ready.resolve()

        return fitsDevice(view)
      }
    })
    const signal = AbortSignal.timeout(10000)
    queue.summary(0)

    for (const invalid of [{ ...post, target: '' }, { ...post, text: '' }, { ...post, worktree: 'group/app' },
      { action: 'test', worktree: repo }]) {
      assert.equal((await queue.request(agent, invalid, signal)).status, 'invalid')
    }

    const job = queue.request(agent, post, signal)
    assert.equal(await Promise.race([ready.promise, job]), undefined)
    const [{ id }] = queue.list(true)
    const request = Buffer.concat([Buffer.from([21]), Buffer.from(id.replaceAll('-', ''), 'hex')])
    const frame = await deviceApproval(queue, request)
    assert.equal(frame[3], 4)
    const lines = frame.subarray(21).toString('latin1').split('\n')

    for (const [key, value] of Object.entries({ cwd, root: repo, target: post.target, text: post.text })) {
      assert.ok(lines.includes(key + ' ' + JSON.stringify(value)))
    }

    const reply = Buffer.alloc(24)
    reply[0] = 22
    frame.copy(reply, 1, 4, 20)
    reply.write('post', 17)
    assert.equal((await deviceApproval(queue, reply))[3], 1)
    assert.equal((await job).status, 'approved')
    assert.equal((await deviceApproval(queue, reply))[3], 4)
  })

  await t.test('requires a named branch in the target even with an explicit path', async () => {
    git(repo, 'update-ref', '--no-deref', 'HEAD', git(repo, 'rev-parse', 'HEAD'))

    try {
      await reject(cwd, repo, 'detached_head')
    } finally {
      git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/fixture')
    }
  })

  await t.test('requires a canonical descendant with its own Git directory', async () => {
    const alias = join(cwd, 'alias')
    const redirected = join(cwd, 'redirected')
    const pointer = join(cwd, 'pointer')
    await symlink(repo, alias, 'dir')
    await mkdir(redirected)
    await symlink(join(repo, '.git'), join(redirected, '.git'), 'dir')
    await mkdir(pointer)
    await writeFile(join(pointer, '.git'), 'gitdir: ' + join(repo, '.git') + '\n')
    await mkdir(join(repo, 'src'))

    for (const path of [cwd, sibling, 'group/app', repo + '/', cwd + '/group/../group/app', alias,
      redirected, pointer, join(repo, 'src'), join(repo, '.git')]) {
      await reject(cwd, path)
    }

    const child = join(repo, 'child')
    git(repo, 'init', '-q', child)
    await reject(repo, child)
    await reject(cwd, child)
    await reject(cwd, join(repo, 'src'))
  })

  await t.test('keeps registered worktrees scoped to their own repository', async () => {
    const linked = join(cwd, 'linked')
    git(repo, 'worktree', 'add', '-q', '--no-checkout', '-b', 'linked', linked)
    const push = { action: 'push', target: 'origin', worktree: linked }
    git(repo, 'remote', 'add', 'origin', 'https://example.org/team/app.git')
    const scope = await approvalGit(repo, push)
    assert.equal(scope.root, linked)
    assert.equal(scope.branch, 'refs/heads/linked')
    assert.equal((await approvalGit(repo, { ...post, worktree: linked })).root, linked)
    assert.equal((await approvalGit(cwd, { ...push, worktree: repo })).root, repo)
    assert.equal((await approvalGit(linked, { ...push, worktree: repo })).root, repo)
    await reject(cwd, linked)
    await reject(repo, sibling)
  })

  await t.test('replacing .git with identical contents invalidates a post during review', async () => {
    const before = await approvalGit(cwd, proposal)
    const ready = Promise.withResolvers()
    const queue = approvalQueue(async () => [agent], { notify: (_, item) => ready.resolve(item.id) })
    const signal = AbortSignal.timeout(10000)
    const job = queue.request(agent, post, signal)
    const id = await Promise.race([ready.promise, job])
    assert.equal(typeof id, 'string')
    const original = join(root, 'old-metadata')
    const dotGit = join(repo, '.git')
    const result = await queue.review(id, async view => {
      assert.equal(view.checkout.root, repo)
      assert.equal(view.target, post.target)
      assert.equal(view.text, post.text)
      await rename(dotGit, original)
      await mkdir(dotGit)

      for (const file of await readdir(original)) {
        await rename(join(original, file), join(dotGit, file))
      }

      return { action: 'accept', content: { confirmation: 'post' } }
    }, signal)
    assert.equal(result, 'stale')
    assert.deepEqual(await job, { status: 'stale', id, action: 'post', reason: 'session_changed' })

    const after = await approvalGit(cwd, proposal)
    assert.equal(after.digest, before.digest)
    assert.notEqual(after.registration, before.registration)
  })

  await t.test('detects a replaced root even with the same Git directory and index', async () => {
    const before = await approvalGit(cwd, proposal)
    const old = join(cwd, 'old')
    await rename(repo, old)
    await mkdir(repo)
    await rename(join(old, '.git'), join(repo, '.git'))
    const after = await approvalGit(cwd, proposal)
    assert.equal(after.digest, before.digest)
    assert.notEqual(after.registration, before.registration)
  })
})
