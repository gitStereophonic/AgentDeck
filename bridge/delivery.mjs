import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'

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

export async function deliver(body, resolve) {
  const { key, agent, text, revision, requestId } = body || {}

  if (!['Claude', 'Codex'].includes(agent) || typeof key !== 'string' || !/^[a-f0-9]{16}$/.test(key) ||
      typeof text !== 'string' || !text.trim() || text.length > 4000 || text.includes('\0') ||
      typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(requestId) || !revision) {
    return 'invalid'
  }

  if (agent === 'Claude' && text.trimStart().startsWith('/')) {
    return 'unsupported'
  }

  const now = Date.now()
  const hash = createHash('sha256').update(key + text).digest('hex')

  for (const [token, until] of recent) {
    if (until <= now) {
      recent.delete(token)
    }
  }

  if (pending.has(key) || recent.has(requestId) || recent.has(hash)) {
    return 'duplicate'
  }

  pending.add(key)
  recent.set(requestId, now + 300000)

  try {
    const rows = await resolve(agent)
    const matches = rows.filter(row => row.key === key && row.revision === revision)

    if (matches.length !== 1) {
      return 'stale'
    }

    const target = matches[0]

    if (!target.canSend) {
      return 'unavailable'
    }

    recent.set(hash, Date.now() + 30000)
    const send = agent === 'Claude' ? sendClaude : sendCodex

    return await send(target[address], text)
  } catch {
    return recent.has(hash) ? 'uncertain' : 'unavailable'
  } finally {
    pending.delete(key)
  }
}
