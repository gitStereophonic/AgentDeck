import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { createSocket } from 'node:dgram'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { networkInterfaces } from 'node:os'
import { controlServer } from './device-control.mjs'
import { deviceProof } from './paired.mjs'
import { offeredVersion } from './ota.mjs'
import { promptFlags } from './local-prompts.mjs'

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
const inputModes = new Map([['direct', 1], ['relay', 2], ['readOnly', 3]])
const algorithm = 'aes-256-gcm'
const seen = new Set()
let last = -Infinity
let announced = false

// Printable ASCII followed by the Russian alphabet at byte 128
function putLabel(packet, offset, length, value) {
  const chars = Array.from(value.replace(/[–—]/g, '-').replace(/ё/g, 'е').replace(/Ё/g, 'Е'))

  if (chars.length > length && length <= 5) {
    chars.length = length
  } else if (chars.length > length) {
    chars.splice(length - 5, chars.length - length + 1, '~')
  }

  for (const [i, char] of chars.entries()) {
    const code = char.codePointAt(0)
    packet[offset + i] = code >= 1040 && code <= 1103 ? code - 1040 + 128 :
      code >= 32 && code <= 126 ? code : 63
  }
}

// ADQ6 adds a percentage, an exact 24-bit token count and the Codex limit in thousands
function putContext(packet, offset, context) {
  packet[offset] = 255

  if (!Number.isSafeInteger(context?.used) || context.used <= 0 || context.used > 0xffffff) {
    return
  }

  packet.writeUIntLE(context.used, offset + 1, 3)

  if (Number.isFinite(context.percent) && context.percent >= 0 && context.percent <= 100) {
    packet[offset] = Math.round(context.percent) | (context.source === 'estimate' ? 128 : 0)
  }

  if (context.source === 'codex' && Number.isSafeInteger(context.limit) &&
      context.limit >= 1000 && context.limit <= 65535000) {
    packet.writeUInt16LE(Math.round(context.limit / 1000), offset + 4)
  }
}

function pack(lists, version, questions, extra, capability) {
  const count = lists.reduce((sum, list) => sum + Math.min(20, list?.length || 0), 0)
  const modes = ['ADQ7', 'ADQ8', 'ADQ9'].includes(version)
  const context = modes || version === 'ADQ6'
  const header = modes ? 29 : context ? 28 : version === 'ADQ4' || version === 'ADQ5' ? 22 : 14
  const budget = version === 'ADQ9' ? 1398 - extra : 1400
  const stride = Math.min(header + 81, Math.floor(budget / Math.max(1, count)))
  const projectSize = Math.min(17, Math.floor((stride - header) / 3))
  const packet = Buffer.alloc(6 + count * stride)
  let offset = 6
  packet.write(modes ? 'AI' : context ? 'AC' : 'AN')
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

      if (header >= 22) {
        packet.write(row.revision, offset + 14, 8, 'hex')
      }

      if (context) {
        putContext(packet, offset + 22, row.context)
      }

      if (modes && index === 0) {
        packet[offset + 28] = inputModes.get(row.inputMode) ?? 0
      }

      if (questions) {
        packet[offset + 28] |= promptFlags(row, questions.has(row.key), index === 0 ? capability : '')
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

async function sessions(version = 'ADQ4', receipt) {
  const headers = { 'X-AgentDeck': '1' }
  const capability = { ADQC: 'v5:', ADQD: 'v6:', ADQE: 'v7:', ADQF: 'v8:' }[version] ?? ''
  const extra = capability || version === 'ADQB' ? 4 : 0
  const choices = version === 'ADQA' || extra !== 0

  if (choices) {
    // ADQA reuses the ADQ9 layout, with the question bit above the input mode
    version = 'ADQ9'
    const time = String(Date.now())
    headers['X-AgentDeck-Question-Poll'] = time
    let proof = time

    if (extra) {
      // Bind the list capability to the signed poll without borrowing any alert bits
      const ack = capability + receipt.readUInt32LE().toString(16).padStart(8, '0')
      headers['X-AgentDeck-Alert'] = ack
      proof += ':' + ack
    }

    headers['X-AgentDeck-Proof'] = deviceProof(key, '/questions', proof)
  }

  const response = await fetch('http://127.0.0.1:8764/sessions', {
    headers, signal: AbortSignal.timeout(4200)
  })

  if (!response.ok) {
    throw new Error('Local bridge unavailable')
  }

  const questions = choices ? new Set(response.headers.get('X-AgentDeck-Questions')?.split(',')) : null
  const payload = pack(await response.json(), version, questions, extra, capability)

  if (['ADQ5', 'ADQ6', 'ADQ7', 'ADQ8', 'ADQ9'].includes(version)) {
    const trailer = Buffer.alloc(version === 'ADQ9' ? 12 + extra : version === 'ADQ8' ? 10 : 4)
    trailer.writeUInt32LE(offeredVersion())

    if (trailer.length >= 10) {
      const now = new Date()
      trailer.writeUInt32LE(Math.floor(now.getTime() / 1000), 4)
      trailer.writeInt16LE(-now.getTimezoneOffset(), 8)
    }

    if (version === 'ADQ9') {
      const reviews = response.headers.get('X-AgentDeck-Reviews')
      const [count, generation] = (reviews || '255,0').split(',').map(Number)
      trailer[10] = count
      trailer[11] = generation

      if (extra) {
        trailer.writeUInt32LE(Number(response.headers.get('X-AgentDeck-Alert')), 12)
      }
    }

    return Buffer.concat([payload, trailer])
  }

  return payload
}

socket.on('message', async (request, peer) => {
  const version = request.toString('latin1', 0, 4)

  const extended = ['ADQB', 'ADQC', 'ADQD', 'ADQE', 'ADQF'].includes(version)

  if (request.length !== (extended ? 36 : 32) || !/^ADQ[2-9ABCDEF]$/.test(version) ||
      performance.now() - last < 500 || !localPeer(peer.address)) {
    return
  }

  const nonce = request.subarray(4, 16)
  const id = nonce.toString('hex')

  if (seen.has(id)) {
    return
  }

  let receipt

  try {
    const auth = createDecipheriv(algorithm, key, nonce)
    auth.setAAD(request.subarray(0, 4))
    auth.setAuthTag(request.subarray(-16))
    receipt = auth.update(request.subarray(16, -16))
    auth.final()
  } catch {
    return
  }

  last = performance.now()
  seen.add(id)

  if (seen.size > 256) {
    seen.delete(seen.values().next().value)
  }

  const started = performance.now()

  try {
    const payload = await sessions(version, receipt)
    const iv = randomBytes(12)
    const cipher = createCipheriv(algorithm, key, iv)
    cipher.setAAD(request)
    const bytes = Buffer.concat([iv, cipher.update(payload), cipher.final(), cipher.getAuthTag()])
    socket.send(bytes, peer.port, peer.address)

    if (!announced) {
      console.log('AgentDeck · paired request received')
      announced = true
    }
  } catch (error) {
    const reason = error.name === 'TimeoutError' ? 'timeout' : error.cause?.code === 'ECONNREFUSED' ?
      'connection refused' : error.message === 'Local bridge unavailable' ? 'HTTP error' : 'response failed'
    console.warn(new Date().toISOString(), 'AgentDeck · local bridge unavailable', reason,
      Math.round(performance.now() - started), 'ms')
  }
})

socket.bind(8765, '0.0.0.0', () => console.log('AgentDeck · listening for paired device on UDP 8765'))
controlServer(key, localPeer).listen(8765, address)

if (existsSync(new URL('../firmware/.agentdeck/funnel', import.meta.url))) {
  const remote = controlServer(key, ip => ip === '127.0.0.1', undefined, sessions)
  remote.on('error', () => console.warn('AgentDeck · remote listener unavailable'))
  remote.listen(18765, '127.0.0.1')
}
