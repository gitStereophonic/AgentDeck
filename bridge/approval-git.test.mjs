import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtempDisposable, readdir, realpath, rename, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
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
  const proposal = { action: 'commit', text: 'Update example', worktree: repo }
  const reject = (dir, path, reason = 'invalid_worktree') => assert.rejects(
    approvalGit(dir, { ...proposal, worktree: path }), error => approvalGitFailure(error) === reason)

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
    assert.equal((await approvalGit(cwd, { ...push, worktree: repo })).root, repo)
    assert.equal((await approvalGit(linked, { ...push, worktree: repo })).root, repo)
    await reject(cwd, linked)
    await reject(repo, sibling)
  })

  await t.test('detects a replaced Git directory even with identical index contents', async () => {
    const before = await approvalGit(cwd, proposal)
    const original = join(root, 'old-metadata')
    const dotGit = join(repo, '.git')
    await rename(dotGit, original)
    await mkdir(dotGit)

    for (const file of await readdir(original)) {
      await rename(join(original, file), join(dotGit, file))
    }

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
