import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtempDisposable, readdir, realpath, rename, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { approvalQueue } from './approvals.mjs'
import { bashPermission } from './bash-permission.mjs'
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

  await t.test('focused reviews bind the helper budget, base and literal changed files', async () => {
    // Use only synthetic history in the disposable sibling, independent of CI fetch depth
    git(sibling, 'symbolic-ref', 'HEAD', 'refs/heads/features/DEMO-1')
    const snapshot = (...parents) => {
      git(sibling, 'add', '.')
      const id = git(sibling, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org',
        'commit-tree', git(sibling, 'write-tree'), ...parents, '-m', 'Fixture')
      git(sibling, 'update-ref', 'HEAD', id)

      return id
    }
    await writeFile(join(sibling, 'one.txt'), 'before\n')
    const base = snapshot()
    git(sibling, 'update-ref', 'refs/remotes/origin/main', base)
    await writeFile(join(sibling, 'one.txt'), 'after\n')
    await writeFile(join(sibling, 'two.txt'), 'new\n')
    const head = snapshot('-p', base)
    const text = "STATUS: BLOCKED\n2 focused reviews of task 'DEMO-1' already ran in cycle 1: the review and its one automatic follow-up."
    const follow = text.replace('focused reviews', 'full reviews')
      .replace(' already', ' (a focused check after the full review counts here) already')
    const check = { action: 'approve focused', target: base, text }
    const scoped = { ...check, target: 'origin/main', paths: ['two.txt'], text: follow }
    const all = await approvalGit(sibling, check)
    assert.deepEqual(all.files, ['one.txt', 'two.txt'])
    assert.deepEqual([all.task, all.base, all.mergeBase, all.head, all.runs], ['DEMO-1', base, base, head, 1])
    const part = await approvalGit(sibling, scoped)
    assert.deepEqual(part.files, scoped.paths)
    assert.notEqual(part.digest, all.digest)
    assert.doesNotMatch(part.stat, /one\.txt/)
    const cycles = "STATUS: BLOCKED\nThe focused reviews of task 'DEMO-1' have used their 3 automatic cycles (6 runs so far)."
    assert.equal((await approvalGit(sibling, { ...check, text: cycles })).digest, all.digest)
    assert.equal((await approvalGit(sibling, { ...check, text: follow })).digest, all.digest)
    const full = { action: 'approve full', target: 'origin/main', text: text.replace('focused', 'full') }
    assert.equal((await approvalGit(sibling, full)).digest, all.digest)

    for (const bad of [{ ...full, text: follow }, { ...full, text }, { ...check, text: full.text },
      { ...check, text: follow + ' Extra' }, { ...check, text: text.replace('DEMO-1', 'DEMO-2') },
      { ...check, text: follow.replace('full reviews', 'focused reviews') },
      { ...check, target: 'origin/main' }, { ...check, paths: ['two.txt', 'missing'] },
      { ...check, target: '0'.repeat(40) }]) {
      await assert.rejects(approvalGit(sibling, bad), error => approvalGitFailure(error) === 'invalid_review')
    }

    git(sibling, 'update-ref', 'refs/remotes/' + base, base)
    await assert.rejects(approvalGit(sibling, check), error => approvalGitFailure(error) === 'invalid_review')
    await writeFile(join(sibling, 'extra.txt'), 'local\n')
    await assert.rejects(approvalGit(sibling, scoped), error => approvalGitFailure(error) === 'dirty_worktree')
  })

  await t.test('a long Bash heredoc is bound to the session HEAD through the final decision', async t => {
    t.mock.method(console, 'error', () => {})
    const head = git(repo, 'rev-parse', 'HEAD')
    const prefix = 'H=' + head + ' && test "$(git rev-parse HEAD)" = "$H" && ' +
      'gh pr create --title "Sample" --body-file - <<\'EOF\'\n## Passwords\n- Tokens through CLI\nAPP_PASSWORD_FILE\n'
    const body = 'Example change for review '.repeat(5).slice(0, 100) + '\n'
    const command = (prefix + body.repeat(37)).padEnd(4512, ' ') + '\nEOF'
    assert.equal(command.length, 4516)
    assert.equal(command.split('\n').length, 43)
    const source = { ...agent, cwd: repo }
    const event = { hook_event_name: 'PermissionRequest', tool_name: 'Bash', session_id: source.sessionId,
      cwd: repo, tool_input: { command } }
    const signal = AbortSignal.timeout(5000)
    let ready
    const queue = approvalQueue(async () => [source], {
      fitsDevice: view => {
        ready.resolve()

        return fitsDevice(view)
      }
    })
    queue.summary(0x50000000)
    const call = request => queue.bash(source, request.input, signal)

    for (const input of [{ command: command.replace(head, '0'.repeat(head.length)) },
      { command: command + '\nX=private-value' }, { command, description: 'token private-value' },
      { command: command + '\nprintf ok -H "X-Custom: private-value"' }]) {
      assert.equal(await bashPermission({ ...event, tool_input: input }, assert.fail, signal), undefined)
      assert.equal((await queue.bash(source, input, signal)).status, 'fallback')
    }

    const logs = JSON.stringify(console.error.mock.calls.map(call => call.arguments))
    assert.match(logs, /bash_hook.*revision_unverified/)
    assert.match(logs, /bash_route.*revision_unverified/)
    assert.doesNotMatch(logs, /private-value|Example change/)
    assert.equal(logs.includes(head), false)

    async function open() {
      ready = Promise.withResolvers()
      const job = bashPermission(event, call, signal)
      await Promise.race([ready.promise, job])
      const [item] = queue.list(true)
      assert.ok(item)
      const request = Buffer.concat([Buffer.from([21]), Buffer.from(item.id.replaceAll('-', ''), 'hex')])
      const frame = await deviceApproval(queue, request)
      assert.equal(frame[3], 8)
      assert.ok(frame.subarray(21).toString('latin1').split('\n').includes('command ' + JSON.stringify(command)))
      const reply = Buffer.alloc(24)
      reply[0] = 22
      frame.copy(reply, 1, 4, 20)
      reply.write('bash', 17)

      return { reply, job }
    }

    const first = await open()
    assert.equal((await deviceApproval(queue, first.reply))[3], 1)
    assert.deepEqual((await first.job).hookSpecificOutput.decision, { behavior: 'allow' })
    assert.equal((await deviceApproval(queue, first.reply))[3], 4)
    const { reply, job } = await open()
    git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/unborn')

    try {
      assert.equal((await deviceApproval(queue, reply))[3], 5)
      assert.equal(await job, undefined)
      assert.equal(queue.summary().count, 0)
    } finally {
      git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/fixture')
    }
  })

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
