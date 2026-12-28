import { execFile } from 'node:child_process'
import { constants, existsSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { approvalOrigin } from './approval-origin.mjs'
import { trustedProject } from './approval-trust.mjs'
import { record, step } from './approval-diagnostics.mjs'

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

    const { enabled, threadId, cwd, routeToOrigin } = JSON.parse(await file.readFile('utf8'))

    if (enabled !== true) {
      return null
    }

    if (typeof threadId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(threadId) ||
        typeof cwd !== 'string' || !isAbsolute(cwd)) {
      throw new Error('Expected a Codex thread UUID and project path')
    }

    return { threadId, cwd, routeToOrigin: routeToOrigin === true }
  } finally {
    await file.close()
  }
}

function threadInfo(threadId) {
  const root = process.env.CODEX_HOME || join(homedir(), '.codex')
  const db = new DatabaseSync(join(root, 'state_5.sqlite'), { readOnly: true })

  try {
    return db.prepare(`
      SELECT cwd, updated_at FROM threads WHERE id = ? AND archived = 0 AND source IN ('vscode', 'appServer')
    `).get(threadId)
  } finally {
    db.close()
  }
}

function busy(threadId) {
  const root = process.env.CODEX_HOME || join(homedir(), '.codex')
  const db = new DatabaseSync(join(root, 'thread_history_1.sqlite'), { readOnly: true })

  try {
    const turn = db.prepare(`
      SELECT status FROM thread_turns WHERE thread_id = ? ORDER BY rollout_ordinal DESC LIMIT 1
    `).get(threadId)

    return !['completed', 'interrupted', 'failed'].includes(turn?.status)
  } finally {
    db.close()
  }
}

async function originTarget(folder, request, available) {
  // The relay may still be waiting for the first transcript entry
  let threadId = null

  for (let attempt = 0; attempt < 3 && available(); attempt++) {
    threadId = await step('origin', () => approvalOrigin(folder, request), id => id ? 'matched' : 'unmatched')
      .catch(() => null)

    if (threadId || attempt === 2) {
      break
    }

    await delay(1500)
  }

  if (!threadId || !available()) {
    return null
  }

  // Give Codex time to finish the send before falling back to the review chat
  for (let attempt = 0; attempt < 6 && available() && busy(threadId); attempt++) {
    await delay(1500)
  }

  const thread = threadInfo(threadId)

  if (!thread || !available() || busy(threadId) || !await trustedProject(thread.cwd)) {
    return null
  }

  if (await approvalOrigin(folder, request) !== threadId) {
    return null
  }

  return { threadId, cwd: thread.cwd }
}

export async function notifyCodex(folder, available, request, setRoute) {
  const config = await destination(folder)

  if (!config || !available()) {
    record('route', config ? 'closed' : 'disabled')

    return
  }

  const origin = config.routeToOrigin && request
    ? await step('origin_target', () => originTarget(folder, request, available), item => item ? 'matched' : 'fallback')
      .catch(() => null) : null
  const settings = await destination(folder)

  if (!settings || !available()) {
    record('route', settings ? 'closed' : 'disabled')

    return
  }

  const direct = settings.routeToOrigin && origin && origin.threadId !== settings.threadId &&
    threadInfo(origin.threadId)?.cwd === origin.cwd
  const target = direct ? origin : settings
  const before = threadInfo(target.threadId)

  if (before?.cwd !== target.cwd || !await trustedProject(target.cwd) || !available()) {
    record('route', available() ? 'target_unavailable' : 'closed')

    return
  }

  // An ambiguous queue result may already have posted. Never send a second message
  const notice = direct
    ? 'AgentDeck · Проверь запрос Claude через agentdeck_approvals.pending по ID ' + request.id +
      ' и покажи предложение перед review'
    : message
  // The shared chat may list requests before the CLI exits. The origin has the ID
  if (!direct) {
    setRoute(false)
  }

  record('route', direct ? 'direct' : 'shared')
  await step('codex_queue', () => run('codex', ['queue', '--thread', target.threadId, '--message=' + notice], {
    cwd: target.cwd, timeout: 8000
  }))

  if (direct) {
    setRoute(true)
  }

  await delay(12_000)

  if (!available()) {
    return
  }

  // Wake a dormant Desktop thread once, without resubmitting the message
  const current = await destination(folder)
  const after = threadInfo(target.threadId)

  if (current?.threadId !== settings.threadId || current.cwd !== settings.cwd ||
      (direct && !current.routeToOrigin) || after?.cwd !== target.cwd || after.updated_at !== before.updated_at ||
      !await trustedProject(target.cwd) || !available()) {
    return
  }

  const app = ['/Applications/ChatGPT.app', '/Applications/Codex.app'].find(existsSync)

  if (!app) {
    throw new Error('Desktop app unavailable')
  }

  await step('wake_desktop', () =>
    run('/usr/bin/open', ['-g', '-a', app, 'codex://threads/' + target.threadId], { timeout: 8000 }))
}
