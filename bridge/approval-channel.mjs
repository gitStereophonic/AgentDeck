import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { lstat, mkdir, readdir } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { approvalLifetime, approvalQueue } from './approvals.mjs'
import { notifyCodex, verifyPermissionOrigin } from './approval-notify.mjs'
import { permissionSource } from './approval-origin.mjs'
import { isClaudePermission } from './tool-permission.mjs'
import { localPrompts } from './local-prompts.mjs'
import { deviceApproval, fitsDevice } from './device-approvals.mjs'
import { verifyDevice } from './paired.mjs'
import { bashNotice, diagnosticError, record, step, traceApproval } from './approval-diagnostics.mjs'

const folder = join(homedir(), '.local', 'share', 'agentdeck', 'approvals')
const helper = fileURLToPath(new URL('./approval-peer.py', import.meta.url))

async function directory(create = false) {
  if (create) {
    await mkdir(folder, { recursive: true, mode: 0o700 })
  }

  const info = await lstat(folder)

  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw diagnosticError('unsafe_directory')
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

  if (child.killed && signal === 'SIGTERM') {
    throw diagnosticError('helper_timeout')
  }

  if (code !== 0) {
    throw diagnosticError(code === 124 ? 'peer_query_timeout' : 'helper_failed')
  }

  if (socket.destroyed) {
    throw diagnosticError('disconnected')
  }

  return JSON.parse(data)
}

// One operation per connection, with at most one outstanding question
function channel(socket, signal) {
  const controller = new AbortController()
  let failure
  const close = error => {
    failure ??= error
    socket.destroy()
  }
  const cancel = () => close(signal.reason)
  const frames = []
  let data = Buffer.alloc(0)
  let waiting
  socket.on('error', close)
  socket.setTimeout(approvalLifetime + 60_000, () => close(diagnosticError('idle_timeout')))
  socket.on('close', () => {
    controller.abort()
    signal?.removeEventListener('abort', cancel)
    waiting?.reject(failure ?? diagnosticError('disconnected'))
  })
  signal?.addEventListener('abort', cancel, { once: true })
  socket.on('data', bytes => {
    data = Buffer.concat([data, bytes])

    if (data.length > 512 * 1024) {
      return close(diagnosticError('frame_too_large'))
    }

    let end

    while ((end = data.indexOf(10)) >= 0) {
      if (frames.length >= 2) {
        return close(diagnosticError('extra_frame'))
      }

      try {
        frames.push(JSON.parse(data.toString('utf8', 0, end)))
      } catch {
        return close(diagnosticError('invalid_frame'))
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
      throw failure ?? diagnosticError(waiting ? 'concurrent_read' : 'disconnected')
    }

    return frames.length ? frames.shift() : new Promise((resolve, reject) => {
      waiting = { resolve, reject }
    })
  }

  function send(frame, written) {
    socket.write(JSON.stringify(frame) + '\n', written)
  }

  return { read, send, signal: controller.signal }
}

export async function waitForClaudeApproval(socket, queue, source, proposal, signal) {
  // Existing Claude MCP clients have a 200 s idle limit. Leading JSON
  // whitespace keeps their read alive without sending a second frame
  const keepAlive = setInterval(() => socket.write(' '), 120_000)

  try {
    return await step('request', () => queue.request(source, proposal, signal), r => r.status)
  } finally {
    clearInterval(keepAlive)
  }
}

export function supportsReview(request, action) {
  if (isClaudePermission(action)) {
    const supported = action === 'bash' ? request.bashReview === 2 : request.toolReview === 1

    return supported && typeof request.threadId === 'string' && Boolean(request.threadId)
  }

  if (action === 'approve focused') {
    return request.actionsVersion === 2 && request.focusedReview === true
  }

  return request.actionsVersion === 2 || !['delete', 'approve full'].includes(action)
}

async function serve(socket, queue, questions, prompts) {
  const { read, send, signal } = channel(socket)
  const peer = await step('verify_client', () => identify(socket))

  if (!peer || !['claude', 'codex', 'cardputer', 'question-hook', 'bash-hook', 'notice-hook'].includes(peer.role)) {
    record('client_role', 'rejected')

    return
  }

  const request = await step('read_request', read)

  if (peer.role === 'notice-hook' && request.op === 'local_prompt') {
    const status = await step('local_prompt', () => prompts.receive(request, peer.pid), value => value)
    send({ result: { status } })
  } else if (peer.role === 'bash-hook' && request.op === 'bash_rejected') {
    const notice = bashNotice(request.reason)
    record('bash_hook', notice?.reason ?? 'invalid_notice')
    send({ result: { status: 'recorded' } })
  } else if (peer.role === 'bash-hook' && (request.op === 'bash' ||
      (request.op === 'bash_agent' && request.agentId !== undefined))) {
    const source = permissionSource(peer.pid, request, signal)
    const result = await step('bash_permission', () => queue.bash(source, request.input, signal, request.agentId),
      r => r.status)
    send({ result })
  } else if (peer.role === 'bash-hook' && request.op === 'tool') {
    const source = permissionSource(peer.pid, request, signal)
    const result = await step('tool_permission', () => queue.tool(source, request, signal), r => r.status)
    send({ result })
  } else if (request.op === 'scratch' && ['claude', 'codex'].includes(peer.role)) {
    const source = { agent: peer.role === 'codex' ? 1 : 0, sessionId: request.sessionId, cwd: request.cwd,
      ...(peer.role === 'codex' ? { turn: request.turn } : { pid: peer.pid }) }
    const keepAlive = setInterval(() => socket.write(' '), 90_000)

    try {
      const result = await step('scratch', () => queue.scratch(source, request.input, signal), r => r.status)
      send({ result })
    } finally {
      clearInterval(keepAlive)
    }
  } else if (peer.role === 'codex' && request.op === 'confirm_command') {
    const source = { sessionId: request.sessionId, cwd: request.cwd, turn: request.turn }
    const result = await step('codex_permission', () => queue.codex(source, request.input, signal), r => r.status)
    send({ result })
  } else if ((request.op === 'ask' && ['question-hook', 'codex'].includes(peer.role)) ||
      (request.op === 'ask_agent' && peer.role === 'question-hook' && request.agentId !== undefined)) {
    const source = {
      agent: peer.role === 'codex' ? 1 : 0, id: request.sessionId,
      cwd: request.cwd, pid: peer.pid, agentId: request.op === 'ask_agent' ? request.agentId : undefined
    }

    send({ result: await step('question', () => questions.ask(source, request.questions, signal), r => r.status) })
  } else if (peer.role === 'cardputer' && request.op === 'device' &&
      typeof request.body === 'string' && /^[a-f0-9]{2,48}$/.test(request.body) &&
      await verifyDevice('/approval', request.body, request.proof)) {
    const data = Buffer.from(request.body, 'hex')
    const op = ['list', 'preview', 'decision', 'question', 'choices', 'handoff', null, 'outcome',
      'question_check', null, null, 'history', null, null, null, 'preview_page'][data[0] - 20]
    const question = [23, 24, 25, 28].includes(data[0])
    const reply = await step('device_' + (op ?? 'other'), () =>
      question ? questions.device(data) : deviceApproval(queue, data))
    send({ result: reply.toString('base64') })
  } else if (peer.role === 'claude' && request.op === 'request') {
    const source = { sessionId: request.sessionId, cwd: request.cwd, pid: peer.pid }
    const result = await waitForClaudeApproval(socket, queue, source, request.proposal, signal)
    send({ result })
  } else if (peer.role === 'codex' && request.op === 'list') {
    // Advertise each new scope only to forms that can explain it
    const items = queue.list(false, request.id, request.threadId).filter(item =>
      supportsReview(request, item.action))

    if (typeof request.id === 'string' && request.noticeStatus === true) {
      if (!items.length) {
        const status = queue.noticeState(request.id, request.threadId)
        record('list', status)

        return send({ result: { status } })
      }

      record('list', 'available')

      return send({ result: items }, error => {
        if (!error) {
          queue.opened(request.id, request.threadId)
        }
      })
    }

    record('list', items.length ? 'available' : 'empty')
    send({ result: items })
  } else if (peer.role === 'codex' && request.op === 'review') {
    if (queue.list(false, request.id, request.threadId).some(item =>
      item.id === request.id && !supportsReview(request, item.action))) {
      return send({ result: { status: 'client_update_required' } })
    }

    const status = await step('review', () => queue.review(request.id, async question => {
      send({ question })

      return await step('form_reply', read)
    }, signal, request.threadId), value => value)
    send({ result: { status } })
  } else {
    record('dispatch', 'rejected')
  }
}

export async function startApprovals(listAgents, questions, identifySession) {
  const queue = approvalQueue(listAgents, {
    fitsDevice, identifySession,
    verifyOrigin: (request, threadId) => verifyPermissionOrigin(folder, request, threadId),
    notify: (available, request, setRoute) => notifyCodex(folder, available, request, setRoute)
  })
  const prompts = localPrompts(identifySession, owner => queue.hasSession(owner.id) || questions.has(owner.key))
  const path = join(await directory(true), process.pid + '.sock')
  const server = createServer(socket => {
    traceApproval('bridge', () => serve(socket, queue, questions, prompts))
      .catch(() => socket.destroy()).finally(() => socket.end())
  })
  server.maxConnections = 36
  server.listen(path)
  await once(server, 'listening')

  return { server, summary: queue.summary, prompts }
}

// A PID can be reassigned while a socket from an earlier Bridge is still on disk
async function socketOwners(dir, candidates) {
  const pids = candidates.map(name => name.split('.')[0])
  const { stdout } = await promisify(execFile)('/usr/sbin/lsof',
    ['-nP', '-a', '-p', pids.join(','), '-U', '-Fn'], { timeout: 2000 })
  const owners = new Set()
  let name

  for (const line of stdout.split('\n')) {
    if (/^p\d+$/.test(line)) {
      name = line.slice(1) + '.sock'
    } else if (name && line === 'n' + join(dir, name)) {
      owners.add(name)
    }
  }

  return candidates.filter(candidate => owners.has(candidate))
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

  const live = candidates.length > 1 ? await step('socket_owners', () => socketOwners(dir, candidates)) : candidates

  if (live.length !== 1) {
    throw diagnosticError(live.length ? 'multiple_bridges' : 'bridge_missing')
  }

  return join(dir, live[0])
}

export async function callApprovals(request, signal, ask) {
  const path = await step('find_bridge', findBridge)
  const socket = connect(path)
  const { read, send } = channel(socket, signal)

  try {
    signal.throwIfAborted()
    await step('connect', () => once(socket, 'connect', { signal }))
    await step('verify_bridge', async () => {
      const peer = await identify(socket)

      if (peer?.role !== 'bridge') {
        throw diagnosticError('unexpected_peer')
      }
    })

    send(request)
    let frame = await step('read_reply', read)

    if (request.op === 'review' && frame.question && frame.question.id === request.id && ask) {
      const form = new AbortController()

      try {
        const answer = step('desktop_form', () => ask(frame.question, AbortSignal.any([signal, form.signal])))
        const result = step('decision_result', read)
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
