import { sign, verify } from 'node:crypto'
import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { readPackage, releases, versions } from '../bridge/ota.mjs'

export const series = { major: 1, first: 12 }

export function labelFor(version) {
  return version < series.first ? 'v' + version : 'v' + series.major + '.' + (version - series.first)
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
