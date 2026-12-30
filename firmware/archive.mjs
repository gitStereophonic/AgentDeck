import { sign, verify } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { compatibleImage, readPackage, releases, versions } from '../bridge/ota.mjs'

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

// Only releases with boot self-tests, verified build metadata and an exact local test mark qualify
export function restorePackage(current, version, pair, directory = releases) {
  if (!Number.isSafeInteger(current) || current > 999999999 || !Number.isSafeInteger(version) ||
      version < series.first + 14 || version >= current) {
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
    const host = readFileSync(new URL('../funnel', directory), 'utf8').trim().toLowerCase().replace(/\.$/, '')
    const publicKey = readFileSync(new URL('../ota-public.pem', directory), 'utf8')

    if (!info || !compatibleImage(build.image, releaseTag(version), host, publicKey, pair)) {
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

export function archive(keep = Infinity, directory = releases) {
  if (keep !== Infinity && (!Number.isSafeInteger(keep) || keep < 1)) {
    throw new Error('Expected a positive number of builds to keep')
  }

  let valid = 0, protectedTest = false

  return versions(directory).map(version => {
    const row = { build: version, version: labelFor(version) }
    let pkg

    try {
      pkg = readPackage(version, directory)
    } catch {
      return { ...row, status: 'check package', retention: 'hold' }
    }

    const hash = pkg.manifest.subarray(12, 44).toString('hex')
    const tested = lstatSync(marker(directory, version, hash), { throwIfNoEntry: false })?.isFile() ?? false
    const protect = tested && !protectedTest
    protectedTest ||= tested
    valid++
    const result = {
      ...row, status: 'signed', tested, bytes: pkg.image.length,
      retention: valid <= keep || protect ? 'keep' : 'older'
    }

    try {
      const info = notesFor(directory, version, hash)

      return {
        ...result, date: info?.builtAt ?? pkg.modified.toISOString(),
        source: info ? 'build' : 'file', notes: info?.notes ?? ''
      }
    } catch {
      return { ...result, status: 'check metadata', retention: 'hold' }
    }
  })
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { keep: { type: 'string' }, tested: { type: 'string' } } })

  if (values.tested !== undefined) {
    if (values.keep !== undefined || !/^[1-9]\d{0,8}$/.test(values.tested)) {
      throw new Error('Use --tested with one build number and no other options')
    }

    markTested(Number(values.tested))
    console.log('Marked as tested on ADV:', labelFor(Number(values.tested)))
  } else {
    const rows = archive(values.keep === undefined ? Infinity : Number(values.keep))
    console.table(rows)
    console.log('Read only, no packages removed')

    if (rows.some(row => row.status !== 'signed')) {
      process.exitCode = 1
    }
  }
}
