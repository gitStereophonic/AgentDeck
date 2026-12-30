import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir, readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { claudeFile } from './activity.mjs'
import { address } from './delivery.mjs'
import { deletionScope } from './approval-files.mjs'
import { forgeMonitor } from './git-forge.mjs'

const run = promisify(execFile)
const home = homedir()
const env = {
  HOME: home, PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_ALLOW_PROTOCOL: '',
  GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0'
}

async function git(cwd, ...args) {
  const { stdout } = await run('/usr/bin/git', [
    '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args
  ], { cwd, env, timeout: 2500, maxBuffer: 4 * 1024 * 1024 })

  return stdout
}

export async function matchesCheckoutHead(cwd, revision) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) {
    return false
  }

  const head = await git(cwd, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}')

  return head.trimEnd() === revision
}

// Verify literal PR pins locally without contacting the remote or running the proposed shell
export async function checkedPullRequest(cwd, { root, repo, origin, branch, base, head, target, merge }) {
  const session = await locate(cwd)

  if (!session) {
    return { reason: 'worktree_unverified' }
  }

  const tree = await requestedTree(cwd, session, root ?? session.root)
  const read = async (...args) => (await git(tree.root, ...args)).trimEnd()
  const remote = await read('remote', 'get-url', '--all', 'origin').catch(() => '')
  const slug = remote.replace(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)/i, '')

  if ((origin && origin !== remote) || slug === remote || slug.replace(/\.git$/, '').toLowerCase() !== repo.toLowerCase()) {
    return { reason: 'remote_unverified' }
  }

  if (await read('symbolic-ref', '--quiet', 'HEAD') !== 'refs/heads/' + (merge ? base : branch) ||
      await branchTip(read, 'refs/heads/' + branch) !== head ||
      await branchTip(read, (merge ? 'refs/heads/' : 'refs/remotes/origin/') + base) !== target ||
      !await matchesCheckoutHead(tree.root, merge ? target : head)) {
    return { reason: 'revision_unverified' }
  }

  return { registration: tree.registration }
}

async function locate(cwd) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd) || cwd.includes('\0')) {
    return null
  }

  try {
    const paths = await git(cwd, 'rev-parse', '--show-toplevel', '--path-format=absolute',
      '--git-common-dir', '--absolute-git-dir')
    const [root, common, gitDir, end] = paths.split('\n')

    if (end !== '' || !isAbsolute(root) || !isAbsolute(common) || !isAbsolute(gitDir) ||
        root === home || root === sep) {
      return null
    }

    const primary = basename(common) === '.git' ? dirname(common) : root

    return { root, common, gitDir, repository: basename(primary), worktree: root === primary ? null : basename(root) }
  } catch (error) {
    if (/^fatal: not a git repository\b/m.test(error.stderr) || error.code === 'ENOTDIR') {
      return null
    }

    throw error
  }
}

// A background status check must not run external clean or process filters
async function filterOverrides(root) {
  try {
    const names = await git(root, 'config', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|process)$')

    return names.split('\0').filter(Boolean).flatMap(name => ['-c', name + '='])
  } catch (error) {
    if (error.code === 1 && !/^(fatal|error):/m.test(error.stderr)) {
      return []
    }

    throw error
  }
}

const revision = Symbol('local Git revision')

function parseStatus(output, root) {
  const rows = output.split('\0')
  const counts = { changed: 0, staged: 0, unstaged: 0, untracked: 0, conflicts: 0 }
  let branch, head, ahead = null, behind = null
  let upstream = false

  for (let i = 0; i < rows.length; i++) {
    const line = rows[i]

    if (line.startsWith('# branch.head ')) {
      branch = line.slice(14)
    } else if (line.startsWith('# branch.oid ')) {
      head = line.slice(13)
    } else if (line.startsWith('# branch.upstream ')) {
      upstream = true
    } else if (line.startsWith('# branch.ab ')) {
      const match = line.match(/^# branch\.ab \+(\d+) -(\d+)$/)

      if (match) {
        ahead = Number(match[1])
        behind = Number(match[2])
      }
    } else if (line.startsWith('1 ') || line.startsWith('2 ')) {
      counts.changed++
      counts.staged += Number(line[2] !== '.')
      counts.unstaged += Number(line[3] !== '.')

      if (line[0] === '2') {
        // The original name of a rename or copy occupies the next NUL-delimited field
        i++
      }
    } else if (line.startsWith('? ')) {
      counts.changed++
      counts.untracked++
    } else if (line.startsWith('u ')) {
      counts.changed++
      counts.conflicts++
    }
  }

  if (!branch || !head) {
    throw new Error('Missing Git branch information')
  }

  return {
    [revision]: { root, head: head === '(initial)' ? null : head },
    branch: branch === '(detached)' ? null : branch,
    head: head === '(initial)' ? null : head.slice(0, 8),
    upstream, ahead, behind, ...counts
  }
}

async function inspect({ root, repository, worktree }) {
  const overrides = await filterOverrides(root)
  const output = await git(root, ...overrides, 'status', '--porcelain=v2', '-z', '--branch',
    '--ahead-behind', '--renames', '--untracked-files=all', '--ignore-submodules=dirty')

  return { state: 'ready', repository, worktree, ...parseStatus(output, root), checkedAt: Date.now() }
}

// Only deliberate, fixed codes can cross the approval channel
const gitFailures = new Set([
  'checkout_missing', 'detached_head', 'invalid_remote', 'git_busy', 'dirty_worktree',
  'already_merged', 'empty_index', 'empty_diff', 'unreadable_diff', 'diff_changed', 'invalid_worktree',
  'invalid_deletion', 'branch_in_use', 'invalid_review', 'invalid_branch', 'merge_mismatch', 'unresolved_merge'
])

class ApprovalGitError extends Error {}

export function approvalGitFailure(error) {
  return error instanceof ApprovalGitError && gitFailures.has(error.message) ? error.message : 'git_unavailable'
}

// A timeout while reading a ref or worktree says nothing about its identity
function checkAvailability(error) {
  if (error?.killed || error?.name === 'TimeoutError' ||
      ['ETIMEDOUT', 'EAGAIN', 'EBUSY', 'EMFILE', 'ENFILE', 'EINTR'].includes(error?.code)) {
    throw error
  }
}

// Consult the session's registry before running Git in a requested directory
async function registeredTree(session, path) {
  const records = await git(session.root, 'worktree', 'list', '--porcelain', '-z')
  const entries = records.split('\0\0').map(record => record.split('\0'))
    .filter(fields => fields[0] === 'worktree ' + path)

  if (entries.length !== 1 || entries[0].some(field => /^(bare|prunable)( |$)/.test(field)) ||
      await realpath(path) !== path) {
    throw new ApprovalGitError('invalid_worktree')
  }

  const tree = await locate(path)

  if (!tree || tree.root !== path || tree.common !== session.common ||
      await realpath(tree.gitDir) !== tree.gitDir) {
    throw new ApprovalGitError('invalid_worktree')
  }

  // A substituted .git file could point to another index in the same repository
  if (tree.gitDir !== tree.common) {
    if (dirname(tree.gitDir) !== join(tree.common, 'worktrees')) {
      throw new ApprovalGitError('invalid_worktree')
    }

    const backlink = await readFile(join(tree.gitDir, 'gitdir'), 'utf8')

    if (resolve(tree.gitDir, backlink.replace(/\r?\n$/, '')) !== join(path, '.git')) {
      throw new ApprovalGitError('invalid_worktree')
    }
  } else if (tree.gitDir !== join(path, '.git')) {
    throw new ApprovalGitError('invalid_worktree')
  }

  return tree
}

// A session outside Git may select one exact checkout, never search for candidates
async function workspaceTree(cwd, path) {
  if (cwd === home || cwd === sep || !path.startsWith(cwd + sep) ||
      /(?:^|\/)\.git(?:\/|$)/i.test(path) || resolve(path) !== path ||
      await realpath(cwd) !== cwd || await realpath(path) !== path) {
    throw new ApprovalGitError('invalid_worktree')
  }

  // Do not cross another checkout or a broken Git pointer on the way down
  for (let parent = dirname(path); parent === cwd || parent.startsWith(cwd + sep); parent = dirname(parent)) {
    const marker = await lstat(join(parent, '.git')).catch(error => {
      if (error.code !== 'ENOENT') {
        throw error
      }
    })

    if (marker) {
      throw new ApprovalGitError('invalid_worktree')
    }
  }

  const gitDir = join(path, '.git')

  if (!(await lstat(gitDir)).isDirectory()) {
    throw new ApprovalGitError('invalid_worktree')
  }

  const tree = await locate(path)

  if (tree?.root !== path || tree.gitDir !== gitDir || tree.common !== gitDir) {
    throw new ApprovalGitError('invalid_worktree')
  }

  return tree
}

async function requestedTree(cwd, session, path) {
  const tree = session ? await registeredTree(session, path) : await workspaceTree(cwd, path)
  const dirs = session ? [cwd, session.common, session.gitDir] : [cwd]
  const marker = join(tree.root, '.git')
  const paths = new Set([...dirs, tree.root, marker, tree.gitDir])
  const identity = await Promise.all([...paths].map(async dir => {
    const info = await lstat(dir, { bigint: true })

    if (dir === marker && (tree.gitDir === marker ? !info.isDirectory() : !info.isFile())) {
      throw new ApprovalGitError('invalid_worktree')
    }

    return [dir, String(info.dev), String(info.ino), String(info.birthtimeNs)]
  }))

  return { ...tree, registration: JSON.stringify(identity) }
}

async function pushRemote(read, name) {
  const remote = await read('remote', 'get-url', '--push', '--all', name).catch(error => {
    if (error.code === 2) {
      throw new ApprovalGitError('invalid_remote')
    }

    throw error
  })

  if (!/^(?:https:\/\/|ssh:\/\/(?:git@)?|git@)[\w.-]+[:/][\w./-]+$/.test(remote)) {
    throw new ApprovalGitError('invalid_remote')
  }

  return remote
}

async function branchTip(read, ref) {
  try {
    await read('check-ref-format', ref)
    const symbolic = await read('symbolic-ref', '--quiet', ref).catch(error => {
      if (error.code === 1) {
        return null
      }

      throw error
    })

    if (!symbolic) {
      return await read('show-ref', '--verify', '--hash', ref)
    }
  } catch (error) {
    checkAvailability(error)
    // Invalid or absent refs cannot identify a branch for this decision
  }

  throw new ApprovalGitError('invalid_branch')
}

const commitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

export function validFocus(target, paths) {
  if (typeof target !== 'string' || (!commitId.test(target) &&
      (!/^origin\/[\w./-]+$/.test(target) || target.includes('..')))) {
    return false
  }

  if (paths === undefined) {
    return commitId.test(target)
  }

  return Array.isArray(paths) && paths.length > 0 && paths.length <= 64 && new Set(paths).size === paths.length &&
    paths.every(path => typeof path === 'string' && path.length <= 512 && path === path.trim() &&
      /^[\p{L}\p{N}_. @+/-]+$/u.test(path) && !path.startsWith('-') &&
      path.split('/').every(part => part && part !== '.' && part !== '..'))
}

// A follow-up can use the full budget without authorizing another full review
async function reviewScope(read, branch, target, text, focused) {
  const cycles = /^STATUS: BLOCKED\nThe (.+) have used their \d+ automatic cycles \(\d+ runs so far\)\.$/
  const runs = /^STATUS: BLOCKED\n\d+ (.+) already ran in cycle \d+(?:: the review and its one automatic follow-up)?\.$/
  const label = cycles.exec(text)?.[1] ?? runs.exec(text)?.[1]
  const budget = /^(full|focused) reviews of task '([^'\n]+)'( \(a focused check after the full review counts here\))?$/.exec(label)

  if (!budget || (budget[3] && budget[1] !== 'full') || focused !== (budget[1] === 'focused' || Boolean(budget[3]))) {
    throw new ApprovalGitError('invalid_review')
  }

  const name = branch.slice('refs/heads/'.length)
  const task = budget[2]
  const defaultRef = await read('symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD').catch(error => {
    if (error.code !== 1) {
      throw error
    }

    return ''
  })
  const ticket = name.toUpperCase().match(/[A-Z][A-Z0-9]+-\d+/)?.[0]
  const isDefault = ['main', 'master', 'develop'].includes(name) || defaultRef === 'refs/remotes/origin/' + name

  if (!task || task.trim() !== task || task.length > 200 ||
      (ticket ? task !== ticket : !isDefault && task !== name)) {
    throw new ApprovalGitError('invalid_review')
  }

  if (focused && commitId.test(target)) {
    // A remote with this exact name makes the helper classify the run as full
    const remote = await read('rev-parse', '--verify', '--quiet', 'refs/remotes/' + target).catch(error => {
      if (error.code !== 1) {
        throw error
      }

      return null
    })

    const base = await read('rev-parse', '--verify', '--quiet', '--end-of-options', target + '^{commit}')
      .catch(error => {
        checkAvailability(error)
        throw new ApprovalGitError('invalid_review')
      })

    if (remote || base !== target) {
      throw new ApprovalGitError('invalid_review')
    }

    return { task, base, runs: 1 }
  }

  const base = await branchTip(read, 'refs/remotes/' + target)

  if (await read('rev-parse', '--verify', '--end-of-options', target + '^{commit}') !== base) {
    throw new ApprovalGitError('invalid_review')
  }

  return { task, base, runs: 1 }
}

async function fileTargets(root, text) {
  return await deletionScope(root, text).catch(error => {
    checkAvailability(error)
    throw new ApprovalGitError('invalid_deletion')
  })
}

// A prepared merge must have exactly one parent in addition to HEAD
async function checkMergeHead(dir, source) {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  const file = await open(join(dir, 'MERGE_HEAD'), flags)

  try {
    const info = await file.stat()

    if (!info.isFile() || info.size !== source.length + 1 ||
        await file.readFile('utf8') !== source + '\n') {
      throw new ApprovalGitError('merge_mismatch')
    }
  } finally {
    await file.close()
  }
}

export function acceptsWorktree(action) {
  return ['commit', 'push', 'merge', 'post', 'delete', 'approve full', 'approve focused'].includes(action)
}

// Always read the live checkout, never the cached dashboard summary
export async function approvalGit(cwd, { action, target, text, worktree, paths }) {
  const focused = action === 'approve focused'

  if (focused ? !validFocus(target, paths) : paths !== undefined) {
    throw new ApprovalGitError('invalid_review')
  }

  const session = await locate(cwd)

  let tree = session

  if (worktree !== undefined) {
    if (!acceptsWorktree(action)) {
      throw new ApprovalGitError('invalid_worktree')
    }

    tree = await requestedTree(cwd, session, worktree).catch(error => {
      checkAvailability(error)
      throw new ApprovalGitError('invalid_worktree')
    })
  } else if (!session) {
    if (action === 'delete' && target === 'paths') {
      return { root: cwd, ...await fileTargets(cwd, text) }
    }

    throw new ApprovalGitError('checkout_missing')
  }

  const { root } = tree
  const read = async (...args) => (await git(root, ...args)).trimEnd()
  const branch = await read('symbolic-ref', '--quiet', 'HEAD').catch(error => {
    if (error.code === 1) {
      throw new ApprovalGitError('detached_head')
    }

    throw error
  })
  const head = await read('rev-parse', '--verify', 'HEAD^{commit}')
  const scope = { root, branch, head }

  if (tree.registration) {
    scope.registration = tree.registration
  }

  if (action === 'post') {
    return scope
  }

  if (action === 'push') {
    // A single non-force push of the current branch to the same branch name
    return { ...scope, remote: await pushRemote(read, target) }
  }

  const metadata = await readdir(tree.gitDir)
  const merging = metadata.includes('MERGE_HEAD')

  if ((merging && action !== 'merge') ||
      ['CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer']
        .some(name => metadata.includes(name))) {
    throw new ApprovalGitError('git_busy')
  }

  let range

  if (action === 'delete') {
    if (target === 'paths') {
      return { ...scope, ...await fileTargets(root, text) }
    }

    const tip = await branchTip(read, text)

    if (target === 'remote-branch') {
      const remote = await pushRemote(read, text.split('/')[2])

      return { ...scope, tip, remote }
    }

    const records = await read('worktree', 'list', '--porcelain', '-z')

    if (records.split('\0').includes('branch ' + text)) {
      throw new ApprovalGitError('branch_in_use')
    }

    return { ...scope, tip }
  }

  if (action === 'merge' || action === 'approve full' || focused) {
    const status = await inspect(tree)

    if (merging && (status.conflicts || await read('ls-files', '--unmerged', '-z'))) {
      throw new ApprovalGitError('unresolved_merge')
    }

    if (status.unstaged || status.untracked || status.conflicts || (!merging && status.changed)) {
      throw new ApprovalGitError('dirty_worktree')
    }

    if (action === 'approve full' || focused) {
      Object.assign(scope, await reviewScope(read, branch, target, text, focused))
      const base = focused ? await read('merge-base', scope.base, head) : await read('merge-base', head, scope.base)

      if (focused) {
        if (commitId.test(target) && base !== target) {
          throw new ApprovalGitError('invalid_review')
        }

        scope.mergeBase = base
      }

      range = [base, head]
    } else {
      scope.source = await read('rev-parse', '--verify', '--end-of-options', target + '^{commit}')
      const base = await read('merge-base', head, scope.source)

      if (base === scope.source) {
        throw new ApprovalGitError('already_merged')
      }

      if (merging) {
        await checkMergeHead(tree.gitDir, scope.source)
        scope.mergeMode = 'staged'
        range = ['--cached', head]
      } else {
        range = [base, scope.source]
      }
    }
  } else if (action === 'commit') {
    range = ['--cached', head]
  } else {
    throw new Error('Unsupported action')
  }

  const args = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames',
    '--ignore-submodules=none', ...range]
  const selection = ['--', ...(paths ?? []).map(path => ':(literal)' + path)]
  const raw = await git(root, ...args, '--raw', '--no-abbrev', '-z', ...selection)

  if (!raw) {
    throw new ApprovalGitError(action === 'commit' ? 'empty_index' : 'empty_diff')
  }

  const stat = await read(...args, '--stat=120', ...selection)
  const names = await git(root, ...args, '--name-only', '-z', ...selection)

  if (raw.includes('\ufffd')) {
    throw new ApprovalGitError('unreadable_diff')
  }

  const files = names.split('\0').slice(0, -1)

  if (paths && (files.length !== paths.length || !files.every(file => paths.includes(file)))) {
    throw new ApprovalGitError('invalid_review')
  }

  if (!stat || raw !== await git(root, ...args, '--raw', '--no-abbrev', '-z', ...selection)) {
    throw new ApprovalGitError('diff_changed')
  }

  if (focused && (head !== await read('rev-parse', '--verify', 'HEAD^{commit}') ||
      branch !== await read('symbolic-ref', '--quiet', 'HEAD') ||
      scope.base !== await read('rev-parse', '--verify', '--end-of-options', target + '^{commit}'))) {
    throw new ApprovalGitError('diff_changed')
  }

  if (merging) {
    await checkMergeHead(tree.gitDir, scope.source)

    if (head !== await read('rev-parse', '--verify', 'HEAD^{commit}') ||
        branch !== await read('symbolic-ref', '--quiet', 'HEAD') ||
        scope.source !== await read('rev-parse', '--verify', '--end-of-options', target + '^{commit}')) {
      throw new ApprovalGitError('diff_changed')
    }
  }

  return { ...scope, files, stat,
    digest: createHash('sha256').update(raw).digest('hex') }
}

// For projectless chats, consider only recorded working directories and completed edits
function codexFolders(id) {
  const root = process.env.CODEX_HOME || join(home, '.codex')
  const db = new DatabaseSync(join(root, 'thread_history_1.sqlite'), { readOnly: true })

  try {
    const rows = db.prepare(`
      WITH recent AS (
        SELECT item_type, item_json, rollout_ordinal FROM thread_items
        WHERE thread_id = ? AND item_type IN ('commandExecution', 'fileChange')
          AND json_extract(item_json, '$.status') = 'completed'
        ORDER BY rollout_ordinal DESC LIMIT 30
      )
      SELECT json_extract(r.item_json, '$.cwd') AS cwd, json_extract(c.value, '$.path') AS path
      FROM recent r LEFT JOIN json_each(r.item_json, '$.changes') c ON r.item_type = 'fileChange'
      ORDER BY r.rollout_ordinal DESC LIMIT 100
    `).all(id)

    return rows.map(({ path, cwd }) => typeof path === 'string' ? dirname(path) : cwd)
  } finally {
    db.close()
  }
}

async function claudeFolders(id, cwd) {
  const root = process.env.CLAUDE_CONFIG_DIR || join(home, '.claude')
  const path = await claudeFile(root, id, cwd).catch(() => null)

  if (!path) {
    return []
  }

  const file = await open(path, 'r')

  try {
    const { size } = await file.stat()
    const buffer = Buffer.alloc(Math.min(size, 512 * 1024))
    const { bytesRead } = await file.read(buffer, 0, buffer.length, size - buffer.length)
    const edits = new Map()
    const folders = []

    for (const line of buffer.toString('utf8', 0, bytesRead).split('\n')) {
      let row

      try {
        row = JSON.parse(line)
      } catch {
        continue
      }

      if (row.sessionId !== id || row.isSidechain || !Array.isArray(row.message?.content)) {
        continue
      }

      for (const block of row.message.content) {
        if (block.type === 'tool_use' && ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(block.name)) {
          edits.set(block.id, block.input?.file_path ?? block.input?.notebook_path)
        } else if (block.type === 'tool_result' && !block.is_error) {
          const path = edits.get(block.tool_use_id)

          if (typeof path === 'string') {
            folders.push(dirname(path))
          }
        }
      }
    }

    return folders.reverse()
  } finally {
    await file.close()
  }
}

async function resolveSession({ agent, id, cwd }, folder, status) {
  const direct = await folder(cwd)

  if (direct) {
    return { ...await status(direct), source: 'cwd' }
  }

  const paths = agent === 0 ? await claudeFolders(id, cwd) : codexFolders(id)
  const hints = paths.filter(path => typeof path === 'string' && path.startsWith(home + sep))
  let match

  for (const path of [...new Set(hints)].slice(0, 12)) {
    const resolved = await realpath(path).catch(() => null)

    if (!resolved?.startsWith(home + sep)) {
      continue
    }

    const candidate = await folder(resolved)

    if (!candidate) {
      continue
    }

    if (match && candidate.root !== match.root) {
      return { state: 'ambiguous' }
    }

    match = candidate
  }

  return match ? { ...await status(match), source: 'activity' } : { state: 'none' }
}

function oncePerKey(cache, key, load) {
  if (!cache.has(key)) {
    cache.set(key, load())
  }

  return cache.get(key)
}

const latest = new Map()
let refreshAfter = 0
const monitor = forgeMonitor(git)

// Resolve only the session key from the authenticated request, never a supplied URL
export function deviceGit(lists, agent, key) {
  const matches = lists[agent]?.filter(row => row.key === key)
  const local = matches?.length === 1 ? matches[0].git : null

  if (local?.state !== 'ready') {
    return local ?? { state: 'unavailable' }
  }

  const { [revision]: checkout, ...snapshot } = local

  return { ...snapshot, forge: monitor({ ...checkout, branch: local.branch }) }
}

async function refresh(jobs) {
  const paths = new Map()
  const worktrees = new Map()
  const folder = cwd => oncePerKey(paths, cwd, () => locate(cwd))
  const status = tree => oncePerKey(worktrees, tree.root, () => inspect(tree))

  async function worker() {
    for (let job = jobs.shift(); job; job = jobs.shift()) {
      try {
        const value = await resolveSession(job, folder, status)
        latest.set(job.key, { value, time: Date.now() })
      } catch {
        latest.set(job.key, { value: { state: 'unavailable' }, time: Date.now() })
      }
    }
  }

  await Promise.all([worker(), worker(), worker()])
}

// Never hold up /sessions, inbox reads or command delivery while Git scans a worktree
export function withGit(lists) {
  const now = Date.now()
  const jobs = []

  for (const [agent, rows] of lists.entries()) {
    for (const row of rows || []) {
      const { id, cwd } = row[address]
      const key = JSON.stringify([agent, row.key, cwd])
      const item = latest.get(key)
      row.git = item && now - item.time < 15000 ? item.value : { state: 'loading' }
      jobs.push({ key, agent, id, cwd })
    }
  }

  if (now >= refreshAfter) {
    refreshAfter = Infinity
    const active = new Set(jobs.map(job => job.key))

    for (const key of latest.keys()) {
      if (!active.has(key)) {
        latest.delete(key)
      }
    }

    refresh(jobs).finally(() => {
      refreshAfter = Date.now() + 5000
    })
  }

  return lists
}
