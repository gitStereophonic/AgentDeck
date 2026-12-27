import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { createSocket } from 'node:dgram'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { networkInterfaces } from 'node:os'
import { controlServer } from './device-control.mjs'
import { offeredVersion } from './ota.mjs'

const key = await readFile(new URL('../firmware/.agentdeck/key', import.meta.url))
const address = process.argv[2]
const lan = Object.values(networkInterfaces()).flat().find(i =>
  !i.internal && i.family === 'IPv4' && i.address === address
)

if (!lan || key.length !== 32) {
  throw new Error('Build firmware first and pass the LAN IPv4 address as argument')
}

const socket = createSocket('udp4')
const poses = { working: 0, thinking: 1, edited: 7, searched: 8 }
const operationPoses = { commit: 9, push: 10, pr: 11, post: 12, send: 13, deploy: 14, commitPush: 15 }
const algorithm = 'aes-256-gcm'
const seen = new Set()
let last = -Infinity
let announced = false

// Printable ASCII followed by the Russian alphabet at byte 128
function putLabel(packet, offset, length, value) {
  const chars = Array.from(value.replace(/[–—]/g, '-').replace(/ё/g, 'е').replace(/Ё/g, 'Е'))

  if (chars.length > length) {
    chars.splice(length - 5, chars.length - length + 1, '~')
  }

  for (const [i, char] of chars.entries()) {
    const code = char.codePointAt(0)
    packet[offset + i] = code >= 1040 && code <= 1103 ? code - 1040 + 128 :
      code >= 32 && code <= 126 ? code : 63
  }
}

function pack(lists, version) {
  const count = lists.reduce((sum, list) => sum + Math.min(20, list?.length || 0), 0)
  const header = version === 'ADQ4' || version === 'ADQ5' ? 22 : 14
  const stride = Math.min(header + 81, Math.floor(1400 / Math.max(1, count)))
  const projectSize = Math.min(17, Math.floor((stride - header) / 3))
  const packet = Buffer.alloc(6 + count * stride)
  let offset = 6
  packet.write('AN')
  packet[4] = stride
  packet[5] = projectSize

  for (const [index, list] of lists.entries()) {
    const rows = list?.slice(0, 20) || []
    packet[2 + index] = list ? rows.length : 255

    for (const row of rows) {
      packet.write(row.key, offset, 8, 'hex')
      packet[offset + 8] = row.pose
      const operation = version === 'ADQ2' ? undefined : operationPoses[row.activity]
      packet[offset + 9] = operation ?? poses[row.activity] ?? row.pose
      const ms = row.durationMs ?? (row.time ? Date.now() - row.time : 0)
      packet.writeUInt32LE(Math.max(0, Math.min(0xffffffff, Math.floor(ms / 1000))), offset + 10)

      if (header === 22) {
        packet.write(row.revision, offset + 14, 8, 'hex')
      }

      putLabel(packet, offset + header, projectSize, row.project)
      putLabel(packet, offset + header + projectSize, stride - header - projectSize, row.sessionName || row.project)
      offset += stride
    }
  }

  return packet.subarray(0, offset)
}

function localPeer(ip) {
  return lan.netmask.split('.').every((mask, i) =>
    (ip.split('.')[i] & mask) === (address.split('.')[i] & mask))
}

async function sessions(version = 'ADQ4') {
  const response = await fetch('http://127.0.0.1:8764/sessions', {
    headers: { 'X-AgentDeck': '1' }, signal: AbortSignal.timeout(4200)
  })

  if (!response.ok) {
    throw new Error('Local bridge unavailable')
  }

  const payload = pack(await response.json(), version)

  if (version === 'ADQ5') {
    const update = Buffer.alloc(4)
    update.writeUInt32LE(offeredVersion())

    return Buffer.concat([payload, update])
  }

  return payload
}

socket.on('message', async (request, peer) => {
  const version = request.toString('latin1', 0, 4)

  if (request.length !== 32 || !['ADQ2', 'ADQ3', 'ADQ4', 'ADQ5'].includes(version) ||
      performance.now() - last < 500 || !localPeer(peer.address)) {
    return
  }

  const nonce = request.subarray(4, 16)
  const id = nonce.toString('hex')

  if (seen.has(id)) {
    return
  }

  try {
    const auth = createDecipheriv(algorithm, key, nonce)
    auth.setAAD(request.subarray(0, 4))
    auth.setAuthTag(request.subarray(16))
    auth.final()
  } catch {
    return
  }

  last = performance.now()
  seen.add(id)

  if (seen.size > 256) {
    seen.delete(seen.values().next().value)
  }

  try {
    const payload = await sessions(version)
    const iv = randomBytes(12)
    const cipher = createCipheriv(algorithm, key, iv)
    cipher.setAAD(request)
    const bytes = Buffer.concat([iv, cipher.update(payload), cipher.final(), cipher.getAuthTag()])
    socket.send(bytes, peer.port, peer.address)

    if (!announced) {
      console.log('AgentDeck · paired request received')
      announced = true
    }
  } catch {
    console.warn('AgentDeck · local bridge unavailable')
  }
})

socket.bind(8765, '0.0.0.0', () => console.log('AgentDeck · listening for paired device on UDP 8765'))
controlServer(key, localPeer).listen(8765, address)

if (existsSync(new URL('../firmware/.agentdeck/funnel', import.meta.url))) {
  const remote = controlServer(key, ip => ip === '127.0.0.1', undefined, sessions)
  remote.on('error', () => console.warn('AgentDeck · remote listener unavailable'))
  remote.listen(18765, '127.0.0.1')
}
