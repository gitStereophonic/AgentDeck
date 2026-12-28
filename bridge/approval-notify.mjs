import { execFile } from 'node:child_process'
import { constants, existsSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'

const run = promisify(execFile)
const message = 'AgentDeck · Проверь ожидающие запросы Claude'

async function destination(folder) {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  const file = await open(join(folder, 'notify.json'), flags).catch(error => {
    if (error.code !== 'ENOENT') {
      throw error
    }
  })

  if (!file) {
    return null
  }

  try {
    const info = await file.stat()

    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o022) || info.size > 4096) {
      throw new Error('Expected a private notification configuration')
    }

    const { enabled, threadId, cwd } = JSON.parse(await file.readFile('utf8'))

    if (enabled !== true) {
      return null
    }

    if (typeof threadId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(threadId) ||
        typeof cwd !== 'string' || !isAbsolute(cwd)) {
      throw new Error('Expected a Codex thread UUID and project path')
    }

    return { threadId, cwd }
  } finally {
    await file.close()
  }
}

function threadActivity(target) {
  const root = process.env.CODEX_HOME || join(homedir(), '.codex')
  const db = new DatabaseSync(join(root, 'state_5.sqlite'), { readOnly: true })

  try {
    const thread = db.prepare(`
      SELECT cwd, updated_at FROM threads WHERE id = ? AND archived = 0 AND source IN ('vscode', 'appServer')
    `).get(target.threadId)

    if (thread?.cwd !== target.cwd) {
      throw new Error('Notification thread unavailable')
    }

    return thread.updated_at
  } finally {
    db.close()
  }
}

export async function notifyCodex(folder, available) {
  const target = await destination(folder)

  if (!target || !available()) {
    return
  }

  const before = threadActivity(target)
  // Never put proposal data in a user message or process arguments
  await run('codex', ['queue', '--thread', target.threadId, '--message=' + message], {
    cwd: target.cwd, timeout: 8000
  })
  await delay(12_000)

  if (!available()) {
    return
  }

  // Queueing does not load a dormant Desktop thread. Wake the original
  // destination once, without resubmitting the message or changing focus
  const current = await destination(folder)

  if (current?.threadId !== target.threadId || current.cwd !== target.cwd ||
      !available() || threadActivity(target) !== before) {
    return
  }

  const app = ['/Applications/ChatGPT.app', '/Applications/Codex.app'].find(existsSync)

  if (!app) {
    throw new Error('Desktop app unavailable')
  }

  await run('/usr/bin/open', ['-g', '-a', app, 'codex://threads/' + target.threadId], { timeout: 8000 })
}
