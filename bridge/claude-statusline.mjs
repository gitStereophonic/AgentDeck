import { mkdir, rename, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

// Standalone so the terminal can run an installed copy independently of the Git branch
async function update({ session_id: id, context_window: window }) {
  const usage = window?.current_usage
  const limit = window?.context_window_size
  const percent = window?.used_percentage
  const parts = [usage?.input_tokens, usage?.cache_creation_input_tokens, usage?.cache_read_input_tokens]
  const used = parts.every(n => Number.isSafeInteger(n) && n >= 0) ? parts.reduce((a, b) => a + b, 0) : 0
  const valid = used > 0 && Number.isSafeInteger(used) && Number.isSafeInteger(limit) && limit > 0 &&
    Number.isFinite(percent) && percent >= 0 && percent <= 100
  const label = valid ? Math.round(percent) + '% · ' + used.toLocaleString('en-US') + ' tokens' : '—'
  process.stdout.write('CTX ' + label + '\n')

  if (typeof id !== 'string' || !/^[a-z0-9-]{1,128}$/i.test(id)) {
    return
  }

  const root = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
  const dir = join(root, 'agentdeck-context')
  const temp = join(dir, randomUUID() + '.tmp')
  const sample = valid ? { used, limit, percent } : null
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await writeFile(temp, JSON.stringify(sample), { mode: 0o600, flag: 'wx' })
  await rename(temp, join(dir, id + '.json'))
}

try {
  let raw = ''
  process.stdin.setEncoding('utf8')

  for await (const chunk of process.stdin) {
    raw += chunk
  }

  await update(JSON.parse(raw))
} catch {
  // Keep the terminal usable if the input is incomplete or the cache is unavailable
}
