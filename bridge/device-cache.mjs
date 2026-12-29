import { createCipheriv, createHash, createHmac, randomBytes } from 'node:crypto'
import { glyphs, label } from './device-inbox.mjs'

const slotBytes = 4096
const nonceBytes = 12
const tagBytes = 16
const headerBytes = 99
const recordBytes = 7
const maxMessages = 6

// Omit the entire field on a match, including multiline credentials
function filtered(text) {
  const credential = /(?:password|passwd|пароль|секрет|secret|token|токен|api[-_ ]?key|private[-_ ]?key|authorization|cookie|bearer|ключ доступа)/iu
  const token = /(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|ASIA|eyJ)[\w.-]{12,}|:\/\/[^/\s]+:[^/\s]+@|[A-Za-z0-9+/_=-]{40,}/i

  return credential.test(text) || token.test(text) ? '[Sensitive text omitted]' : text
}

export function cacheSnapshot(pairingKey, agent, key, items, cacheRevision) {
  const extended = cacheRevision !== undefined

  if (extended && cacheRevision !== null &&
      (typeof cacheRevision !== 'string' || !/^[a-f0-9]{16}$/.test(cacheRevision))) {
    return null
  }

  const rows = items.slice(0, maxMessages)

  if (!rows.length || rows.some(row => row.agent !== agent || row.key !== key)) {
    return null
  }

  const plain = Buffer.alloc(slotBytes - nonceBytes - tagBytes)
  const now = new Date()
  plain[0] = agent
  plain.write(key, 1, 8, 'hex')
  plain.writeUInt32LE(Math.floor(now.getTime() / 1000), 9)
  plain.writeInt16LE(-now.getTimezoneOffset(), 13)
  plain[15] = rows.length
  label(plain, 16, 17, filtered(rows[0].project))
  label(plain, 34, 64, filtered(rows[0].sessionName))

  // Reserve room for every message and spend any spare bytes on the newest first
  const bodies = rows.map(row => glyphs(filtered(row.body)))
  const space = plain.length - headerBytes - recordBytes * rows.length
  const share = Math.floor(space / rows.length)
  let spare = space - bodies.reduce((sum, body) => sum + Math.min(share, body.length), 0)
  let offset = headerBytes

  for (const [i, body] of bodies.entries()) {
    const size = Math.min(body.length, share + spare)
    spare -= Math.max(0, size - share)
    plain[offset] = rows[i].user ? 4 : rows[i].question ? 1 : 0
    plain.writeUInt32LE(Math.floor(rows[i].time / 1000), offset + 1)
    plain.writeUInt16LE(size, offset + 5)
    offset += recordBytes
    body.copy(plain, offset, 0, size)
    offset += size

    if (size < body.length) {
      plain.write('\n[truncated]', offset - 12, 12, 'ascii')
    }
  }

  // The transport envelope is stripped before storage, leaving only nonce, tag and ciphertext
  const packet = Buffer.alloc(3 + slotBytes + (extended ? 25 : 0))
  packet[0] = 18
  packet.writeUInt16LE(packet.length, 1)
  const nonce = randomBytes(nonceBytes)
  nonce.copy(packet, 3)
  const storageKey = createHmac('sha256', pairingKey).update('AgentDeck/offline-cache/v1').digest()
  const cipher = createCipheriv('aes-256-gcm', storageKey, nonce)
  cipher.update(plain).copy(packet, 3 + nonceBytes + tagBytes)
  cipher.final()
  cipher.getAuthTag().copy(packet, 3 + nonceBytes)

  if (extended) {
    // Only the authenticated transport carries these fields, never the encrypted card slot
    const trailer = packet.subarray(3 + slotBytes)

    if (cacheRevision !== null) {
      trailer[0] = 1
      trailer.write(cacheRevision, 1, 8, 'hex')
    }

    // Compare exactly what the reader can display, ignoring save time and renamed sessions
    createHash('sha256').update(plain.subarray(headerBytes)).digest().copy(trailer, 9, 0, 16)
  }

  return packet
}
