import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { approvalGitFailure, checkedPullRequest } from './git.mjs'

// Recognize one literal preflight, never evaluate shell expansions or change the submitted command
const directory = /^cd (\/[\w./-]+) \|\| exit 1$/
const pins = /^K=(\/[\w./-]+); G=([\w.-]+\/[\w.-]+); H=([a-f0-9]{40}); M=([a-f0-9]{40}); T='([^'\n]{1,256})'$/
const create = /^ *gh pr create -R \$G --base ([\w./-]+) --head ([\w./-]+) --title "\$T" --body-file \$K\/([\w-]+\.md)(?=;|$)/
const checksum = / = ([a-f0-9]{64}) \]; then$/

// Both assignments must be consumed by the checks for the same PR and its merge
function parseMerge(command) {
  const parts = command.split(' && ')
  const source = /^S=([a-f0-9]{40})$/.exec(parts[0])
  const target = /^B=([a-f0-9]{40})$/.exec(parts[1])
  const base = /^\[ "\$\(git symbolic-ref --short HEAD\)" = ([\w./-]+) \]$/.exec(parts[2])
  const branch = /^\[ "\$\(git rev-parse refs\/heads\/([\w./-]+)\)" = \$S \]$/.exec(parts[4])
  const view = /^\[ "\$\(gh pr view ([1-9]\d*) -R ([\w.-]+\/[\w.-]+) --json /.exec(parts[7])

  if (!source || !target || !base || !branch || !view || source[1] === target[1] ||
      base[1] === branch[1] || command.includes('\n')) {
    return null
  }

  const [, number, repo] = view
  const fields = 'state,isDraft,mergeable,headRefOid,baseRefName,baseRefOid,autoMergeRequest,title'
  const query = view[0] + fields + " --jq '[." + fields.split(',').join(',.') +
    "]|map(tostring)|join(\"|\")' 2>/dev/null)\" = \"OPEN|false|MERGEABLE|$S|" + base[1] + '|$B|null|'
  const merge = 'gh pr merge ' + number + ' -R ' + repo + ' --merge --match-head-commit $S '
  const last = parts.length === 10 && /^echo "[\w ]+"$/.test(parts[8]) ? 9 : 8

  if (parts.length !== last + 1 || parts[3] !== '[ "$(git rev-parse HEAD)" = $B ]' ||
      parts[5] !== '[ -z "$(git status --short)" ]' ||
      parts[6] !== '[ "$(git ls-remote origin refs/heads/' + base[1] + ' | cut -f1)" = $B ]' ||
      !parts[7].startsWith(query) || !parts[7].endsWith('" ]') || !parts[last].startsWith(merge)) {
    return null
  }

  const title = parts[7].slice(query.length, -3)
  const message = /^--subject "([^"$\x60\\]+)" --body "([^"$\x60\\]+)"(?:; echo "[\w ]*\$\?")?$/.exec(parts[last].slice(merge.length))

  if (!message || message[2] !== title) {
    return null
  }

  return {
    merge: true, repo, branch: branch[1], base: base[1], head: source[1], target: target[1],
    scan: parts.slice(2).join(' && ')
  }
}

export function parsePullRequest(command) {
  if (command.startsWith('S=')) {
    return parseMerge(command)
  }

  if (!command.startsWith('cd ')) {
    return null
  }

  const [cd, variables, checks, publish, ...rest] = command.split('\n')
  const path = directory.exec(cd)
  const values = pins.exec(variables)
  const pr = create.exec(publish)
  const digest = checksum.exec(checks)

  if (!path || !values || !pr || !digest) {
    return null
  }

  const [, root] = path
  const [, folder, repo, head, target, title] = values
  const [, base, branch, file] = pr
  const [, hash] = digest
  const expected = 'if [ "$(git rev-parse HEAD)" = $H ] && ' +
    '[ "$(git ls-remote origin refs/heads/' + branch + ' | cut -f1)" = $H ] && ' +
    '[ "$(git ls-remote origin refs/heads/' + base + ' | cut -f1)" = $M ] && ' +
    '[ "$(gh pr list -R $G --head ' + branch + ' --state all --json number -q length)" = 0 ] && ' +
    '[ "$(shasum -a 256 < $K/' + file + ' | cut -d\' \' -f1)" = ' + hash + ' ]; then'

  if (checks !== expected || base === branch || branch.startsWith('-') || base.startsWith('-')) {
    return null
  }

  // Keep all other values under the normal secret checks, including the title and verification commands
  const tail = rest.join('\n')
    .replace(/^N=(?=\$\(jq -r '\.\[0\]\.number' \$K\/[\w-]+\.json\); gh api repos\/\$G\/pulls\/\$N(?: |$))/m, '')
    .replace(/(?:^|; )stat -f '(?:[a-z]+=%[izlm] ){1,7}[a-z]+=%[izlm]'(?= )/gm, match => match.replaceAll('=', ' '))
  const scan = [...root.split('/'), ...folder.split('/'), repo, title, checks.replace(hash, ''), publish, tail].join('\n')

  return { root, folder, repo, head, target, branch, base, file, hash, scan }
}

async function bodyIdentity({ folder, file, hash }) {
  const uid = process.getuid()
  const roots = await Promise.all(['/tmp', tmpdir()].map(path => realpath(path)))
  const prefix = roots.map(root => join(root, 'claude-' + uid, 's') + '/').find(dir => folder.startsWith(dir))

  if (!prefix || !/^\d{1,20}\/scratchpad(?:\/[\w-]{1,32})?$/.test(folder.slice(prefix.length))) {
    return null
  }

  const path = join(folder, file)

  if (await realpath(path) !== path) {
    return null
  }

  const info = await lstat(path, { bigint: true })

  if (!info.isFile() || info.uid !== BigInt(uid) || (info.mode & 0o022n) || info.nlink !== 1n ||
      info.size > 65536n || info.size === 0n) {
    return null
  }

  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)

  try {
    const same = stat => stat.dev === info.dev && stat.ino === info.ino && stat.ctimeNs === info.ctimeNs
    const buffer = Buffer.alloc(Number(info.size))

    if (!same(await handle.stat({ bigint: true })) || (await handle.read(buffer)).bytesRead !== buffer.length ||
        createHash('sha256').update(buffer).digest('hex') !== hash ||
        !same(await lstat(path, { bigint: true })) || await realpath(path) !== path) {
      return null
    }

    return [info.dev, info.ino, info.ctimeNs].map(String)
  } finally {
    await handle.close()
  }
}

export async function verifyPullRequest(cwd, pr) {
  const tree = await checkedPullRequest(cwd, pr).catch(error => ({
    reason: approvalGitFailure(error) === 'invalid_worktree' ? 'worktree_unverified' : 'revision_unverified'
  }))

  if (tree.reason || pr.merge) {
    return tree
  }

  const body = await bodyIdentity(pr).catch(() => null)

  return body ? { registration: JSON.stringify([tree.registration, body]) } : { reason: 'body_unverified' }
}
