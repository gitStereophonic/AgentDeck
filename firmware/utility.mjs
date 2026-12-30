import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  authentic, cycleProfile, digest, header, headerSize, maxCycleManifest, signed, slotSize
} from './ota-manifest.mjs'

const folder = new URL('.agentdeck/', import.meta.url)
const nameBytes = 32
const nameOffset = headerSize + cycleProfile.length
const allowedName = /^[A-Za-z0-9][A-Za-z0-9_-]{0,26}\.bin$/

function readRegular(path, limit) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)

  try {
    const stat = fstatSync(fd)

    if (!stat.isFile() || stat.size > limit || !stat.size) {
      throw new Error('Invalid utility file')
    }

    return readFileSync(fd)
  } finally {
    closeSync(fd)
  }
}

// Only a standalone ESP32-S3 app, with its own checksum and appended SHA-256
export function utilityImage(image) {
  if (image.length < 65536 || image.length > slotSize || image.length % 16 ||
      image[0] !== 0xe9 || image[1] < 1 || image[1] > 16 || image.readUInt16LE(12) !== 9 ||
      image[23] !== 1 || image.readUInt32LE(32) !== 0xabcd5432 ||
      image.includes('AgentDeck-ADV/')) {
    return false
  }

  // TLS libraries carry NUL-terminated PEM delimiters without any key material
  if (image.includes('PRIVATE KEY-----') &&
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?!\x00)/.test(image.toString('latin1'))) {
    return false
  }

  const end = image.length - 32
  let offset = 24
  let checksum = 0xef

  for (let segment = 0; segment < image[1]; segment++) {
    if (offset + 8 > end) {
      return false
    }

    const length = image.readUInt32LE(offset + 4)
    offset += 8

    if (length % 4 || offset + length >= end || (!segment && length < 256)) {
      return false
    }

    for (const byte of image.subarray(offset, offset + length)) {
      checksum ^= byte
    }

    offset += length
  }

  return end - offset <= 16 && image.subarray(offset, end - 1).every(byte => !byte) &&
    image[end - 1] === checksum && digest(image.subarray(0, end)).equals(image.subarray(end))
}

function description(name, size, hash) {
  if (!allowedName.test(name)) {
    throw new Error('Expected a short utility basename ending in .bin')
  }

  const file = Buffer.alloc(nameBytes)
  file.write(name)

  return Buffer.concat([header('ADU1', 0, size, hash), file])
}

// Local operator command only. The device can retrieve a description, never request a signature
export function registerUtility(path, expected, root = folder) {
  const image = readRegular(path, slotSize)
  const hash = digest(image)

  if (!utilityImage(image) || expected !== hash.toString('hex')) {
    throw new Error('Expected a reviewed standalone utility with the exact SHA-256')
  }

  const bytes = description(basename(path), image.length, hash)
  const pair = readRegular(new URL('key', root), 32)
  const publicKey = readRegular(new URL('ota-public.pem', root), 4096)

  if (pair.length !== 32 || image.includes(pair) || image.includes(publicKey)) {
    throw new Error('Utility contains AgentDeck pairing material')
  }

  const manifest = signed(bytes, readRegular(new URL('ota-signing.pem', root), 4096))

  if (!authentic(manifest, bytes, publicKey)) {
    throw new Error('OTA signing key mismatch')
  }

  const directory = new URL('utilities', root)
  mkdirSync(directory, { recursive: true, mode: 0o700 })

  if (!lstatSync(directory).isDirectory()) {
    throw new Error('Invalid utility directory')
  }

  writeFileSync(new URL('utilities/' + expected + '.adu', root), manifest, { flag: 'wx', mode: 0o600 })
}

export function utilityManifest(hash, root = folder) {
  if (!Buffer.isBuffer(hash) || hash.length !== 32) {
    return null
  }

  try {
    if (!lstatSync(new URL('utilities', root)).isDirectory()) {
      return null
    }

    const file = new URL('utilities/' + hash.toString('hex') + '.adu', root)
    const data = readRegular(file, maxCycleManifest + nameBytes)
    const name = data.toString('latin1', nameOffset, nameOffset + nameBytes).split('\0')[0]
    const size = data.readUInt32LE(8)
    const publicKey = readRegular(new URL('ota-public.pem', root), 4096)

    if (size >= 65536 && size <= slotSize && !(size % 16) &&
        authentic(data, description(name, size, hash), publicKey)) {
      return data
    }
  } catch {
    // Missing or damaged evidence cannot authorize replacing a utility
  }

  return null
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 5 || process.argv[2] !== '--sign') {
    throw new Error('Expected --sign <reviewed-utility.bin> <expected-sha256>')
  }

  registerUtility(process.argv[3], process.argv[4])
  console.log('Registered signed utility description')
}
