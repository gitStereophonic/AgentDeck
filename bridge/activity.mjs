import { lstat, open, realpath, stat } from 'node:fs/promises'
import { basename, dirname, join, sep } from 'node:path'
import { callOperation, commandOperation, toolOperation } from './operations.mjs'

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

function signal(cursor, action, timestamp) {
  const time = Date.parse(timestamp)

  if (!action || !Number.isFinite(time)) {
    return
  }

  if (action === 'push' && cursor.operation === 'commit' && time < cursor.expires) {
    action = 'commitPush'
  }

  cursor.operation = action
  cursor.expires = time + 5200
}

function consume(cursor, record) {
  const event = record.payload

  if (record.type === 'event_msg' && event?.type === 'item_completed') {
    const item = event.item

    if (item?.type === 'CommandExecution') {
      signal(cursor, commandOperation(item.command), record.timestamp)
    } else if (item?.type === 'McpToolCall' && !item.readOnlyHint) {
      signal(cursor, toolOperation(item.tool), record.timestamp)
    }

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
    const action = callOperation(event)
    cursor.pending.set(event.call_id, action)
    signal(cursor, action, record.timestamp)
  } else if (['function_call_output', 'custom_tool_call_output'].includes(event.type)) {
    signal(cursor, cursor.pending.get(event.call_id), record.timestamp)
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
    cursor.until = cursor.tapUntil = cursor.expires = 0
  }

  if (!Array.isArray(content)) {
    return
  }

  for (const block of content) {
    if (record.type === 'assistant' && block.type === 'tool_use' && block.id) {
      const action = block.name === 'Bash' ? commandOperation(block.input?.command) : toolOperation(block.name)
      cursor.pending.set(block.id, { action, effect: claudeEffects.get(block.name) })
      signal(cursor, action, record.timestamp)
    } else if (record.type === 'user' && block.type === 'tool_result' && block.tool_use_id) {
      const { action, effect } = cursor.pending.get(block.tool_use_id) || {}
      signal(cursor, action, record.timestamp)
      cursor.pending.delete(block.tool_use_id)
      const time = Date.parse(record.timestamp)
      cursor.tapUntil = time + 1600

      if (effect && !block.is_error) {
        cursor.effect = effect
        cursor.until = time + 3600
      }
    }
  }
}

function claudeTranscript(root, id, cwd) {
  if (typeof id !== 'string' || !/^[a-z0-9-]+$/i.test(id) || !cwd) {
    return null
  }

  const directory = join(root, 'projects')
  const path = join(directory, cwd.replace(/[^a-z0-9]/gi, '-'), id + '.jsonl')

  return { directory, path }
}

export async function claudeFile(root, id, cwd) {
  const transcript = claudeTranscript(root, id, cwd)

  return transcript && resolveTranscript(transcript.directory, transcript.path)
}

export function fileVersion(info) {
  return info.isFile() ? [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':') : null
}

export async function claudeVersion(root, id, cwd, allowNew = false) {
  try {
    const file = await claudeFile(root, id, cwd)

    return file && fileVersion(await stat(file, { bigint: true }))
  } catch (error) {
    // A newly backgrounded chat has no transcript until its first turn
    if (allowNew && error.code === 'ENOENT') {
      const { directory, path } = claudeTranscript(root, id, cwd)

      try {
        const parent = dirname(path)

        if (await realpath(parent) !== join(await realpath(directory), basename(parent))) {
          return null
        }

        // Only an absent file is new, never a broken link or an inaccessible transcript
        return await lstat(path).then(() => null, err => err.code === 'ENOENT' ? '' : null)
      } catch {
        return null
      }
    }

    return null
  }
}

export function claudeActivity(root, id, cwd) {
  const transcript = claudeTranscript(root, id, cwd)

  if (!transcript) {
    return null
  }

  return readActivity(transcript.directory, transcript.path, claudeCursors, id, consumeClaude)
}

export function activity(root, id, path, turn) {
  return readActivity(join(root, 'sessions'), path, cursors, id, consume, turn)
}

export async function resolveTranscript(directory, path) {
  const file = await realpath(path)

  return file.startsWith(await realpath(directory) + sep) && file.endsWith('.jsonl') ? file : null
}

async function readActivity(directory, path, cache, id, consumeRecord, turn) {
  try {
    const file = await resolveTranscript(directory, path)

    if (!file) {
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

      if (cursor.expires > Date.now()) {
        return cursor.operation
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
