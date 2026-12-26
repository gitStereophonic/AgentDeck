import { open, realpath } from 'node:fs/promises'
import { join, sep } from 'node:path'

const cursors = new Map()
const claudeCursors = new Map()
const claudeEffects = new Map([
  ['Edit', 'edited'], ['Write', 'edited'], ['MultiEdit', 'edited'], ['NotebookEdit', 'edited'],
  ['WebSearch', 'searched'], ['WebFetch', 'searched']
])
const effects = new Map([
  ['FileChange', 'edited'],
  ['WebSearch', 'searched']
])

export function retainActive(ids, provider = 'codex') {
  const cache = provider === 'claude' ? claudeCursors : cursors

  for (const id of cache.keys()) {
    if (!ids.has(id)) {
      cache.delete(id)
    }
  }
}

function consume(cursor, record) {
  const event = record.payload

  if (record.type === 'event_msg' && event?.type === 'item_completed') {
    const effect = effects.get(event.item?.type)

    if (effect && (!event.item.status || event.item.status === 'completed')) {
      cursor.effect = effect
      cursor.until = Date.parse(record.timestamp) + 3600
    }
  }

  if (record.type !== 'response_item' || !event?.call_id) {
    return
  }

  if (['function_call', 'custom_tool_call'].includes(event.type)) {
    cursor.pending.set(event.call_id, true)
  } else if (['function_call_output', 'custom_tool_call_output'].includes(event.type)) {
    cursor.pending.delete(event.call_id)
    cursor.tapUntil = Date.parse(record.timestamp) + 1600
  }
}

function consumeClaude(cursor, record) {
  const content = record.message?.content

  if (record.isSidechain || !['assistant', 'user'].includes(record.type)) {
    return
  }

  if (record.type === 'user' && !record.isMeta &&
      (typeof content === 'string' || (Array.isArray(content) && content.some(b => b.type === 'text') &&
        !content.some(b => b.type === 'tool_result')))) {
    cursor.pending.clear()
    cursor.until = cursor.tapUntil = 0
  }

  if (!Array.isArray(content)) {
    return
  }

  for (const block of content) {
    if (record.type === 'assistant' && block.type === 'tool_use' && block.id) {
      cursor.pending.set(block.id, claudeEffects.get(block.name) || 'working')
    } else if (record.type === 'user' && block.type === 'tool_result' && block.tool_use_id) {
      const effect = cursor.pending.get(block.tool_use_id)
      cursor.pending.delete(block.tool_use_id)
      const time = Date.parse(record.timestamp)
      cursor.tapUntil = time + 1600

      if (effect && effect !== 'working' && !block.is_error) {
        cursor.effect = effect
        cursor.until = time + 3600
      }
    }
  }
}

export function claudeActivity(root, id, cwd) {
  if (!/^[a-z0-9-]+$/i.test(id) || !cwd) {
    return null
  }

  const directory = join(root, 'projects')
  const path = join(directory, cwd.replace(/[^a-z0-9]/gi, '-'), id + '.jsonl')

  return readActivity(directory, path, claudeCursors, id, consumeClaude)
}

export function activity(root, id, path, turn) {
  return readActivity(join(root, 'sessions'), path, cursors, id, consume, turn)
}

async function readActivity(directory, path, cache, id, consumeRecord, turn) {
  try {
    const file = await realpath(path)

    if (!file.startsWith(await realpath(directory) + sep) || !file.endsWith('.jsonl')) {
      return null
    }

    const handle = await open(file, 'r')

    try {
      const { size, ino } = await handle.stat()
      let cursor = cache.get(id)

      if (!cursor || cursor.turn !== turn?.turn_id || cursor.ino !== ino || cursor.offset > size) {
        const offset = turn ? turn.rollout_byte_offset : Math.max(0, size - 1024 * 1024)
        cursor = { turn: turn?.turn_id, ino, offset, pending: new Map(), skip: !turn && offset > 0 }
        cache.set(id, cursor)
      }

      if (!Number.isSafeInteger(cursor.offset) || cursor.offset < 0 || cursor.offset > size) {
        return null
      }

      while (cursor.offset < size) {
        const buffer = Buffer.allocUnsafe(Math.min(size - cursor.offset, 256 * 1024))
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, cursor.offset)

        if (!bytesRead) {
          break
        }

        cursor.offset += bytesRead
        const chunk = buffer.subarray(0, bytesRead)
        const data = cursor.partial ? Buffer.concat([cursor.partial, chunk]) : chunk
        let start = 0

        for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10, start)) {
          try {
            if (!cursor.skip) {
              consumeRecord(cursor, JSON.parse(data.toString('utf8', start, end)))
            }
          } catch {
            // Ignore malformed records without logging their contents
          }

          cursor.skip = false
          start = end + 1
        }

        if (data.length - start > 4 * 1024 * 1024) {
          cursor.skip = true
        }

        cursor.partial = !cursor.skip && start < data.length ? Buffer.from(data.subarray(start)) : null
      }

      if (cursor.until > Date.now()) {
        return cursor.effect
      }

      return cursor.pending.size || cursor.tapUntil > Date.now() ? 'working' : 'thinking'
    } finally {
      await handle.close()
    }
  } catch {
    cache.delete(id)

    return null
  }
}
