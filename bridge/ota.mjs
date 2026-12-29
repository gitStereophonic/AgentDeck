import { createHash, verify } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'

export const folder = new URL('../firmware/.agentdeck/', import.meta.url)
export const releases = new URL('ota/', folder)
export const slotSize = 0x180000
export const digest = bytes => createHash('sha256').update(bytes).digest()
let cached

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

export function latest() {
  return versions()[0] ?? 0
}

export function readPackage(version, directory = releases) {
  if (!Number.isInteger(version) || version < 1 || version > 999999999) {
    throw new Error('Invalid OTA build number')
  }

  const file = new URL(version + '.adv', directory)
  const stats = lstatSync(file)

  if (!stats.isFile() || stats.size < 54 || stats.size > slotSize + 117) {
    throw new Error('Invalid OTA package size or type')
  }

  const bytes = readFileSync(file)
  const manifest = bytes.subarray(0, 45 + bytes[44])
  const image = bytes.subarray(manifest.length)
  const publicKey = readFileSync(new URL('../ota-public.pem', directory))

  if (manifest.toString('ascii', 0, 4) !== 'ADV1' || manifest.readUInt32LE(4) !== version ||
      manifest.readUInt32LE(8) !== image.length || !image.length || image.length > slotSize ||
      !digest(image).equals(manifest.subarray(12, 44)) || manifest.length > 117 ||
      !verify('sha256', manifest.subarray(0, 44), publicKey, manifest.subarray(45))) {
    throw new Error('Invalid OTA package')
  }

  return { version, manifest, image, modified: stats.mtime }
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
