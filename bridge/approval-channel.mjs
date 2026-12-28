import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { lstat, mkdir, readdir } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { approvalLifetime, approvalQueue } from './approvals.mjs'
import { notifyCodex } from './approval-notify.mjs'
import { deviceApproval } from './device-approvals.mjs'
import { verifyDevice } from './paired.mjs'

const folder = join(homedir(), '.local', 'share', 'agentdeck', 'approvals')
const helper = fileURLToPath(new URL('./approval-peer.py', import.meta.url))

async function directory(create = false) {
  if (create) {
    await mkdir(folder, { recursive: true, mode: 0o700 })
  }

  const info = await lstat(folder)

  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw new Error('Private approval directory required')
  }

  return folder
}

async function identify(socket) {
  const child = spawn('/usr/bin/python3', ['-I', '-S', helper], {
    stdio: ['ignore', 'pipe', 'ignore', socket], timeout: 12000, env: { PATH: '/usr/bin:/bin' }
  })
  let data = ''
  child.stdout.on('data', chunk => data += chunk)
  const [code, signal] = await once(child, 'close')
  // Node pauses a socket when passing it as a child stdio stream
  socket.resume()

  if (signal === 'SIGTERM' && child.killed) {
    console.error('AgentDeck approval peer verification timed out')
  }

  return code === 0 && !socket.destroyed ? JSON.parse(data) : null
}

// One operation per connection, with at most one outstanding question
function channel(socket, signal) {
  const controller = new AbortController()
  const close = () => socket.destroy()
  const frames = []
  let data = Buffer.alloc(0)
  let waiting
  socket.on('error', close)
  socket.setTimeout(approvalLifetime + 60_000, close)
  socket.on('close', () => {
    controller.abort()
    signal?.removeEventListener('abort', close)
    waiting?.reject(new Error('Disconnected'))
  })
  signal?.addEventListener('abort', close, { once: true })
  socket.on('data', bytes => {
    data = Buffer.concat([data, bytes])

    if (data.length > 512 * 1024) {
      return close()
    }

    let end

    while ((end = data.indexOf(10)) >= 0) {
      if (frames.length >= 2) {
        return close()
      }

      try {
        frames.push(JSON.parse(data.toString('utf8', 0, end)))
      } catch {
        return close()
      }

      data = data.subarray(end + 1)

      if (waiting) {
        waiting.resolve(frames.shift())
        waiting = null
      }
    }
  })

  function read() {
    if (socket.destroyed || waiting) {
      throw new Error('Unavailable')
    }

    return frames.length ? frames.shift() : new Promise((resolve, reject) => {
      waiting = { resolve, reject }
    })
  }

  function send(frame) {
    socket.write(JSON.stringify(frame) + '\n')
  }

  return { read, send, signal: controller.signal }
}

async function serve(socket, queue, questions) {
  const { read, send, signal } = channel(socket)
  const peer = await identify(socket)

  if (!peer || !['claude', 'codex', 'cardputer', 'question-hook'].includes(peer.role)) {
    return
  }

  const request = await read()

  if (request.op === 'ask' && ['question-hook', 'codex'].includes(peer.role)) {
    const source = {
      agent: peer.role === 'codex' ? 1 : 0, id: request.sessionId,
      cwd: request.cwd, pid: peer.pid
    }
    send({ result: await questions.ask(source, request.questions, signal) })
  } else if (peer.role === 'cardputer' && request.op === 'device' &&
      typeof request.body === 'string' && /^[a-f0-9]{2,48}$/.test(request.body) &&
      await verifyDevice('/approval', request.body, request.proof)) {
    const data = Buffer.from(request.body, 'hex')
    const reply = data[0] >= 23 ? await questions.device(data) : await deviceApproval(queue, data)
    send({ result: reply.toString('base64') })
  } else if (peer.role === 'claude' && request.op === 'request') {
    const source = { sessionId: request.sessionId, cwd: request.cwd, pid: peer.pid }
    // Existing Claude MCP clients have a 200 s idle limit. Leading JSON
    // whitespace keeps their read alive without sending a second frame
    const keepAlive = setTimeout(() => socket.write(' '), 120_000)

    try {
      const result = await queue.request(source, request.proposal, signal)
      send({ result })
    } finally {
      clearTimeout(keepAlive)
    }
  } else if (peer.role === 'codex' && request.op === 'list') {
    // Older forms cannot show deletion inventories or the full review scope
    const items = queue.list(false, request.id).filter(item =>
      request.actionsVersion === 2 || !['delete', 'approve full'].includes(item.action))
    send({ result: items })
  } else if (peer.role === 'codex' && request.op === 'review') {
    if (request.actionsVersion !== 2 && queue.list(true).some(item =>
      item.id === request.id && ['delete', 'approve full'].includes(item.action))) {
      return send({ result: { status: 'client_update_required' } })
    }

    const status = await queue.review(request.id, async question => {
      send({ question })

      return await read()
    }, signal)
    send({ result: { status } })
  }
}

export async function startApprovals(listAgents, questions) {
  const queue = approvalQueue(listAgents, {
    notify: (available, request, setRoute) => notifyCodex(folder, available, request, setRoute)
  })
  const path = join(await directory(true), process.pid + '.sock')
  const server = createServer(socket => {
    serve(socket, queue, questions).catch(() => socket.destroy()).finally(() => socket.end())
  })
  server.maxConnections = 36
  server.listen(path)
  await once(server, 'listening')

  return { server, summary: queue.summary }
}

async function findBridge() {
  const dir = await directory()
  const candidates = (await readdir(dir)).filter(name => {
    if (!/^[1-9]\d*\.sock$/.test(name)) {
      return false
    }

    try {
      process.kill(parseInt(name, 10), 0)

      return true
    } catch {
      return false
    }
  })

  if (candidates.length !== 1) {
    throw new Error('Expected one running Bridge')
  }

  return join(dir, candidates[0])
}

export async function callApprovals(request, signal, ask) {
  const socket = connect(await findBridge())
  const { read, send } = channel(socket, signal)

  try {
    signal.throwIfAborted()
    await once(socket, 'connect', { signal })
    const peer = await identify(socket)

    if (peer?.role !== 'bridge') {
      throw new Error('Expected AgentDeck Bridge')
    }

    send(request)
    let frame = await read()

    if (request.op === 'review' && frame.question && frame.question.id === request.id && ask) {
      const form = new AbortController()

      try {
        const answer = Promise.resolve(ask(frame.question, AbortSignal.any([signal, form.signal])))
        const result = read()
        const first = await Promise.race([answer.then(reply => ({ reply })), result.then(done => ({ done }))])

        if (first.done) {
          frame = first.done
        } else {
          signal.throwIfAborted()
          send(first.reply)
          frame = await result
        }
      } finally {
        form.abort()
      }
    }

    return frame.result ?? { status: 'unavailable' }
  } finally {
    socket.destroy()
  }
}
