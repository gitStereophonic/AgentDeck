import { createHash, verify } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'

export const folder = new URL('../firmware/.agentdeck/', import.meta.url)
export const releases = new URL('ota/', folder)
export const slotSize = 0x180000
export const digest = bytes => createHash('sha256').update(bytes).digest()
let cached

export function latest() {
  const files = readdirSync(releases, { withFileTypes: true })
  let version = 0

  for (const file of files) {
    const match = /^(\d{1,9})\.adv$/.exec(file.name)

    if (match && file.isFile()) {
      version = Math.max(version, Number(match[1]))
    }
  }

  return version
}

// Only complete, signed packages are visible to paired devices
export function release() {
  const version = latest()

  if (!version) {
    return null
  }

  if (cached?.version === version) {
    return cached
  }

  const bytes = readFileSync(new URL(version + '.adv', releases))
  const manifest = bytes.subarray(0, 45 + bytes[44])
  const image = bytes.subarray(manifest.length)
  const publicKey = readFileSync(new URL('ota-public.pem', folder))

  if (manifest.toString('ascii', 0, 4) !== 'ADV1' || manifest.readUInt32LE(4) !== version ||
      manifest.readUInt32LE(8) !== image.length || !image.length || image.length > slotSize ||
      !digest(image).equals(manifest.subarray(12, 44)) || manifest.length > 117 ||
      !verify('sha256', manifest.subarray(0, 44), publicKey, manifest.subarray(45))) {
    throw new Error('Invalid OTA package')
  }

  cached = { version, manifest, image }

  return cached
}

export function offeredVersion() {
  try {
    return release()?.version ?? 0
  } catch {
    return 0
  }
}
