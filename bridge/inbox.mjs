import { createHash } from 'node:crypto'
import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { claudeFile, fileVersion } from './activity.mjs'
import { address } from './delivery.mjs'

const claudeCache = new Map()
const maxTail = 2 * 1024 * 1024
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

function lastClaudeReply(row, lines) {
  let current = true

  for (let i = lines.length - 1; i >= 0; i--) {
    let entry

    try {
      entry = JSON.parse(lines[i])
    } catch {
      continue
    }

    if (!entry || entry.isSidechain || entry.isMeta) {
      continue
    }

    if (entry.type === 'user') {
      current = false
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
      const reply = notice(0, row, entry.uuid, time, text, current)

      if (reply) {
        return reply
      }
    }

    // Only user-facing questions from a still outstanding prompt are shown
    if (current && row.pose === 2 && stop === 'tool_use' && Array.isArray(content)) {
      const ask = content.find(block => block?.type === 'tool_use' && block.name === 'AskUserQuestion')
      const questions = ask?.input?.questions

      if (Array.isArray(questions)) {
        const text = questions.map(q => q?.question).filter(q => typeof q === 'string').join('\n\n')
        const question = notice(0, row, entry.uuid, time, text, false, true)

        if (question) {
          return question
        }
      }
    }

    current = false
  }

  return null
}

async function claudeReply(row) {
  const { id, cwd, version } = row[address]
  const root = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
  const cached = claudeCache.get(row.key)

  if (cached?.revision === row.revision && cached.status === row.status) {
    return cached.reply
  }

  const path = version[1] && await claudeFile(root, id, cwd)

  if (!path) {
    return null
  }

  const file = await open(path, 'r')

  try {
    const info = await file.stat({ bigint: true })

    if (fileVersion(info) !== version[1]) {
      return null
    }

    const size = Number(info.size)
    const start = Math.max(0, size - maxTail)
    const buffer = Buffer.alloc(size - start)
    const { bytesRead } = await file.read(buffer, 0, buffer.length, start)

    if (bytesRead !== buffer.length || fileVersion(await file.stat({ bigint: true })) !== version[1]) {
      return null
    }

    const lines = buffer.toString('utf8').split('\n')

    if (start) {
      lines.shift()
    }

    const reply = lastClaudeReply(row, lines)
    claudeCache.set(row.key, { revision: row.revision, status: row.status, reply })

    return reply
  } finally {
    await file.close()
  }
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
