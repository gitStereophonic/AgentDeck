import { open, realpath } from 'node:fs/promises'
import { join, sep } from 'node:path'

const cursors = new Map()
const effects = new Map([
  ['FileChange', 'edited'],
  ['WebSearch', 'searched']
])

export function retainActive(ids) {
  for (const id of cursors.keys()) {
    if (!ids.has(id)) {
      cursors.delete(id)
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
    cursor.pending.add(event.call_id)
  } else if (['function_call_output', 'custom_tool_call_output'].includes(event.type)) {
    cursor.pending.delete(event.call_id)
    cursor.tapUntil = Date.parse(record.timestamp) + 1600
  }
}

export async function activity(root, id, path, turn) {
  try {
    const file = await realpath(path)

    if (!file.startsWith(await realpath(join(root, 'sessions')) + sep) || !file.endsWith('.jsonl')) {
      return null
    }

    const handle = await open(file, 'r')

    try {
      const { size, ino } = await handle.stat()
      let cursor = cursors.get(id)

      if (!cursor || cursor.turn !== turn.turn_id || cursor.ino !== ino || cursor.offset > size) {
        cursor = { turn: turn.turn_id, ino, offset: turn.rollout_byte_offset, pending: new Set() }
        cursors.set(id, cursor)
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
            consume(cursor, JSON.parse(data.toString('utf8', start, end)))
          } catch {
            // Ignore malformed records without logging their contents
          }

          start = end + 1
        }

        cursor.partial = start < data.length ? Buffer.from(data.subarray(start)) : null
      }

      if (cursor.until > Date.now()) {
        return cursor.effect
      }

      return cursor.pending.size || cursor.tapUntil > Date.now() ? 'working' : 'thinking'
    } finally {
      await handle.close()
    }
  } catch {
    cursors.delete(id)

    return null
  }
}
