import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { deviceProof } from './paired.mjs'
import { callApprovals } from './approval-channel.mjs'
import { deviceIndex, deviceMessage, sessionIndex } from './device-inbox.mjs'
import { cacheSnapshot } from './device-cache.mjs'
import { latest, readPackage, releases } from './ota.mjs'
import { currentPair, matchesDevice, restoreList, restorePackage } from '../firmware/archive.mjs'
import { firstCycleBuild } from '../firmware/ota-manifest.mjs'
import { utilityManifest } from '../firmware/utility.mjs'

const origin = 'http://127.0.0.1:8764'
const headers = { 'X-AgentDeck': '1' }
const statusVersions = new Map([
  [6, 'ADQ4'], [7, 'ADQ5'], [11, 'ADQ6'], [15, 'ADQ7'], [17, 'ADQ8'], [19, 'ADQ9'], [26, 'ADQA'], [29, 'ADQB'],
  [32, 'ADQC'], [33, 'ADQD'], [34, 'ADQE'], [36, 'ADQF']
])
const reviewOps = [20, 21, 22, 23, 24, 25, 27, 28, 31, 35]
const alphabet = Array.from({ length: 64 }, (_, i) => String.fromCharCode(1040 + i)).join('') + 'Ёё'

function encode(text) {
  const bytes = []

  for (const c of text.replace(/\s/g, ' ').replace(/[–—]/g, '-').replace(/[«»“”]/g, '"')) {
    const index = alphabet.indexOf(c)

    if (index < 0 && !/^[ -~]$/.test(c)) {
      return null
    }

    bytes.push(index < 0 ? c.charCodeAt(0) : index + 128)
  }

  return Buffer.from(bytes)
}

async function readLocal(path, fields = headers) {
  const response = await fetch(origin + path, { headers: fields, signal: AbortSignal.timeout(5000) })

  if (!response.ok) {
    throw new Error('Bridge unavailable')
  }

  return response.json()
}

function gitLabel(packet, offset, width, label) {
  const bytes = encode(label.replace(/[^\x20-\x7eА-Яа-яЁё]/gu, '?'))
  bytes.copy(packet, offset, 0, width - 1)

  if (bytes.length >= width) {
    packet[offset + width - 2] = 126
  }
}

function gitSync(git) {
  if (!git.head || !git.branch) {
    return git.head ? 'Detached HEAD' : 'No commits yet'
  }

  if (!git.upstream || git.ahead == null || git.behind == null) {
    return git.upstream ? 'Comparison unavailable' : 'No upstream'
  }

  return git.ahead || git.behind ? 'Ahead ' + git.ahead + '   Behind ' + git.behind : 'In sync with upstream'
}

async function selectedGit(request, pairingKey) {
  const key = request.toString('hex', 2)

  if (request[0] === 30) {
    const path = '/git/' + request[1] + '/' + key
    const stamp = String(Date.now())

    return readLocal(path, {
      ...headers, 'X-AgentDeck-Time': stamp, 'X-AgentDeck-Proof': deviceProof(pairingKey, path, stamp)
    })
  }

  const lists = await readLocal('/sessions')
  const matches = lists[request[1]]?.filter(row => row.key === key)

  return matches?.length === 1 ? matches[0].git : null
}

function writeForge(packet, git) {
  const info = git.forge
  const sources = ['loading', 'github', 'gitlab', 'untracked', 'unsupported']
  const reviews = ['none', 'open', 'draft', 'merged', 'closed', 'multiple']
  const checks = ['none', 'pending', 'running', 'passed', 'failed', 'skipped', 'cancelled', 'manual', 'different']
  const source = sources.indexOf(info?.state === 'ready' ? info.provider : info?.state)
  packet[248] = source < 0 ? 5 : source

  if (/^[0-9a-f]{8}$/.test(git.head)) {
    packet.write(git.head, 256, 8, 'ascii')
  }

  if (source !== 1 && source !== 2) {
    return
  }

  const ci = checks.indexOf(info.ci)
  packet[249] = Math.max(0, reviews.indexOf(info.review))
  packet[250] = ci < 0 ? 9 : ci
  packet[251] = Number(!!info.conflict) | (info.changes ? 2 : 0)

  if (Number.isInteger(info.number) && info.number > 0 && info.number <= 0xffffffff) {
    packet.writeUInt32LE(info.number, 252)
  }
}

// Command 12 keeps the old 248-byte layout. Command 30 appends the forge summary
async function gitSnapshot(request, pairingKey) {
  const git = await selectedGit(request, pairingKey)
  const states = ['loading', 'ready', 'none', 'ambiguous', 'unavailable']
  const packet = Buffer.alloc(request[0] === 30 ? 264 : 248)
  request.copy(packet)
  packet[10] = states.includes(git?.state) ? states.indexOf(git.state) : 4

  if (git?.state !== 'ready') {
    return packet
  }

  packet[11] = Number(git.source === 'activity') | (git.behind > 0 ? 2 : 0)
  const counts = [git.changed, git.staged, git.unstaged, git.untracked, git.conflicts]

  for (const [i, count] of counts.entries()) {
    packet.writeUInt32LE(count, 12 + i * 4)
  }

  gitLabel(packet, 32, 80, [git.repository, git.worktree].filter(Boolean).join(' / '))
  gitLabel(packet, 112, 96, git.branch || 'HEAD ' + git.head)
  gitLabel(packet, 208, 40, gitSync(git))

  if (request[0] === 30) {
    writeForge(packet, git)
  }

  return packet
}

export async function command(data, audio, post, pairingKey) {
  if (!audio.length && data[0] === 37) {
    return archivePage(data, pairingKey)
  }

  if (!audio.length && (data[0] === 39 || data[0] === 40)) {
    return requestedManifest(data, pairingKey) ?? Buffer.from('unavailable')
  }

  if (!audio.length && reviewOps.includes(data[0]) && data.length <= 24) {
    const body = data.toString('hex')
    const proof = deviceProof(pairingKey, '/approval', body)
    const result = await callApprovals({ op: 'device', body, proof }, AbortSignal.timeout(12000))

    return typeof result === 'string' ? Buffer.from(result, 'base64') : null
  }

  if (!audio.length && data.length === 1 && data[0] === 5) {
    return Buffer.from('ready')
  }

  if (audio.length) {
    if (data.length !== 1 || data[0] !== 3 || audio.length < 10) {
      return Buffer.from('too_short')
    }

    const { text } = await post('/dictate', Buffer.concat(audio))
    const bytes = encode(text)

    if (bytes === null) {
      return Buffer.from('unsupported_character')
    }

    if (bytes.length > 768) {
      return Buffer.from('too_long')
    }

    return bytes.length ? Buffer.concat([Buffer.from([4]), bytes]) : Buffer.from('no_voice')
  }

  if (data[0] === 9 && data.length === 1) {
    const [inbox, lists] = await Promise.all([readLocal('/inbox'), readLocal('/sessions')])

    return deviceIndex(inbox, lists)
  }

  if (data[0] === 10 && data.length === 13) {
    return deviceMessage(data.subarray(1))
  }

  // v1.16 appends a format byte to opt into the freshness trailer
  if (data[0] === 18 && data[1] <= 1 && (data.length === 10 || (data.length === 11 && data[10] === 1))) {
    const key = data.toString('hex', 2, 10)
    const { items, cacheRevision } = await readLocal('/history/' + data[1] + '/' + key)

    return cacheSnapshot(pairingKey, data[1], key, items, data.length === 10 ? undefined : cacheRevision ?? null)
  }

  if (data[0] === 16 && data.length === 10 && data[1] <= 1) {
    const key = data.toString('hex', 2)

    return sessionIndex(await readLocal('/history/' + data[1] + '/' + key))
  }

  if ((data[0] === 12 || data[0] === 30) && data.length === 10 && data[1] <= 1) {
    return gitSnapshot(data, pairingKey)
  }

  if (data[0] !== 1 || data.length < 19 || data.length > 786 || data[1] > 1) {
    return Buffer.from('invalid')
  }

  const text = decodeText(data.subarray(18))

  if (!text) {
    return Buffer.from('invalid')
  }

  const key = data.toString('hex', 2, 10)
  const version = data.toString('hex', 10, 18)
  const rows = (await readLocal('/sessions'))[data[1]]
  const row = rows?.find(item => item.key === key && item.revision.startsWith(version))

  if (!row) {
    return Buffer.from('stale')
  }

  const { state } = await post('/send', JSON.stringify({
    agent: data[1] ? 'Codex' : 'Claude', key, revision: row.revision, requestId: randomUUID(), text
  }))

  return Buffer.from(state)
}

function decodeText(bytes) {
  let text = ''

  for (const c of bytes) {
    if (c < 32 || c === 127 || c >= 128 + alphabet.length) {
      return null
    }

    text += c < 128 ? String.fromCharCode(c) : alphabet[c - 128]
  }

  return text
}

async function requestClaude(data, pairKey) {
  const direct = data[0] === 14
  const text = direct && data.length <= 786 ? decodeText(data.subarray(18)) : null

  if (data[1] !== 0 || (direct ? !text : data.length !== 18)) {
    return Buffer.from('invalid')
  }

  const key = data.toString('hex', 2, 10)
  const version = data.toString('hex', 10, 18)
  const [claude] = await readLocal('/sessions')
  const matches = claude?.filter(row => row.key === key)

  if (matches?.length !== 1 || !matches[0].revision.startsWith(version)) {
    return Buffer.from('stale')
  }

  const path = direct ? '/direct' : '/close'
  const body = JSON.stringify({
    key, revision: matches[0].revision, requestId: randomUUID(), at: Date.now(),
    ...(direct ? { agent: 'Claude', text } : {})
  })
  const result = await post(path, body, deviceProof(pairKey, path, body))

  return Buffer.from(result.state)
}

async function post(path, body, proof) {
  const response = await fetch(origin + path, {
    method: 'POST', body, signal: AbortSignal.timeout(35000),
    headers: {
      ...headers, Origin: origin, 'Sec-Fetch-Site': 'same-origin',
      ...(proof ? { [path === '/direct' ? 'X-AgentDeck-Direct' : 'X-AgentDeck-Close']: proof } : {}),
      'Content-Type': typeof body === 'string' ? 'application/json' : 'application/octet-stream'
    }
  })

  return response.json()
}

// Bind each reply to the challenge, the request nonce and its position in the stream
function encryptReply(key, aad, requestIv, payload, index = 0) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  aad.writeUInt32LE(0xffffffff - index, 16)
  cipher.setAAD(Buffer.concat([aad, requestIv]))
  const size = Buffer.alloc(2)
  size.writeUInt16LE(payload.length + 28)

  return Buffer.concat([size, iv, cipher.update(payload), cipher.final(), cipher.getAuthTag()])
}

const archivePageSize = 8
const firstRestoreClient = 38

export async function archivePage(request, key, directory) {
  if (request.length !== 9 || request[0] !== 37) {
    return Buffer.from('unavailable')
  }

  const current = request.readUInt32LE(1)
  const page = request.readUInt32LE(5)

  if (current < firstRestoreClient || current > 999999999) {
    return Buffer.from('unavailable')
  }

  const rows = await restoreList(current, key, directory)
  const start = page * archivePageSize

  if (page && start >= rows.length) {
    return Buffer.from('unavailable')
  }

  const selected = rows.slice(start, start + archivePageSize)
  const reply = Buffer.alloc(16 + selected.length * 50)
  reply.write('ADR1')
  reply.writeUInt32LE(current, 4)
  reply.writeUInt32LE(page, 8)
  reply.writeUInt32LE(rows.length, 12)

  for (const [index, row] of selected.entries()) {
    const offset = 16 + index * 50
    reply.writeUInt32LE(row.version, offset)
    reply.writeUInt32LE(row.size, offset + 4)
    row.hash.copy(reply, offset + 8)
    reply.write(row.date, offset + 40, 10, 'ascii')
  }

  return reply
}

// Signed descriptions let ADV identify installed slots without downloading or activating an image
export function requestedManifest(request, key, directory = releases) {
  try {
    if (request[0] === 40 && request.length === 33) {
      return currentPair(key, directory) ? utilityManifest(request.subarray(1), new URL('../', directory)) : null
    }

    if (request[0] !== 39 || request.length !== 5) {
      return null
    }

    const build = readPackage(request.readUInt32LE(1), directory)

    return matchesDevice(build, key, directory) ? (build.cycle ?? build.manifest) : null
  } catch {
    return null
  }
}

export function requestedFirmware(request, key, directory = releases) {
  const forward = request[0] === 8 && request.length === 9
  const restore = request[0] === 38 && request.length === 41

  if (!forward && !restore) {
    return null
  }

  const current = request.readUInt32LE(1)
  const wanted = request.readUInt32LE(5)
  let build

  if (forward) {
    try {
      if (wanted <= current || wanted !== latest(directory)) {
        return null
      }

      // The status poll uses a cache, but transfer must recheck the file on disk
      build = readPackage(wanted, directory)

      if (!matchesDevice(build, key, directory)) {
        return null
      }
    } catch {
      return null
    }
  } else {
    if (current < firstRestoreClient) {
      return null
    }

    build = restorePackage(current, wanted, key, directory)

    if (!build || !build.hash.equals(request.subarray(9))) {
      return null
    }
  }

  if (current < firstCycleBuild) {
    return build
  }

  return build.cycle ? { ...build, manifest: build.cycle } : null
}

async function sendFirmware(socket, key, aad, iv, request) {
  const build = requestedFirmware(request, key)

  if (!build) {
    socket.end(encryptReply(key, aad, iv, Buffer.from('unavailable')))

    return
  }

  socket.write(encryptReply(key, aad, iv, build.manifest))

  for (let offset = 0; offset < build.image.length; offset += 4096) {
    if (socket.destroyed) {
      return
    }

    const bytes = build.image.subarray(offset, offset + 4096)
    const frame = encryptReply(key, aad, iv, bytes, 1 + offset / 4096)
    await new Promise((resolve, reject) => {
      socket.write(frame, error => error ? reject(error) : resolve())
    })
  }

  socket.end()
}

// Remote status polls can reuse TLS, with a fresh challenge for every request
export function controlServer(key, allowed, handle = command, snapshot = null) {
  const server = createServer(socket => {
    socket.on('error', () => socket.destroy())

    if (!allowed(socket.remoteAddress)) {
      socket.destroy()

      return
    }

    const aad = Buffer.alloc(20)
    aad.write('ADC1')
    const audio = []
    let buffer = Buffer.alloc(0)
    let finished = false
    let lastPoll = -Infinity
    let polls = 0
    let longest = 0
    let endReason = 'peer_closed'

    // Report only authenticated status streams, never peer addresses or payloads
    socket.once('close', hadError => {
      if (polls) {
        console.warn(new Date().toISOString(), 'AgentDeck REMOTE', hadError ? 'socket_error' : endReason,
          'polls', polls, 'max_bridge_ms', longest, 'since_poll_ms', Math.round(performance.now() - lastPoll))
      }
    })

    function challenge() {
      randomBytes(12).copy(aad, 4)
      socket.write(aad.subarray(0, 16))
      socket.setTimeout(polls ? 7500 : 5000)
      finished = false
    }

    socket.on('timeout', () => {
      endReason = 'timeout'
      socket.destroy()
    })

    challenge()

    socket.on('data', async chunk => {
      if (finished) {
        return
      }

      buffer = Buffer.concat([buffer, chunk])

      while (buffer.length >= 2) {
        const n = buffer.readUInt16LE()

        if (n < 29 || n > 1053) {
          endReason = 'invalid_frame'
          socket.destroy()

          return
        }

        if (buffer.length < 2 + n) {
          return
        }

        const frame = buffer.subarray(2, 2 + n)
        buffer = buffer.subarray(2 + n)
        aad.writeUInt32LE(audio.length, 16)
        let data

        try {
          const decipher = createDecipheriv('aes-256-gcm', key, frame.subarray(0, 12))
          decipher.setAAD(aad)
          decipher.setAuthTag(frame.subarray(-16))
          data = Buffer.concat([decipher.update(frame.subarray(12, -16)), decipher.final()])
        } catch {
          endReason = 'invalid_frame'
          socket.destroy()

          return
        }

        if (data[0] === 2 && data.length === 1025 && audio.length < 937) {
          audio.push(data.subarray(1))
          continue
        }

        finished = true
        socket.setTimeout(45000)

        if (!audio.length && (data[0] === 8 || data[0] === 38)) {
          await sendFirmware(socket, key, aad, frame.subarray(0, 12), data).catch(() => socket.destroy())

          return
        }

        const version = statusVersions.get(data[0])
        const extended = ['ADQB', 'ADQC', 'ADQD', 'ADQE', 'ADQF'].includes(version)
        const poll = snapshot && !audio.length && version && data.length === (extended ? 5 : 1)

        if (poll && (buffer.length || performance.now() - lastPoll < 500)) {
          endReason = 'poll_order'
          socket.destroy()

          return
        }

        if (poll) {
          polls++
          lastPoll = performance.now()
        }

        const paired = !audio.length && (data[0] === 13 || data[0] === 14)
        const reply = await (paired ? requestClaude(data, key) : poll ? snapshot(version, data.subarray(1)) : handle(data, audio, post, key))
          .catch(error => {
            endReason = error?.name === 'TimeoutError' ? 'bridge_timeout' : 'bridge_error'

            return null
          })

        if (poll) {
          longest = Math.max(longest, Math.round(performance.now() - lastPoll))
        }

        if (socket.destroyed || (poll && !reply)) {
          socket.destroy()

          return
        }

        const payload = reply ?? Buffer.from('uncertain')

        if (!audio.length && ([9, 10, 16, 18].includes(data[0]) || reviewOps.includes(data[0]))) {
          for (let offset = 0; offset < payload.length; offset += 1024) {
            const chunk = payload.subarray(offset, offset + 1024)
            socket.write(encryptReply(key, aad, frame.subarray(0, 12), chunk, offset / 1024))
          }

          socket.end()

          return
        }

        const response = encryptReply(key, aad, frame.subarray(0, 12), payload)

        if (poll) {
          socket.write(response)
          challenge()
        } else {
          socket.end(response)
        }

        return
      }
    })
  })
  server.maxConnections = 4

  return server
}
