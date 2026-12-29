import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { forgeMonitor } from './git-forge.mjs'
import { deviceGit } from './git.mjs'

const head = 'a'.repeat(40)
const other = head.slice(0, -1) + 'b'
const branch = 'topic/issue-1'
const tree = { root: '/demo', branch, head }
const gh = 'git@github.com:team/project.git'
const gl = 'https://gitlab.com/group/sub/project.git'
const pr = { number: 5, state: 'OPEN', isCrossRepository: false, headRefName: branch, headRefOid: head }
const mr = { iid: 9, source_branch: branch, state: 'opened', source_project_id: 2, target_project_id: 2, sha: head }

function git(url, oid = head, tracked = branch) {
  return async (root, cmd) => cmd === 'remote' ? url : [oid, 'origin', 'refs/heads/' + tracked].join('\0')
}

function github(nodes, state, oid = head) {
  const contexts = { nodes: [{ status: 'IN_PROGRESS' }] }
  const target = { oid, statusCheckRollup: state && { state, contexts } }

  return JSON.stringify({ data: { repository: { ref: { target }, pullRequests: { nodes } } } })
}

async function read(monitor, context = tree) {
  assert.equal(monitor(context).state, 'loading')
  await flush()

  return monitor(context)
}

test('GitHub matches the branch and project, even with a fork of the same name', async t => {
  const call = t.mock.fn(() => github([
    { ...pr, number: 8, isCrossRepository: true },
    { ...pr, number: 9, headRefName: 'other' },
    { ...pr, isDraft: true, mergeable: 'CONFLICTING', reviewDecision: 'CHANGES_REQUESTED' }
  ], 'PENDING'))
  const info = await read(forgeMonitor(git(gh), call))
  assert.deepEqual(info, { state: 'ready', provider: 'github', review: 'draft', number: 5,
    conflict: true, changes: true, ci: 'running' })
  const [tool, args] = call.mock.calls[0].arguments
  assert.equal(tool, 'gh')
  assert.ok(args.includes('owner=team') && args.includes('repo=project'))
  assert.ok(args.includes('ref=refs/heads/' + branch))
})

test('only the full revision can match a closed PR or a green check', async () => {
  const merged = { ...pr, state: 'MERGED' }
  const exact = await read(forgeMonitor(git(gh), () => github([merged], 'SUCCESS')))
  assert.equal(exact.review, 'merged')
  assert.equal(exact.ci, 'passed')
  const old = await read(forgeMonitor(git(gh), () => github([{ ...merged, headRefOid: other }], 'SUCCESS', other)))
  assert.equal(old.review, 'none')
  assert.equal(old.ci, 'different')
  const many = await read(forgeMonitor(git(gh), () => github([pr, { ...pr, number: 7 }], 'FAILURE')))
  assert.equal(many.review, 'multiple')
  assert.equal(many.number, null)
  assert.equal(many.ci, 'failed')
})

test('GitLab encodes nested groups and uses the pipeline of the matching MR', async t => {
  const call = t.mock.fn((name, args) => JSON.stringify(args.at(-1).endsWith('/9')
    ? { ...mr, detailed_merge_status: 'discussions_not_resolved', head_pipeline: { sha: head, status: 'failed' } }
    : [{ ...mr, source_project_id: 3 }, mr]))
  const info = await read(forgeMonitor(git(gl), call))
  assert.deepEqual(info, { state: 'ready', provider: 'gitlab', review: 'open', number: 9,
    changes: true, conflict: false, ci: 'failed' })
  assert.equal(call.mock.callCount(), 2)
  const [tool, args] = call.mock.calls[0].arguments
  assert.equal(tool, 'glab')
  assert.ok(args.includes('GET'))
  assert.match(args.at(-1), /^projects\/group%2Fsub%2Fproject\/merge_requests\?.*source_branch=topic%2Fissue-1$/)
})

test('GitLab can show branch CI without an MR on the configured server', async () => {
  const call = (name, args) => {
    if (args[0] === 'config') {
      return 'git.example.org'
    }

    assert.equal(args[2], 'git.example.org')

    return args.at(-1).includes('/pipelines?') ? JSON.stringify([{ sha: head, status: 'running' }]) : '[]'
  }
  const info = await read(forgeMonitor(git('ssh://git@git.example.org/group/repo.git'), call))
  assert.equal(info.review, 'none')
  assert.equal(info.ci, 'running')
})

test('GitLab does not show an outdated pipeline as passed', async () => {
  const call = (name, args) => JSON.stringify(args.at(-1).endsWith('/9')
    ? { ...mr, head_pipeline: { sha: other, status: 'success' } } : [mr])
  const info = await read(forgeMonitor(git(gl), call))
  assert.equal(info.ci, 'different')
})

test('never send credentials or queries to a repository-selected host', async t => {
  const call = t.mock.fn(() => 'gitlab.com')

  for (const url of ['https://user:password@github.com/team/project', 'file:///demo', 'git@unknown.example:org/app']) {
    assert.equal((await read(forgeMonitor(git(url), call))).state, 'unsupported')
  }

  assert.equal(call.mock.callCount(), 1)
  assert.deepEqual(call.mock.calls[0].arguments, ['glab', ['config', 'get', 'host', '--global']])
})

test('skip ambiguous sessions, detached HEAD, changed refs and a different upstream', async t => {
  const row = { key: 'sample', git: { state: 'ready' } }
  assert.equal(deviceGit([[row, row]], 0, row.key).state, 'unavailable')
  assert.equal(deviceGit([[row]], 1, row.key).state, 'unavailable')
  const call = t.mock.fn()
  assert.equal(forgeMonitor(git(gh), call)({ ...tree, branch: null }).state, 'untracked')
  assert.equal((await read(forgeMonitor(git(gh, other), call))).state, 'untracked')
  assert.equal((await read(forgeMonitor(git(gh, head, 'main'), call))).state, 'untracked')
  assert.equal(call.mock.callCount(), 0)
})

test('coalesce requests, expire cached data and ignore late results for an older HEAD', async t => {
  let now = 0
  const slow = Promise.withResolvers()
  const call = t.mock.fn(() => slow.promise)
  const current = { ...tree, head: other }
  const monitor = forgeMonitor(async (...args) => git(gh, now ? other : head)(...args), call, () => now)
  assert.equal(monitor(tree).state, 'loading')
  assert.equal(monitor(tree).state, 'loading')
  await flush()
  assert.equal(call.mock.callCount(), 1)
  now++
  call.mock.mockImplementation(() => github([], 'FAILURE', other))
  assert.equal((await read(monitor, current)).ci, 'failed')
  slow.resolve(github([pr], 'SUCCESS'))
  await flush()
  assert.equal(monitor(current).ci, 'failed')
  assert.equal(monitor(tree).ci, 'passed')
  assert.equal(call.mock.callCount(), 2)
  now += 30000
  call.mock.mockImplementation(() => { throw new Error('private detail') })
  assert.deepEqual(await read(monitor, current), { state: 'unavailable' })
})
