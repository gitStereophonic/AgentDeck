import { execFile } from 'node:child_process'
import { constants, existsSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { approvalOrigin } from './approval-origin.mjs'
import { isClaudePermission } from './tool-permission.mjs'
import { projectTrust } from './approval-trust.mjs'
import { record, step } from './approval-diagnostics.mjs'

const run = promisify(execFile)
const message = 'AgentDeck · Проверь ожидающие запросы Claude'

async function trustedProject(cwd) {
  const reason = await projectTrust(cwd)
  record('route_trust', reason)

  return reason === 'trusted'
}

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

// Turn activity only affects timing. A missing history database never changes the destination
function activeTurn(threadId) {
  const root = process.env.CODEX_HOME || join(homedir(), '.codex')
  let db

  try {
    db = new DatabaseSync(join(root, 'thread_history_1.sqlite'), { readOnly: true, timeout: 50 })
    const turn = db.prepare(`
      SELECT status FROM thread_turns WHERE thread_id = ? ORDER BY rollout_ordinal DESC LIMIT 1
    `).get(threadId)

    return turn?.status === 'inProgress'
  } catch {
    return false
  } finally {
    db?.close()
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

  const thread = threadInfo(threadId)

  if (!thread) {
    record('origin_detail', 'thread_unavailable')

    return null
  }

  if (!available() || !await trustedProject(thread.cwd)) {
    return null
  }

  if (await approvalOrigin(folder, request) !== threadId) {
    record('origin_detail', 'origin_changed')

    return null
  }

  return { threadId, cwd: thread.cwd }
}

export async function verifyPermissionOrigin(folder, request, threadId) {
  const config = await destination(folder)
  const thread = threadInfo(threadId)

  return Boolean(config?.routeToOrigin && thread && await trustedProject(thread.cwd) &&
    await approvalOrigin(folder, request) === threadId)
}

export async function notifyCodex(folder, available, request, setRoute, report) {
  const config = await destination(folder)

  if (!config || !available()) {
    report(config ? 'skipped' : 'disabled')
    record('route', config ? 'closed' : 'disabled')

    return
  }

  const origin = config.routeToOrigin && request
    ? await step('origin_target', () => originTarget(folder, request, available), item => item ? 'matched' : 'fallback')
      .catch(() => null) : null
  const settings = await destination(folder)

  if (!settings || !available()) {
    report(settings ? 'skipped' : 'disabled')
    record('route', settings ? 'closed' : 'disabled')

    return
  }

  const permission = isClaudePermission(request?.proposal?.action)
  const direct = settings.routeToOrigin && origin && (permission || origin.threadId !== settings.threadId) &&
    threadInfo(origin.threadId)?.cwd === origin.cwd

  // Native permissions are private to the initiating turn, even with a shared inbox configured
  if (permission && !direct) {
    report('no_origin')
    record(request.proposal.action + '_route', 'no_origin')

    return
  }

  const target = direct ? origin : settings
  let before = threadInfo(target.threadId)

  if (before?.cwd !== target.cwd || !await trustedProject(target.cwd) || !available()) {
    const pending = available()
    report(pending ? 'target_unavailable' : 'skipped')
    record('route', pending ? 'target_unavailable' : 'closed')

    return
  }

  if (direct) {
    // Expose the request to pending immediately, before queuing a new turn
    setRoute(true, target.threadId, true)
    const wait = Math.min(15, Math.floor((request.expires - Date.now() - 30_000) / 1000))
    let elapsed = 0

    while (elapsed < wait && request.expires - Date.now() >= 31_000 && available() && activeTurn(target.threadId)) {
      await delay(1000)
      elapsed++
    }

    if (!available()) {
      setRoute(true, target.threadId)
      report('skipped')
      record('route', 'notice_skipped')

      return
    }

    if (elapsed) {
      const current = await destination(folder)
      before = threadInfo(target.threadId)

      if (!current?.routeToOrigin || current.threadId !== settings.threadId || current.cwd !== settings.cwd ||
          before?.cwd !== target.cwd || !await trustedProject(target.cwd) ||
          await approvalOrigin(folder, request) !== target.threadId) {
        record('origin_detail', 'recheck_failed')
        report('recheck_failed')
        record('route', 'notice_skipped')

        return
      }

      if (!available()) {
        report('skipped')
        record('route', 'notice_skipped')

        return
      }
    }
  }

  // An ambiguous queue result may already have posted. Never send a second message
  const instruction = permission
    ? ' и покажи только сессию, каталог и инструмент перед review. Полные аргументы только в форме'
    : ' и покажи предложение перед review'
  const notice = direct
    ? 'AgentDeck · Проверь запрос Claude через agentdeck_approvals.pending по ID ' + request.id + instruction
    : message
  // The shared chat may list requests before the CLI exits. The origin has the ID
  if (!direct) {
    setRoute(false)
  }

  record('route', direct ? 'direct' : 'shared')
  await step('codex_queue', () => run('codex', ['queue', '--thread', target.threadId, '--message=' + notice], {
    cwd: target.cwd, timeout: 8000
  }))
  report('queued')

  if (direct) {
    setRoute(true, target.threadId)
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
