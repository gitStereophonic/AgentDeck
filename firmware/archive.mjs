import { sign, verify } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { compatibleImage, readPackage, releases, versions } from '../bridge/ota.mjs'
import { firstCompactBuild, firstCycleBuild } from './ota-manifest.mjs'

export const series = { major: 1, first: 12 }

export function labelFor(version) {
  return version < series.first ? 'v' + version : 'v' + series.major + '.' + (version - series.first)
}

export function releaseTag(version) {
  return 'AgentDeck-ADV/' + String(version).padStart(9, '0') + ' ' + labelFor(version)
}

function validNotes(notes) {
  return typeof notes === 'string' && notes.length <= 500 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(notes)
}

// Keep the private archive metadata separate from the ADV1 wire format
function message(info) {
  return Buffer.from('AgentDeck release notes v1\n' + JSON.stringify(info))
}

export function releaseNotes(version, hash, builtAt, notes, privateKey) {
  if (!validNotes(notes)) {
    throw new Error('Expected a single line of release notes up to 500 characters')
  }

  const info = { version, sha256: hash.toString('hex'), builtAt: builtAt.toISOString(), notes }
  const signature = sign('sha256', message(info), privateKey).toString('base64')

  return JSON.stringify({ info, signature }) + '\n'
}

function notesFor(directory, version, hash) {
  const file = new URL(version + '.json', directory)
  const stats = lstatSync(file, { throwIfNoEntry: false })

  if (!stats) {
    return null
  }

  if (!stats.isFile() || stats.size > 4096) {
    throw new Error('Invalid release metadata file')
  }

  const { info, signature } = JSON.parse(readFileSync(file, 'utf8'))
  const key = readFileSync(new URL('../ota-public.pem', directory))

  if (info.version !== version || info.sha256 !== hash || !validNotes(info.notes) ||
      new Date(info.builtAt).toISOString() !== info.builtAt ||
      !verify('sha256', message(info), key, Buffer.from(signature, 'base64'))) {
    throw new Error('Invalid release metadata')
  }

  return info
}

// A local test mark is a human observation about one exact image, never a boot decision
function marker(directory, version, hash) {
  return new URL(version + '-' + hash + '.tested', directory)
}

export function markTested(version, directory = releases) {
  const { manifest } = readPackage(version, directory)
  const file = marker(directory, version, manifest.subarray(12, 44).toString('hex'))

  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
    writeFileSync(file, '', { flag: 'wx', mode: 0o600 })
  }
}

// The service can outlive a pairing change
export function currentPair(pair, directory = releases) {
  return Buffer.isBuffer(pair) && pair.length === 32 && pair.some(Boolean) &&
    readFileSync(new URL('../key', directory)).equals(pair)
}

export function matchesDevice(build, pair, directory = releases) {
  if (!currentPair(pair, directory)) {
    return false
  }

  const host = readFileSync(new URL('../funnel', directory), 'utf8').trim().toLowerCase().replace(/\.$/, '')
  const publicKey = readFileSync(new URL('../ota-public.pem', directory), 'utf8')

  return compatibleImage(build.image, releaseTag(build.version), host, publicKey, pair)
}

// Only releases with boot self-tests, verified build metadata and an exact local test mark qualify
export function restorePackage(current, version, pair, directory = releases) {
  if (!Number.isSafeInteger(current) || current > 999999999 || !Number.isSafeInteger(version) ||
      version < series.first + 14 || version >= current ||
      (current >= firstCycleBuild && version < firstCompactBuild)) {
    return null
  }

  try {
    const build = readPackage(version, directory)
    const hash = build.manifest.subarray(12, 44)
    const hex = hash.toString('hex')
    const tested = lstatSync(marker(directory, version, hex), { throwIfNoEntry: false })

    if (!tested?.isFile() || tested.size !== 0) {
      return null
    }

    const info = notesFor(directory, version, hex)

    if (!info || !matchesDevice(build, pair, directory)) {
      return null
    }

    return { ...build, hash, date: info.builtAt.slice(0, 10) }
  } catch {
    return null
  }
}

export async function restoreList(current, pair, directory = releases) {
  const candidates = new Set()

  for (const file of readdirSync(directory, { withFileTypes: true })) {
    const match = /^([1-9]\d{0,8})-[a-f0-9]{64}\.tested$/.exec(file.name)

    if (match && file.isFile()) {
      candidates.add(Number(match[1]))
    }
  }

  const rows = []

  for (const version of [...candidates].sort((a, b) => b - a)) {
    // Let other device requests run between image checks and retain only the summary
    await yieldTurn()
    const build = restorePackage(current, version, pair, directory)

    if (build) {
      rows.push({ version, size: build.image.length, hash: Buffer.from(build.hash), date: build.date })
    }
  }

  return rows
}

function depth(value) {
  if (!/^[1-9]\d{0,8}$/.test(String(value))) {
    throw new Error('Expected a positive number of builds to keep (1–999999999)')
  }

  return Number(value)
}

const settings = directory => new URL('../ota-keep', directory)

function regular(file) {
  const stat = lstatSync(file, { throwIfNoEntry: false })

  if (stat && (!stat.isFile() || stat.nlink !== 1)) {
    throw new Error('Expected a regular file without links')
  }

  return stat
}

export function savedDepth(directory = releases) {
  const file = settings(directory)
  const stat = regular(file)

  if (!stat) {
    return 5
  }

  if (stat.size > 10) {
    throw new Error('Invalid saved OTA history depth')
  }

  return depth(readFileSync(file, 'utf8').trim())
}

export function saveDepth(value, directory = releases) {
  const keep = depth(value)
  const file = settings(directory)
  const temp = new URL('../ota-keep.tmp', directory)
  regular(file)
  writeFileSync(temp, keep + '\n', { flag: 'wx', mode: 0o600 })
  renameSync(temp, file)

  return keep
}

function inspectBuild(build, directory) {
  const row = { build, version: labelFor(build), retention: 'hold', tested: false }
  let pkg

  try {
    regular(new URL(build + '.adv', directory))
    pkg = readPackage(build, directory)
  } catch {
    return { ...row, status: 'check package' }
  }

  const hash = pkg.manifest.subarray(12, 44).toString('hex')
  const names = [build + '.adv']

  try {
    const info = notesFor(directory, build, hash)
    const mark = regular(marker(directory, build, hash))

    if (info) {
      regular(new URL(build + '.json', directory))
      names.push(build + '.json')
    }

    if (mark && mark.size !== 0) {
      return { ...row, status: 'check test mark' }
    }

    if (mark) {
      names.push(build + '-' + hash + '.tested')
    }

    const files = names.map(name => ({ name, bytes: regular(new URL(name, directory)).size }))

    return {
      ...row, status: 'signed', tested: Boolean(mark), bytes: pkg.image.length, sha256: hash, files,
      date: info?.builtAt ?? pkg.modified.toISOString(), source: info ? 'build' : 'file', notes: info?.notes ?? ''
    }
  } catch {
    return { ...row, status: 'check metadata' }
  }
}

// The newest release on the Mac may be newer than the firmware running on ADV
export function preview({ keep, current, directory = releases } = {}) {
  const limit = keep === undefined ? savedDepth(directory) : depth(keep)
  const rows = versions(directory).map(build => inspectBuild(build, directory))
  const valid = rows.filter(row => row.status === 'signed')
  const running = current === undefined ? valid[0] :
    valid.find(row => String(row.build) === String(current) || row.version === current)

  if (current !== undefined && !running) {
    throw new Error('Current ADV build missing or invalid in this archive')
  }

  const tested = valid.find(row => row.tested)
  const previous = valid.filter(row => row.tested && row.build < running?.build)
  const key = new URL('../key', directory)
  const pair = previous.length && regular(key)?.size === 32 ? readFileSync(key) : null
  const rollback = pair && previous.find(row => restorePackage(running.build, row.build, pair, directory))

  for (const [index, row] of valid.entries()) {
    const reasons = []

    if (!index) {
      reasons.push('latest')
    }

    if (row === running && current !== undefined) {
      reasons.push('current')
    }

    if (row === tested) {
      reasons.push('latest tested')
    }

    if (row === rollback) {
      reasons.push('rollback')
    } else if (row === previous[0] || (!rollback && row.tested && row.build < running.build)) {
      reasons.push('previous tested')
    }

    row.reason = reasons.join(', ') || (index < limit ? 'history' : '')
    row.retention = row.reason ? 'keep' : 'older'
  }

  const older = valid.filter(row => row.retention === 'older')
  const files = older.flatMap(row => row.files)
  const bytes = files.reduce((sum, file) => sum + file.bytes, 0)

  return { keep: limit, current: running?.build, rollback: rollback?.build, rows, files, bytes, count: older.length }
}

export function archive(keep, directory = releases) {
  return preview({ keep: keep === Infinity ? 999999999 : keep, directory }).rows
}

function showPreview(plan, directory = releases) {
  console.log('OTA archive:', fileURLToPath(directory))
  console.log('History depth:', plan.keep)
  console.table(plan.rows, ['build', 'version', 'retention', 'reason', 'tested', 'status', 'bytes'])

  for (const row of plan.rows) {
    if (row.date) {
      console.log(row.version, row.date, row.source, row.notes)
    }
  }

  if (!plan.rollback) {
    console.log('No compatible tested rollback build verified')
  }

  console.log('Candidates:', plan.count, 'builds,', plan.files.length, 'files')

  for (const file of plan.files) {
    console.log(' ', file.name, file.bytes, 'bytes')
  }

  console.log('Estimated reclaimable size:', plan.bytes, 'bytes (' + (plan.bytes / 1048576).toFixed(2) + ' MiB)')
  const kept = plan.rows.filter(row => row.retention === 'keep')
  const held = plan.rows.filter(row => row.retention === 'hold')
  console.log('Keep:', kept.map(row => row.version).join(', ') || 'none')

  if (held.length) {
    console.log('Skipped for manual review:', held.map(row => row.version).join(', '))
  }
}

export async function cleanArchive({ keep, current, directory = releases }, terminal = { show: showPreview }) {
  if (current === undefined) {
    throw new Error('Specify --current with the ADV version from U > D before cleanup')
  }

  const { confirmRemoval } = await import('./archive-cleanup.mjs')

  return confirmRemoval(directory, () => preview({ keep, current, directory }), terminal)
}

async function main() {
  const { values, tokens } = parseArgs({ tokens: true, options: {
    keep: { type: 'string' }, 'set-keep': { type: 'string' }, current: { type: 'string' },
    tested: { type: 'string' }, clean: { type: 'boolean' }
  } })
  const options = Object.keys(values)

  if (tokens.length !== options.length || (options.length > 1 && ('tested' in values || 'set-keep' in values))) {
    throw new Error('Use --tested or --set-keep alone and specify each option once')
  }

  if (values.tested !== undefined) {
    if (!/^[1-9]\d{0,8}$/.test(values.tested)) {
      throw new Error('Use --tested with one build number and no other options')
    }

    markTested(Number(values.tested))
    console.log('Marked as tested on ADV:', labelFor(Number(values.tested)))
  } else if ('set-keep' in values) {
    console.log('Saved OTA history depth:', saveDepth(values['set-keep']))
  } else if (values.clean) {
    const result = await cleanArchive(values)

    if (result.cancelled) {
      console.log('Cancelled, no packages removed')
    } else {
      console.log('Removed:', result.removed, 'files,', result.bytes, 'bytes')
    }
  } else {
    const plan = preview(values)
    showPreview(plan)
    console.log('Read only, no packages removed')

    if (plan.rows.some(row => row.status !== 'signed')) {
      process.exitCode = 1
    }
  }
}

if (import.meta.main) {
  main().catch(error => {
    console.error('OTA archive:', error.message)
    process.exitCode = 1
  })
}
