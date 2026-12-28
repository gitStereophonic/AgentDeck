// One byte per glyph in the Cardputer caption font
const rowBytes = 155
const history = new Map()
const selected = new Map()

export function glyphs(value) {
  const text = value.replace(/[–—]/g, '-').replace(/[«»“”]/g, '"')
    .replace(/[‘’]/g, "'").replace(/…/g, '~').replace(/[^\S\n]/g, ' ')

  return Buffer.from(Array.from(text, c => {
    const code = c.codePointAt(0)

    if (code >= 1040 && code <= 1103) {
      return code - 1040 + 128
    }

    if (c === 'Ё' || c === 'ё') {
      return c === 'Ё' ? 192 : 193
    }

    return code === 10 || (code >= 32 && code <= 126) ? code : 63
  }))
}

export function label(packet, offset, width, value) {
  const bytes = glyphs(value.replace(/\s+/g, ' ').trim())
  bytes.copy(packet, offset, 0, width)

  if (bytes.length > width) {
    packet[offset + width - 1] = 126
  }
}

// Each reply starts with its operation and total plaintext size across all frames
function envelope(kind, size) {
  const packet = Buffer.alloc(size)
  packet[0] = kind
  packet.writeUInt16LE(size, 1)

  return packet
}

export function deviceIndex({ items, partial }, lists) {
  const current = new Set(items.map(item => item.id))

  for (const item of items) {
    history.set(item.id, item)
  }

  const entries = [...history.values()].sort((a, b) => b.time - a.time)
  history.clear()

  return indexPacket(9, entries.slice(0, 20), partial, history, item =>
    current.has(item.id) && lists[item.agent]?.some(row => row.key === item.key && row.revision === item.revision &&
      (row.canSend || row.canDirect)))
}

export function sessionIndex({ items, writable }) {
  selected.clear()

  return indexPacket(16, items, false, selected, item => writable && item === items[0])
}

function indexPacket(kind, rows, partial, cache, canReply) {
  const packet = envelope(kind, 4 + rows.length * rowBytes)
  packet[3] = Number(partial)

  for (const [i, item] of rows.entries()) {
    cache.set(item.id, item)
    const offset = 4 + i * rowBytes
    const writable = !item.question && !item.user && item.revision && canReply(item)
    packet.write(item.id, offset, 12, 'hex')
    packet.write(item.key, offset + 12, 8, 'hex')

    if (writable) {
      packet.write(item.revision, offset + 20, 8, 'hex')
    }

    packet[offset + 28] = item.agent
    packet[offset + 29] = item.user ? 4 : item.question ? 1 : writable ? 2 : 0
    const minutes = Math.max(0, Math.floor((Date.now() - item.time) / 60000))
    packet.writeUInt32LE(Math.min(0xffffffff, minutes), offset + 30)
    label(packet, offset + 34, 17, item.project)
    label(packet, offset + 52, 64, item.sessionName)
    label(packet, offset + 117, 37, item.body)
  }

  return packet
}

export function deviceMessage(id) {
  const key = id.toString('hex')
  const item = selected.get(key) ?? history.get(key)

  if (!item) {
    return Buffer.from('expired')
  }

  const body = glyphs(item.body)
  const packet = envelope(10, 15 + body.length)
  id.copy(packet, 3)
  body.copy(packet, 15)

  return packet
}
