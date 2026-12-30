import { createHash, createPublicKey, sign, verify } from 'node:crypto'

export const firstCycleBuild = 41
export const firstCompactBuild = 42
export const slotSize = 0x180000
export const digest = bytes => createHash('sha256').update(bytes).digest()
// Also embedded in the executable by firmware that actually supports this cycle
export const cycleProfile = 'AgentDeck/cycle1/ota0=270000/ota2=530000/size=180000/permanent=2'
export const headerSize = 44
export const maxManifest = headerSize + 1 + 72
export const maxCycleManifest = maxManifest + cycleProfile.length

// Each domain signs exactly one header followed on the wire by a byte count and a DER signature
export function header(kind, version, size, hash) {
  if (!['ADV1', 'ACY1', 'ADU1'].includes(kind) || !Buffer.isBuffer(hash) || hash.length !== 32 ||
      (kind === 'ADU1' ? version !== 0 : !Number.isInteger(version) || version < 1 || version > 999999999)) {
    throw new Error('Invalid manifest identity')
  }

  const prefix = Buffer.alloc(headerSize)
  prefix.write(kind, 0, 4, 'ascii')
  prefix.writeUInt32LE(version, 4)
  prefix.writeUInt32LE(size, 8)
  hash.copy(prefix, 12)

  return kind === 'ADV1' ? prefix : Buffer.concat([prefix, Buffer.from(cycleProfile)])
}

export function signed(bytes, privateKey) {
  if (createPublicKey(privateKey).asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error('Expected an OTA P-256 signing key')
  }

  const signature = sign('sha256', bytes, privateKey)

  return Buffer.concat([bytes, Buffer.of(signature.length), signature])
}

export function authentic(manifest, expected, publicKey) {
  const n = expected.length

  return manifest.length > n + 1 && manifest[n] <= 72 && manifest.length === n + 1 + manifest[n] &&
    manifest.subarray(0, n).equals(expected) &&
    createPublicKey(publicKey).asymmetricKeyDetails?.namedCurve === 'prime256v1' &&
    verify('sha256', expected, publicKey, manifest.subarray(n + 1))
}
