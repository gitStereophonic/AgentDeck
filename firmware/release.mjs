import { createPublicKey, generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { compatibleImage, digest, folder, latest, releases } from '../bridge/ota.mjs'
import { labelFor, releaseNotes, releaseTag, series } from './archive.mjs'
import { cycleProfile, firstCompactBuild, header, signed } from './ota-manifest.mjs'

const privateFile = new URL('ota-signing.pem', folder)
const publicFile = new URL('ota-public.pem', folder)
const options = { type: 'spki', format: 'pem' }
const fresh = { mode: 0o600, flag: 'wx' }
const action = process.argv[2]

if (!['prepare', 'publish'].includes(action) || process.argv.length > (action === 'publish' ? 4 : 3)) {
  throw new Error('Expected prepare or publish ["release notes"]')
}

mkdirSync(releases, { recursive: true, mode: 0o700 })
// The signed OTA counter must stay ahead of all previously installed builds
const previous = latest()
const version = Math.max(firstCompactBuild, previous + 1)
const label = labelFor(version)
const tag = releaseTag(version)

if (version > 999999999) {
  throw new Error('OTA version limit reached')
}

if (action === 'prepare' && !existsSync(privateFile) && !existsSync(publicFile) && previous === 0) {
  const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  writeFileSync(privateFile, keys.privateKey.export({ type: 'pkcs8', format: 'pem' }), fresh)
  writeFileSync(publicFile, keys.publicKey.export(options), fresh)
}

const publicKey = readFileSync(publicFile, 'utf8')
const privateKey = readFileSync(privateFile)

if (createPublicKey(privateKey).export(options) !== publicKey) {
  throw new Error('OTA signing key does not match the device public key')
}

if (action === 'prepare') {
  process.stdout.write(JSON.stringify({ version, series, tag, publicKey }))
} else {
  const binary = new URL('.pio/build/adv/firmware.bin', import.meta.url)
  const builtAt = statSync(binary).mtime
  const image = readFileSync(binary)
  const host = readFileSync(new URL('funnel', folder), 'utf8').trim().toLowerCase().replace(/\.$/, '')
  const pair = readFileSync(new URL('key', folder))

  if (!compatibleImage(image, tag, host, publicKey, pair)) {
    throw new Error('Rebuild AgentDeck ADV with the current host, version and keys before publishing')
  }

  if (!image.includes(cycleProfile + '\0')) {
    throw new Error('Rebuild with utility cycle support before publishing')
  }

  const hash = digest(image)
  const legacy = signed(header('ADV1', version, image.length, hash), privateKey)
  const cycle = signed(header('ACY1', version, image.length, hash), privateKey)
  const notes = releaseNotes(version, hash, builtAt, process.argv[3] ?? '', privateKey)
  const staging = new URL(version + '-' + process.pid + '.tmp', releases)
  const metadata = new URL(version + '-' + process.pid + '.json.tmp', releases)
  const target = new URL(version + '.adv', releases)

  if (existsSync(target)) {
    throw new Error('This OTA version is already published')
  }

  // The Bridge discovers the release only when the package becomes visible
  writeFileSync(staging, Buffer.concat([legacy, image, cycle]), fresh)
  writeFileSync(metadata, notes, fresh)
  renameSync(metadata, new URL(version + '.json', releases))
  renameSync(staging, target)
  console.log('Signed AgentDeck ADV', label, 'build', version, image.length, 'bytes')
}
