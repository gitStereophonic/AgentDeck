import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import {
  authentic, cycleProfile, digest, firstCycleBuild, header, headerSize,
  maxCycleManifest, maxManifest, slotSize
} from '../firmware/ota-manifest.mjs'

export { digest, slotSize }

export const folder = new URL('../firmware/.agentdeck/', import.meta.url)
export const releases = new URL('ota/', folder)
let cached

// Both publication and recovery must preserve the ability to pair and update again
export function compatibleImage(image, tag, host, publicKey, pair) {
  return Boolean(host && publicKey && pair.length === 32 && pair.some(Boolean) &&
    image.length >= 65536 && image.length <= slotSize && image.length % 16 === 0 &&
    image[0] === 0xe9 && image.readUInt16LE(12) === 9 && image[23] === 1 &&
    image.readUInt32LE(32) === 0xabcd5432 && image.includes(tag + '\0') &&
    image.includes(host + '\0') && image.includes(publicKey) && image.includes(pair) &&
    digest(image.subarray(0, -32)).equals(image.subarray(-32)))
}

export function versions(directory = releases) {
  const files = readdirSync(directory, { withFileTypes: true })
  const builds = []

  for (const file of files) {
    const match = /^([1-9]\d{0,8})\.adv$/.exec(file.name)

    if (match && file.isFile()) {
      builds.push(Number(match[1]))
    }
  }

  return builds.sort((a, b) => b - a)
}

export function latest(directory = releases) {
  return versions(directory)[0] ?? 0
}

export function readPackage(version, directory = releases) {
  if (!Number.isInteger(version) || version < 1 || version > 999999999) {
    throw new Error('Invalid OTA build number')
  }

  const file = new URL(version + '.adv', directory)
  const stats = lstatSync(file)

  if (!stats.isFile() || stats.size < 54 || stats.size > slotSize + maxManifest + maxCycleManifest) {
    throw new Error('Invalid OTA package size or type')
  }

  const bytes = readFileSync(file)
  const manifest = bytes.subarray(0, headerSize + 1 + bytes[headerSize])
  const size = manifest.readUInt32LE(8)
  const image = bytes.subarray(manifest.length, manifest.length + size)
  const hash = digest(image)
  const publicKey = readFileSync(new URL('../ota-public.pem', directory))

  if (!size || size > slotSize || image.length !== size ||
      !authentic(manifest, header('ADV1', version, size, hash), publicKey)) {
    throw new Error('Invalid OTA package')
  }

  // Older clients receive only ADV1 and the image, never the appended profile
  const tail = bytes.subarray(manifest.length + size)

  if (version >= firstCycleBuild) {
    if (size < 65536 || size % 16 || !image.includes(cycleProfile + '\0') ||
        !authentic(tail, header('ACY1', version, size, hash), publicKey)) {
      throw new Error('Invalid OTA cycle profile')
    }
  } else if (tail.length) {
    throw new Error('Unexpected OTA package trailer')
  }

  return { version, manifest, cycle: tail.length ? tail : null, image, modified: stats.mtime }
}

// Only complete, signed packages are visible to paired devices
export function release() {
  const version = latest()

  if (!version) {
    return null
  }

  if (cached?.version !== version) {
    cached = readPackage(version)
  }

  return cached
}

export function offeredVersion() {
  try {
    return release()?.version ?? 0
  } catch {
    return 0
  }
}
