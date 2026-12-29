import { createHash } from 'node:crypto'
import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { claudeFile, claudeVersion, fileVersion } from './activity.mjs'
import { address } from './delivery.mjs'

const claudeCache = new Map()
const maxTail = 2 * 1024 * 1024
const maxHistoryTail = 8 * 1024 * 1024
const maxText = 12000

function notice(agent, row, id, time, text, current, question = false) {
  if (!id || !Number.isFinite(time) || time <= 0 || typeof text !== 'string' || !text.trim()) {
    return null
  }

  const { key, project, sessionName } = row
  const content = text.trim().replace(/\r\n?/g, '\n')
  const body = content.length > maxText
    ? content.slice(0, maxText).replace(/[\uD800-\uDBFF]$/, '') + '\n… [текст сокращён]' : content

  return {
    id: createHash('sha256').update(JSON.stringify([agent, row[address].id, id])).digest('hex').slice(0, 24),
    agent, key, project, sessionName, time, question, body,
    revision: current ? row.revision : null
  }
}

function codexReplies(rows) {
  if (!rows.length) {
    return []
  }

  const root = process.env.CODEX_HOME || join(homedir(), '.codex')
  const db = new DatabaseSync(join(root, 'thread_history_1.sqlite'), { readOnly: true })

  try {
    const last = db.prepare(`
      SELECT t.turn_id, t.completed_at, i.item_json
      FROM thread_turns t JOIN thread_items i
        ON i.thread_id = t.thread_id AND i.turn_id = t.turn_id AND i.item_id = t.final_agent_item_id
      WHERE t.thread_id = ? AND t.status = 'completed' AND i.item_type = 'agentMessage'
      ORDER BY t.rollout_ordinal DESC LIMIT 1
    `)

    return rows.map(row => {
      const { id, version } = row[address]
      const turn = last.get(id)

      if (!turn) {
        return null
      }

      let item

      try {
        item = JSON.parse(turn.item_json)
      } catch {
        return null
      }

      if (item?.phase !== 'final_answer') {
        return null
      }

      return notice(1, row, turn.turn_id, turn.completed_at * 1000, item.text,
        version === turn.turn_id && row.status === 'completed')
    })
  } finally {
    db.close()
  }
}

function inputText(content) {
  if (typeof content === 'string') {
    content = [{ type: 'text', text: content }]
  }

  if (!Array.isArray(content) || content.some(block => block?.type === 'tool_result')) {
    return ''
  }

  const internal = /^<(?:local-command-|command-name>|task-notification>|system-reminder>|environment_context>|turn_aborted>|subagent_notification>)/

  return content.filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text.trim()).filter(text => !internal.test(text)).join('\n\n')
}

function codexHistory(row) {
  const root = process.env.CODEX_HOME || join(homedir(), '.codex')
  const db = new DatabaseSync(join(root, 'thread_history_1.sqlite'), { readOnly: true })
  const items = []
  const { id, version } = row[address]

  try {
    // A turn can finish between the session poll and the history read
    db.exec('BEGIN')
    const latest = db.prepare(`
      SELECT turn_id, status FROM thread_turns WHERE thread_id = ?
      ORDER BY rollout_ordinal DESC LIMIT 1
    `).get(id)
    const recent = db.prepare(`
      SELECT i.item_id, i.item_type, i.item_json, i.created_at_ms, t.turn_id, t.completed_at
      FROM thread_items i JOIN thread_turns t ON t.thread_id = i.thread_id AND t.turn_id = i.turn_id
      WHERE i.thread_id = ? AND (i.item_type = 'userMessage' OR
        (i.item_type = 'agentMessage' AND t.status = 'completed' AND i.item_id = t.final_agent_item_id))
      ORDER BY i.rollout_ordinal DESC LIMIT 40
    `)

    for (const entry of recent.iterate(id)) {
      let item

      try {
        item = JSON.parse(entry.item_json)
      } catch {
        continue
      }

      const user = entry.item_type === 'userMessage'

      if (!user && item?.phase !== 'final_answer') {
        continue
      }

      const time = user ? entry.created_at_ms : entry.completed_at * 1000
      const text = user ? inputText(item?.content) : item.text
      const message = notice(1, row, user ? 'input:' + entry.item_id : entry.turn_id, time, text,
        !user && version === entry.turn_id && row.status === 'completed')

      if (message) {
        items.push({ ...message, user })
      }

      if (items.length === 20) {
        break
      }
    }

    const current = latest && latest.turn_id === version && latest.status === row.status &&
      (latest.status !== 'completed' || items[0]?.revision === row.revision)

    return { items, current }
  } finally {
    db.close()
  }
}

function claudeMessages(row, lines, history, scan) {
  const { items } = scan

  for (let i = lines.length - 1; i >= 0 && items.length < (history ? 20 : 1); i--) {
    let entry

    try {
      entry = JSON.parse(lines[i])
    } catch {
      continue
    }

    if (!entry || entry.isSidechain || entry.isMeta || (history && entry.sessionId !== row[address].id)) {
      continue
    }

    if (entry.type === 'user') {
      scan.current = false

      if (history && !entry.isCompactSummary && entry.message?.role === 'user') {
        const text = inputText(entry.message.content)
        const message = notice(0, row, entry.uuid, Date.parse(entry.timestamp), text, false)

        if (message) {
          items.push({ ...message, user: true })
        }
      }

      continue
    }

    if (entry.type !== 'assistant' || entry.isApiErrorMessage) {
      continue
    }

    const { content, stop_reason: stop } = entry.message || {}
    const time = Date.parse(entry.timestamp)

    if (Array.isArray(content) && stop === 'end_turn') {
      const text = content.filter(block => block?.type === 'text' && typeof block.text === 'string')
        .map(block => block.text).join('\n\n')
      const reply = notice(0, row, entry.uuid, time, text, scan.current)

      if (reply) {
        items.push(reply)
      }
    }

    // Only user-facing questions from a still outstanding prompt are shown
    if (scan.current && row.pose === 2 && stop === 'tool_use' && Array.isArray(content)) {
      const ask = content.find(block => block?.type === 'tool_use' && block.name === 'AskUserQuestion')
      const questions = ask?.input?.questions

      if (Array.isArray(questions)) {
        const text = questions.map(q => q?.question).filter(q => typeof q === 'string').join('\n\n')
        const question = notice(0, row, entry.uuid, time, text, false, true)

        if (question) {
          items.push(question)
        }
      }
    }

    scan.current = false
  }
}

async function readClaudeTail(file, size, row, history) {
  const scan = { items: [], current: true }
  const floor = Math.max(0, size - (history ? maxHistoryTail : maxTail))
  let end = size
  let length = 64 * 1024
  let carry = Buffer.alloc(0)

  while (end > floor && scan.items.length < (history ? 20 : 1)) {
    const start = Math.max(floor, end - length)
    const chunk = Buffer.allocUnsafe(end - start)
    const { bytesRead } = await file.read(chunk, 0, chunk.length, start)

    if (bytesRead !== chunk.length) {
      return null
    }

    // Join split JSON records as bytes, including any partial UTF-8 character
    const block = carry.length ? Buffer.concat([chunk, carry]) : chunk
    const cut = start ? block.indexOf(10) + 1 : 0
    end = start
    length *= 2

    if (start && !cut) {
      carry = block
      continue
    }

    carry = block.subarray(0, cut)
    claudeMessages(row, block.toString('utf8', cut).split('\n'), history, scan)
  }

  return scan.items
}

function readableVersion(previous, next, history) {
  if (!previous || !next) {
    return false
  }

  if (!history || previous === next) {
    return previous === next
  }

  // A growing transcript is useful for reading, never for authorizing a reply
  const [dev, ino, size] = previous.split(':')
  const [newDev, newIno, newSize] = next.split(':')

  return dev === newDev && ino === newIno && BigInt(newSize) > BigInt(size)
}

async function claudeReply(row, history = false) {
  const { id, cwd, version } = row[address]
  const root = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
  const cached = claudeCache.get(row.key)

  if (!history && cached?.revision === row.revision && cached.status === row.status) {
    return cached.reply
  }

  const path = version[1] && await claudeFile(root, id, cwd)

  if (!path) {
    return history && version[1] === '' ? { items: [], current: false } : null
  }

  const file = await open(path, 'r')

  try {
    const info = await file.stat({ bigint: true })
    const startVersion = fileVersion(info)

    if (!readableVersion(version[1], startVersion, history)) {
      return null
    }

    const items = await readClaudeTail(file, Number(info.size), row, history)
    const endVersion = await claudeVersion(root, id, cwd)

    if (!items || !readableVersion(startVersion, endVersion, history)) {
      return null
    }

    if (history) {
      if (endVersion !== version[1]) {
        for (const item of items) {
          item.revision = null
        }
      }

      return { items, current: endVersion === version[1] }
    }

    const reply = items[0] ?? null
    claudeCache.set(row.key, { revision: row.revision, status: row.status, reply })

    return reply
  } finally {
    await file.close()
  }
}

export async function sessionHistory(lists, agent, key) {
  const matches = lists[agent]?.filter(row => row.key === key)

  if (matches?.length !== 1) {
    return null
  }

  const row = matches[0]
  const history = agent === 0 ? await claudeReply(row, true) : codexHistory(row)

  if (!history) {
    return null
  }

  const { items, current } = history
  // Match the eight bytes sent in session polls without granting reply rights to cached messages
  const cacheRevision = current ? row.revision.slice(0, 16) : null
  const writable = Boolean(row.canSend || row.canDirect) && (agent !== 0 || Boolean(items[0]?.revision))

  return { items, writable, cacheRevision }
}

export async function inbox([claude, codex]) {
  const replies = []
  let partial = !claude || !codex
  const tracked = claude?.slice(0, 20) || []

  for (const key of claudeCache.keys()) {
    if (!tracked.some(row => row.key === key)) {
      claudeCache.delete(key)
    }
  }

  for (const row of tracked) {
    try {
      replies.push(await claudeReply(row))
    } catch {
      partial = true
    }
  }

  try {
    replies.push(...codexReplies(codex || []))
  } catch {
    partial = true
  }

  const items = replies.filter(Boolean).sort((a, b) => b.time - a.time).slice(0, 20)

  return { items, partial }
}
