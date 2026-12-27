import { open, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { claudeFile, fileVersion, resolveTranscript } from './activity.mjs'

const cache = new Map()
const positive = n => Number.isSafeInteger(n) && n > 0
const percentage = (used, limit) => Math.min(100, Math.round(100 * used / limit))

// undefined skips a record, null prevents crossing a context reset
function codexSample({ type, payload }) {
  if (type === 'compacted' || (type === 'event_msg' &&
      ['context_compacted', 'thread_rolled_back'].includes(payload?.type))) {
    return null
  }

  if (type !== 'event_msg' || payload?.type !== 'token_count' || !payload.info) {
    return
  }

  const used = payload.info.last_token_usage?.total_tokens
  const limit = payload.info.model_context_window

  if (!positive(used) || !positive(limit)) {
    return null
  }

  return { used, limit, percent: percentage(used, limit), source: 'codex' }
}

function claudeSample(row) {
  if (row.isSidechain) {
    return
  }

  if ((row.type === 'system' && row.subtype === 'compact_boundary') || row.isCompactSummary) {
    return null
  }

  const message = row.message

  if (row.type !== 'assistant' || row.isApiErrorMessage || message?.model === '<synthetic>' || !message?.usage) {
    return
  }

  const u = message.usage
  const parts = [u.input_tokens, u.cache_creation_input_tokens, u.cache_read_input_tokens]

  if (!parts.every(n => Number.isSafeInteger(n) && n >= 0)) {
    return null
  }

  const used = parts.reduce((sum, n) => sum + n, 0)

  if (!positive(used)) {
    return
  }

  // A user can override the default auto-compact window, so never report it as measured
  const known = /^claude-(opus|sonnet|haiku)-5(-\d+)?$/.test(message.model)
  const limit = known && used <= 400000 ? 400000 : null

  return { used, limit, percent: limit ? percentage(used, limit) : null, source: limit ? 'estimate' : 'tokens' }
}

async function tail(file, size, sample) {
  const handle = await open(file, 'r')

  try {
    // Start at the most recent newline and ignore the line still being written
    for (const budget of [65536, 524288, 4194304]) {
      const length = Math.min(size, budget)
      const buffer = Buffer.allocUnsafe(length)
      const { bytesRead } = await handle.read(buffer, 0, length, size - length)

      if (bytesRead !== length) {
        return null
      }

      let end = buffer.lastIndexOf(10)

      while (end > 0) {
        const start = buffer.lastIndexOf(10, end - 1) + 1

        if (!start && size > length) {
          break
        }

        try {
          const value = sample(JSON.parse(buffer.toString('utf8', start, end)))

          if (value !== undefined) {
            return value
          }
        } catch {
          // Ignore malformed lines without logging transcript content
        }

        end = start - 1
      }

      if (size === length) {
        break
      }
    }

    return null
  } finally {
    await handle.close()
  }
}

async function latest(file, sample) {
  if (!file) {
    return null
  }

  const info = await stat(file, { bigint: true })
  const version = fileVersion(info)

  if (!version) {
    return null
  }

  const old = cache.get(file)

  if (old?.version === version) {
    return old.value
  }

  const value = await tail(file, Number(info.size), sample)
  cache.set(file, { version, value })

  if (cache.size > 96) {
    cache.delete(cache.keys().next().value)
  }

  return value
}

export async function codexContext(root, path) {
  try {
    const file = await resolveTranscript(join(root, 'sessions'), path)

    return await latest(file, codexSample)
  } catch {
    return null
  }
}

export async function claudeContext(root, id, cwd) {
  let recent

  try {
    recent = await latest(await claudeFile(root, id, cwd), claudeSample)
  } catch {
    return null
  }

  if (!recent) {
    return null
  }

  try {
    const path = join(root, 'agentdeck-context', id + '.json')
    const data = JSON.parse(await readFile(path, 'utf8'))

    if (data?.used === recent.used && positive(data.limit) &&
        Number.isFinite(data.percent) && data.percent >= 0 && data.percent <= 100) {
      return { used: data.used, limit: data.limit, percent: data.percent, source: 'statusline' }
    }
  } catch {
    // A session may not have run the optional status line yet
  }

  return recent
}
