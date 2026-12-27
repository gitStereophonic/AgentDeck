import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:net'

const origin = 'http://127.0.0.1:8764'
const headers = { 'X-AgentDeck': '1' }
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

export async function command(data, audio, post) {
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

  if (data[0] !== 1 || data.length < 19 || data.length > 786 || data[1] > 1) {
    return Buffer.from('invalid')
  }

  let text = ''

  for (const c of data.subarray(18)) {
    if (c < 32 || c === 127 || c >= 128 + alphabet.length) {
      return Buffer.from('invalid')
    }

    text += c < 128 ? String.fromCharCode(c) : alphabet[c - 128]
  }

  const key = data.toString('hex', 2, 10)
  const version = data.toString('hex', 10, 18)
  const res = await fetch(origin + '/sessions', { headers, signal: AbortSignal.timeout(5000) })
  const rows = (await res.json())[data[1]]
  const row = rows?.find(item => item.key === key && item.revision.startsWith(version))

  if (!row) {
    return Buffer.from('stale')
  }

  const { state } = await post('/send', JSON.stringify({
    agent: data[1] ? 'Codex' : 'Claude', key, revision: row.revision, requestId: randomUUID(), text
  }))

  return Buffer.from(state)
}

async function post(path, body) {
  const response = await fetch(origin + path, {
    method: 'POST', body, signal: AbortSignal.timeout(35000),
    headers: {
      ...headers, Origin: origin, 'Sec-Fetch-Site': 'same-origin',
      'Content-Type': typeof body === 'string' ? 'application/json' : 'application/octet-stream'
    }
  })

  return response.json()
}

// One authenticated transaction per connection, with a fresh server challenge
export function controlServer(key, allowed, handle = command) {
  const server = createServer(socket => {
    socket.on('error', () => socket.destroy())

    if (!allowed(socket.remoteAddress)) {
      socket.destroy()

      return
    }

    const aad = Buffer.alloc(20)
    aad.write('ADC1')
    randomBytes(12).copy(aad, 4)
    socket.write(aad.subarray(0, 16))
    socket.setTimeout(5000, () => socket.destroy())
    const audio = []
    let buffer = Buffer.alloc(0)
    let finished = false

    socket.on('data', async chunk => {
      if (finished) {
        return
      }

      buffer = Buffer.concat([buffer, chunk])

      while (buffer.length >= 2) {
        const n = buffer.readUInt16LE()

        if (n < 29 || n > 1053) {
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
          socket.destroy()

          return
        }

        if (data[0] === 2 && data.length === 1025 && audio.length < 937) {
          audio.push(data.subarray(1))
          continue
        }

        finished = true
        socket.setTimeout(45000)
        const reply = await handle(data, audio, post).catch(() => Buffer.from('uncertain'))
        const iv = randomBytes(12)
        const cipher = createCipheriv('aes-256-gcm', key, iv)
        aad.writeUInt32LE(0xffffffff, 16)
        cipher.setAAD(Buffer.concat([aad, frame.subarray(0, 12)]))
        const size = Buffer.alloc(2)
        size.writeUInt16LE(reply.length + 28)
        socket.end(Buffer.concat([size, iv, cipher.update(reply), cipher.final(), cipher.getAuthTag()]))

        return
      }
    })
  })
  server.maxConnections = 4

  return server
}
