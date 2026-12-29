import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { promisify } from 'node:util'

const run = promisify(execFile)
const githubQuery = `query($owner: String!, $repo: String!, $branch: String!, $ref: String!) {
  repository(owner: $owner, name: $repo) {
    ref(qualifiedName: $ref) {
      target {
        ... on Commit {
          oid
          statusCheckRollup { state contexts(first: 50) { nodes { ... on CheckRun { status } } } }
        }
      }
    }
    pullRequests(headRefName: $branch, orderBy: { field: UPDATED_AT, direction: DESC }, first: 10) {
      nodes { number state isDraft headRefName headRefOid isCrossRepository mergeable reviewDecision }
    }
  }
}`

// Never run provider tools inside the monitored repository or load its CLI config
async function cli(name, args) {
  const binary = ['/opt/homebrew/bin/', '/usr/local/bin/', '/usr/bin/']
    .map(dir => dir + name).find(existsSync)

  if (!binary) {
    throw new Error('CLI unavailable')
  }

  const { stdout } = await run(binary, args, {
    cwd: '/', timeout: 6000, maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, GH_PROMPT_DISABLED: '1', GLAB_PROMPT_DISABLED: '1', NO_COLOR: '1' }
  })

  return stdout.trim()
}

function project(url) {
  const match = /^(?:git@([\w.-]+):|(?:https:\/\/|ssh:\/\/(?:git@)?)([\w.-]+)\/)([\w./-]+)$/.exec(url)

  if (!match) {
    return null
  }

  const host = (match[1] || match[2]).toLowerCase()
  const path = match[3].replace(/\.git$/, '')
  const parts = path.split('/')

  if (!/^[a-z0-9][a-z0-9.-]*$/.test(host) || parts.length < 2 ||
      parts.some(part => !part || part === '.' || part === '..') ||
      (host === 'github.com' && parts.length !== 2)) {
    return null
  }

  return { host, path }
}

function select(items, head) {
  const open = items.filter(item => item.state === 'open' || item.state === 'draft')

  if (open.length > 1) {
    return { state: 'multiple' }
  }

  return open[0] || items.find(item => item.sha === head) || { state: 'none' }
}

function summary(provider, review, ci) {
  const { state, number, conflict, changes } = review

  if (!['open', 'draft', 'merged', 'closed', 'none', 'multiple'].includes(state) ||
      (state !== 'none' && state !== 'multiple' && (!Number.isSafeInteger(number) || number <= 0))) {
    throw new Error('Invalid review')
  }

  return { state: 'ready', provider, review: state, number: number ?? null, ci,
    conflict: !!conflict, changes: !!changes }
}

async function github(call, path, branch, head) {
  const [owner, repo] = path.split('/')
  const response = JSON.parse(await call('gh', ['api', 'graphql', '--hostname', 'github.com',
    '-f', 'query=' + githubQuery, '-f', 'owner=' + owner, '-f', 'repo=' + repo,
    '-f', 'branch=' + branch, '-f', 'ref=refs/heads/' + branch]))

  if (response.errors?.length || !response.data?.repository) {
    throw new Error('GitHub unavailable')
  }

  const { ref, pullRequests } = response.data.repository
  const items = pullRequests.nodes.filter(pr => pr.headRefName === branch && pr.isCrossRepository === false)
    .map(pr => ({
      sha: pr.headRefOid, number: pr.number,
      state: pr.state === 'OPEN' && pr.isDraft ? 'draft' : pr.state.toLowerCase(),
      conflict: pr.state === 'OPEN' && pr.mergeable === 'CONFLICTING',
      changes: pr.state === 'OPEN' && pr.reviewDecision === 'CHANGES_REQUESTED'
    }))
  const review = select(items, head)
  const commit = ref?.target
  const checks = commit?.statusCheckRollup
  const running = checks?.contexts?.nodes.some(node => node.status === 'IN_PROGRESS')
  const states = {
    SUCCESS: 'passed', FAILURE: 'failed', ERROR: 'failed', PENDING: running ? 'running' : 'pending', EXPECTED: 'pending'
  }
  const ci = !commit ? 'none' : commit.oid !== head ? 'different' :
    checks ? states[checks.state] ?? 'unknown' : 'none'

  return summary('github', review, ci)
}

async function gitlab(call, host, path, branch, head) {
  const root = 'projects/' + encodeURIComponent(path) + '/'
  const get = async route => JSON.parse(await call('glab', ['api', '--hostname', host, '--method', 'GET', root + route]))
  const ref = encodeURIComponent(branch)
  const rows = await get('merge_requests?scope=all&order_by=updated_at&sort=desc&per_page=10&source_branch=' + ref)
  const items = rows.filter(mr => mr.source_branch === branch && mr.source_project_id &&
    mr.source_project_id === mr.target_project_id).map(mr => ({
    sha: mr.sha, number: mr.iid, state: mr.state === 'opened' ? (mr.draft ? 'draft' : 'open') : mr.state
  }))
  const review = select(items, head)
  let pipeline

  if (review.state === 'open' || review.state === 'draft') {
    const mr = await get('merge_requests/' + review.number)

    if (mr.sha !== review.sha || mr.state !== 'opened' || mr.source_branch !== branch ||
        mr.source_project_id !== mr.target_project_id || mr.iid !== review.number) {
      throw new Error('Merge request changed')
    }

    review.conflict = mr.has_conflicts || mr.detailed_merge_status === 'conflict'
    review.changes = ['discussions_not_resolved', 'requested_changes'].includes(mr.detailed_merge_status)

    if (mr.sha !== head) {
      return summary('gitlab', review, 'different')
    }

    pipeline = mr.head_pipeline
  }

  if (!pipeline) {
    const pipelines = await get('pipelines?per_page=1&ref=' + ref)
    pipeline = pipelines[0]
  }

  const states = {
    success: 'passed', failed: 'failed', canceled: 'cancelled', skipped: 'skipped', manual: 'manual',
    running: 'running', created: 'pending', pending: 'pending', preparing: 'pending',
    scheduled: 'pending', waiting_for_resource: 'pending'
  }
  const ci = !pipeline ? 'none' : pipeline.sha !== head ? 'different' : states[pipeline.status] ?? 'unknown'

  return summary('gitlab', review, ci)
}

async function lookup(git, call, root, branch, head) {
  const ref = 'refs/heads/' + branch
  const format = '--format=%(objectname)%00%(upstream:remotename)%00%(upstream:remoteref)'
  const line = await git(root, 'for-each-ref', format, ref)
  const [oid, remote, upstream] = line.trimEnd().split('\0')

  if (oid !== head || !remote || !/^\w[\w.-]*$/.test(remote) || upstream !== ref) {
    return { state: 'untracked' }
  }

  const url = (await git(root, 'remote', 'get-url', remote)).trimEnd()
  const repo = project(url)

  if (!repo) {
    return { state: 'unsupported' }
  }

  const { host, path } = repo

  if (host === 'github.com') {
    return github(call, path, branch, head)
  }

  // Never pass an arbitrary repository-controlled hostname to an authenticated client
  if (host !== 'gitlab.com' && host !== (await call('glab', ['config', 'get', 'host', '--global'])).toLowerCase()) {
    return { state: 'unsupported' }
  }

  return gitlab(call, host, path, branch, head)
}

// Only an open monitor schedules work. Never block a device reply on a provider
export function forgeMonitor(git, call = cli, now = Date.now) {
  const cache = new Map()
  let active = 0

  return ({ root, branch, head }) => {
    if (!branch || !head) {
      return { state: 'untracked' }
    }

    const key = JSON.stringify([root, branch, head])
    const previous = cache.get(key)

    if (previous && previous.until > now()) {
      return previous.value
    }

    for (const [id, entry] of cache) {
      if (entry.until <= now()) {
        cache.delete(id)
      }
    }

    if (active >= 2 || cache.size >= 64) {
      return { state: 'loading' }
    }

    const entry = { value: { state: 'loading' }, until: Infinity }
    cache.set(key, entry)
    active++
    lookup(git, call, root, branch, head).then(value => {
      entry.value = value
    }).catch(() => {
      entry.value = { state: 'unavailable' }
    }).finally(() => {
      entry.until = now() + 30000
      active--
    })

    return entry.value
  }
}
