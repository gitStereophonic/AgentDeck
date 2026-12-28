import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, open, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { claudeFile, fileVersion } from './activity.mjs'
import { stopClaude } from './close.mjs'
import { typeAttachedInput } from './attach.mjs'
import { supportedInput, supportedSlash, typeInput } from './screen.mjs'

const run = promisify(execFile)
const relay = join(homedir(), '.codex/skills/claude-relay/scripts/relay.mjs')
const pending = new Set()
const recent = new Map()
export const address = Symbol('local session')

async function sendClaude({ id, cwd }, text) {
  const child = run(process.execPath, [relay, 'send', id, cwd], { timeout: 19000 })
  child.child.stdin.on('error', () => {})
  child.child.stdin.end(text + '\n')
  const stdout = await child.then(result => result.stdout, error => error.stdout || '')
  const rows = stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  const last = rows.at(-1)

  if (last?.delivered) {
    return 'delivered'
  }

  return last?.state === 'not_sent' || !rows.length && !child.child.pid ? 'rejected' : 'uncertain'
}

async function inputReceipt(file, path, initial, id, text, direct, since = 0, deadline = Date.now() + 16000) {
  const buffer = Buffer.alloc(2 * 1024 * 1024)
  // The first file can include a large copy of the source chat
  const tail = BigInt(buffer.length / 2)
  const base = since ? initial.size - (initial.size < tail ? initial.size : tail) : initial.size
  let offset = 0
  let start = 0
  let partial = since > 0 && base > 0n
  let context = false

  while (Date.now() < deadline && offset < buffer.length) {
    const info = await stat(path, { bigint: true })

    if (info.dev !== initial.dev || info.ino !== initial.ino || info.size < initial.size ||
        info.size < base + BigInt(offset)) {
      return 'uncertain'
    }

    const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, Number(base) + offset)

    if (!bytesRead) {
      await sleep(250)
      continue
    }

    offset += bytesRead
    const bytes = buffer.subarray(0, offset)
    let end

    while ((end = bytes.indexOf(10, start)) !== -1) {
      if (partial) {
        partial = false
        start = end + 1
        continue
      }

      const row = JSON.parse(bytes.toString('utf8', start, end))
      start = end + 1

      if (row.sessionId !== id || row.isSidechain || (since && !(Date.parse(row.timestamp) >= since))) {
        continue
      }

      if (direct) {
        if (row.type === 'user' && !row.isMeta && row.message?.role === 'user') {
          return row.message.content === text ? 'delivered' : 'uncertain'
        }

        continue
      }

      if (row.type !== 'system') {
        continue
      }

      if (text === '/compact' && row.subtype === 'compact_boundary' && row.compactMetadata?.trigger === 'manual') {
        return 'compacted'
      }

      if (text === '/context' && row.subtype === 'local_command' && typeof row.content === 'string') {
        if (row.content.includes('<command-name>')) {
          context = row.content.includes('<command-name>/context</command-name>')
        } else if (context && row.content.includes('<local-command-stdout>')) {
          return 'context_shown'
        }
      }
    }
  }

  return 'uncertain'
}

async function firstReceipt(root, id, cwd, text, direct, since) {
  const deadline = Date.now() + 16000

  while (Date.now() < deadline) {
    const path = await claudeFile(root, id, cwd).catch(error => {
      if (error.code !== 'ENOENT') {
        throw error
      }
    })

    if (!path) {
      await sleep(250)
      continue
    }

    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)

    try {
      const info = await file.stat({ bigint: true })

      if (!info.isFile()) {
        return 'uncertain'
      }

      return await inputReceipt(file, path, info, id, text, direct, since, deadline)
    } finally {
      await file.close()
    }
  }

  return 'uncertain'
}

async function sendInput({ id, cwd, version, screen, processInfo }, text, recheck, direct) {
  const root = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')

  if (processInfo?.attach && version[1] === '') {
    let since
    const result = await typeAttachedInput(id, text, async () => {
      const valid = await recheck()
      since = Date.now()

      return valid
    }, direct)

    return result === 'submitted' ? firstReceipt(root, id, cwd, text, direct, since) : result
  }

  const path = await claudeFile(root, id, cwd)
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)

  try {
    const initial = await file.stat({ bigint: true })

    if (fileVersion(initial) !== version[1]) {
      return 'stale'
    }

    const result = processInfo?.attach ? await typeAttachedInput(id, text, recheck, direct) :
      await typeInput(screen, text, recheck, direct)

    if (result !== 'submitted') {
      return result
    }

    return await inputReceipt(file, path, initial, id, text, direct)
  } finally {
    await file.close()
  }
}

async function sendCodex({ id }, text) {
  const root = process.env.CODEX_HOME || join(homedir(), '.codex')
  const db = new DatabaseSync(join(root, 'thread_history_1.sqlite'), { readOnly: true })
  let queued = false

  try {
    const start = db.prepare('SELECT max(rollout_ordinal) AS n FROM thread_items WHERE thread_id = ?').get(id)
    const messages = db.prepare(`
      SELECT item_json FROM thread_items
      WHERE thread_id = ? AND item_type = 'userMessage' AND rollout_ordinal > ?
      ORDER BY rollout_ordinal LIMIT 20
    `)

    try {
      await run('codex', ['queue', '--thread', id, '--message=' + text], { timeout: 8000 })
      queued = true
    } catch (error) {
      return error.code === 'ENOENT' ? 'rejected' : 'uncertain'
    }

    for (let i = 0; i < 20; i++) {
      await sleep(500)

      for (const row of messages.all(id, start.n ?? -1)) {
        const content = JSON.parse(row.item_json).content

        if (content?.length === 1 && content[0].text === text) {
          return 'delivered'
        }
      }
    }

    return 'queued'
  } catch {
    return queued ? 'queued' : 'rejected'
  } finally {
    db.close()
  }
}

export async function closeClaude(body, resolve) {
  const { key, revision, requestId, at } = body || {}
  const now = Date.now()

  if (typeof key !== 'string' || !/^[a-f0-9]{16}$/.test(key) ||
      typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision) ||
      typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(requestId) ||
      !Number.isSafeInteger(at) || Math.abs(now - at) > 15000) {
    return 'invalid'
  }

  pruneRecent(now)

  if (pending.has(key) || recent.has(requestId)) {
    return 'duplicate'
  }

  pending.add(key)
  recent.set(requestId, now + 300000)

  try {
    const lookup = async () => {
      const matches = (await resolve()).filter(row => row.key === key)

      return matches.length === 1 && matches[0].revision === revision ? matches[0] : null
    }
    const row = await lookup()

    if (!row) {
      return 'stale'
    }

    if (!row.canClose) {
      return row.status === 'idle' ? 'unavailable' : 'busy'
    }

    return await stopClaude(row[address].processInfo, async () => (await lookup())?.canClose === true)
  } catch {
    return 'uncertain'
  } finally {
    pending.delete(key)
  }
}

function pruneRecent(now) {
  for (const [token, until] of recent) {
    if (until <= now) {
      recent.delete(token)
    }
  }
}

export async function deliver(body, resolve, direct = false) {
  const { key, agent, text, revision, requestId } = body || {}

  if (!['Claude', 'Codex'].includes(agent) || typeof key !== 'string' || !/^[a-f0-9]{16}$/.test(key) ||
      typeof text !== 'string' || !text.trim() || text.length > 4000 || text.includes('\0') ||
      typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(requestId) || !revision) {
    return 'invalid'
  }

  const slash = agent === 'Claude' && text.trimStart().startsWith('/')

  if (direct && (agent !== 'Claude' || !supportedInput(text) || !/^[a-f0-9]{64}$/.test(revision) ||
      !Number.isSafeInteger(body.at) || Math.abs(Date.now() - body.at) > 15000)) {
    return 'invalid'
  }

  if (slash && !supportedSlash(text)) {
    return 'unsupported'
  }

  const now = Date.now()
  const hash = createHash('sha256').update(key + text).digest('hex')
  pruneRecent(now)

  if (pending.has(key) || recent.has(requestId) || recent.has(hash)) {
    return 'duplicate'
  }

  pending.add(key)
  recent.set(requestId, now + 300000)

  try {
    const lookup = async () => {
      const rows = await resolve(agent)
      const matches = rows.filter(row => row.key === key && (direct || slash || row.revision === revision))

      return matches.length === 1 && matches[0].revision === revision ? matches[0] : null
    }
    const target = await lookup()

    if (!target) {
      return 'stale'
    }

    if ((direct || slash) && !target[address]?.screen && !target[address]?.processInfo?.attach) {
      return 'unsupported'
    }

    const capability = direct ? 'canDirect' : slash ? 'canSlash' : 'canSend'

    if (!target[capability]) {
      return 'unavailable'
    }

    recent.set(hash, Date.now() + 30000)

    if (direct || slash) {
      const recheck = async () => (await lookup())?.[capability] === true
      const result = await sendInput(target[address], text, recheck, direct)

      if (result === 'unavailable' || result === 'stale') {
        recent.delete(hash)
      }

      return result
    }

    const send = agent === 'Claude' ? sendClaude : sendCodex

    return await send(target[address], text)
  } catch {
    return recent.has(hash) ? 'uncertain' : 'unavailable'
  } finally {
    pending.delete(key)
  }
}
