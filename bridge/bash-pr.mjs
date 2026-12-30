import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { approvalGitFailure, checkedPullRequest } from './git.mjs'

// Parse only literal bindings at the start of a command, never evaluate shell input
const directory = /^cd (\/[\w./-]+) \|\| exit 1$/
const binding = /^ *(H|S|HEAD_SHA|SOURCE_SHA|B|M|BASE_SHA|TARGET_SHA)=([a-f0-9]{40}(?:[a-f0-9]{24})?) *(&&|;|\n)[ \n]*/
const create = /^ *gh pr create -R \$G --base ([\w./-]+) --head ([\w./-]+) --title "\$T" --body-file \$K\/([\w-]+\.md)(?=;|$)/
const checksum = / = ([a-f0-9]{64}) \]; then$/

function revisions(text) {
  const pins = {}

  for (let i = 0; i < 2; i++) {
    const match = binding.exec(text)

    if (!match) {
      break
    }

    const [, name, value, separator] = match
    const role = /^(?:H|S|HEAD_SHA|SOURCE_SHA)$/.test(name) ? 'source' : 'base'

    if (pins[role]) {
      return null
    }

    pins[role] = { variable: '$' + name, value, separator }
    text = text.slice(match[0].length)
  }

  return pins.source && text ? { ...pins, text } : null
}

// Require the projection and expected output to describe the same PR fields
function prView(test, source, base) {
  const view = /^\[ "\$\(gh pr view ([1-9]\d*) (?:-R|--repo) ([\w.-]+\/[\w.-]+) --json ([a-zA-Z,]+) /.exec(test)

  if (!view) {
    return null
  }

  const [, number, repo, fields] = view
  const values = new Map([
    ['state', 'OPEN'], ['isDraft', 'false'], ['mergeable', 'MERGEABLE'],
    ['headRefOid', source.variable], ['baseRefOid', base.variable], ['autoMergeRequest', 'null']
  ])
  const keys = fields.split(',')
  const prefix = view[0] + "--jq '[." + keys.join(',.') + "]|map(tostring)|join(\"|\")' 2>/dev/null)\" = \""

  if (!test.startsWith(prefix) || !test.endsWith('" ]') || new Set(keys).size !== keys.length) {
    return null
  }

  const expected = test.slice(prefix.length, -3).split('|')

  if (expected.length !== keys.length || !keys.includes('baseRefName') ||
      [...values.keys()].some(key => !keys.includes(key))) {
    return null
  }

  const result = { repo, number }

  for (const [i, key] of keys.entries()) {
    const value = expected[i]

    if (key === 'baseRefName' && /^[\w./-]+$/.test(value)) {
      result.base = value
    } else if (key === 'title' && /^[^"$\x60\\]+$/.test(value)) {
      result.title = value
    } else if (key === 'mergeStateStatus' && value === 'CLEAN') {
      result.clean = true
    } else if (values.get(key) !== value) {
      return null
    }
  }

  return result
}

// Each check must gate the merge via && or a recognized unconditional failure exit
function mergeChecks(text, source, base) {
  const stop = /^stop\(\) \{ echo "[\w ,:-]+\$1"; exit 1; \} *\n[ \n]*/.exec(text)

  if (stop) {
    text = text.slice(stop[0].length)
  }

  const checks = {}
  const guard = /^(\[ [^\n]+? \]) *(?:&&[ \n]*|\|\| +(exit 1|stop "[\w -]+") *(?:;|\n)[ \n]*)/

  while (text.startsWith('[ ')) {
    const match = guard.exec(text)

    if (!match || (match[2]?.startsWith('stop ') && !stop)) {
      return null
    }

    const test = match[1]
    const symbolic = /^\[ "\$\(git symbolic-ref --short HEAD\)" = ([\w./-]+) \]$/.exec(test)
    const local = /^\[ "\$\(git rev-parse (HEAD|refs\/heads\/[\w./-]+)\)" = (\$\w+) \]$/.exec(test)
    const remote = /^\[ "\$\(git ls-remote origin refs\/heads\/([\w./-]+) \| cut -f1\)" = (\$\w+) \]$/.exec(test)
    const origin = /^\[ "\$\(git remote get-url origin\)" = ((?:git@github\.com:|https:\/\/github\.com\/)[\w./-]+) \]$/.exec(test)
    let key
    let value

    if (symbolic) {
      key = 'base'
      value = symbolic[1]
    } else if (local && local[1] === 'HEAD' && local[2] === base.variable) {
      key = 'head'
      value = true
    } else if (local && local[1] !== 'HEAD' && local[2] === source.variable) {
      key = 'branch'
      value = local[1].slice('refs/heads/'.length)
    } else if (remote && [source.variable, base.variable].includes(remote[2])) {
      key = remote[2] === base.variable ? 'remoteBase' : 'remoteBranch'
      value = remote[1]
    } else if (origin) {
      key = 'origin'
      value = origin[1]
    } else if (/^\[ -z "\$\(git status --(?:short|porcelain)\)" \]$/.test(test)) {
      key = 'status'
      value = true
    } else {
      key = 'view'
      value = prView(test, source, base)
    }

    if (!value || Object.hasOwn(checks, key)) {
      return null
    }

    checks[key] = value
    text = text.slice(match[0].length)

    // A standalone echo must not break the short-circuit chain before the merge
    if (match[2]) {
      text = text.replace(/^echo "[\w ]+" *(?:;|\n)[ \n]*/, '')
    }
  }

  return { ...checks, text }
}

function parseMerge(root, { source, base, text }) {
  const checks = mergeChecks(text, source, base)

  if (!checks?.view || !checks.head || !checks.status || !checks.branch || !checks.base ||
      checks.base === checks.branch || checks.base.startsWith('-') || checks.branch.startsWith('-') ||
      checks.remoteBase !== checks.base || checks.view.base !== checks.base ||
      (checks.remoteBranch && checks.remoteBranch !== checks.branch) || source.value === base.value) {
    return null
  }

  const line = checks.text.trimEnd().replace(/^echo "[\w ]+" *&&[ \n]*/, '')
    .replace(/; echo "[\w ]*\$\?"$/, '')
  const merge = /^gh pr merge ([1-9]\d*) (?:-R|--repo) ([\w.-]+\/[\w.-]+) (--merge|--rebase) --match-head-commit (\$\w+|[a-f0-9]+)(.*)$/.exec(line)

  if (!merge || merge[1] !== checks.view.number || merge[2] !== checks.view.repo ||
      ![source.variable, source.value].includes(merge[4])) {
    return null
  }

  if (merge[3] === '--rebase') {
    if (merge[5] || !checks.view.clean || !checks.remoteBranch) {
      return null
    }
  } else {
    const message = /^ --subject "[^"$\x60\\]+" --body "([^"$\x60\\]+)"$/.exec(merge[5])

    if (!message || message[1] !== checks.view.title) {
      return null
    }
  }

  return {
    merge: true, root, repo: checks.view.repo, origin: checks.origin, branch: checks.branch,
    base: checks.base, head: source.value, target: base.value, scan: [...(root ?? '').split('/'), text].join('\n')
  }
}

export function parseBashRevisions(command) {
  const [cd, variables, checks, publish, ...rest] = command.split('\n')
  const root = directory.exec(cd)?.[1]
  const pins = revisions(root ? command.slice(cd.length + 1) : command)

  if (pins?.base) {
    return parseMerge(root, pins)
  }

  if (pins && !root && pins.source.variable === '$H' && pins.source.separator === '&&') {
    return { single: true, head: pins.source.value, scan: pins.text }
  }

  if (!root) {
    return null
  }

  const values = /^K=(\/[\w./-]+); G=([\w.-]+\/[\w.-]+); +/.exec(variables)
  const pair = values && revisions(variables.slice(values[0].length))
  const subject = pair?.base && /^T='([^'\n]{1,256})'$/.exec(pair.text)
  const pr = create.exec(publish)
  const digest = checksum.exec(checks)

  if (!subject || !pr || !digest) {
    return null
  }

  const [, folder, repo] = values
  const { source, base: destination } = pair
  const head = source.value
  const target = destination.value
  const title = subject[1]
  const [, base, branch, file] = pr
  const [, hash] = digest
  const expected = 'if [ "$(git rev-parse HEAD)" = ' + source.variable + ' ] && ' +
    '[ "$(git ls-remote origin refs/heads/' + branch + ' | cut -f1)" = ' + source.variable + ' ] && ' +
    '[ "$(git ls-remote origin refs/heads/' + base + ' | cut -f1)" = ' + destination.variable + ' ] && ' +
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
