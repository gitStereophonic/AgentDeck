import { randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { acceptsWorktree, approvalGit, approvalGitFailure, validFocus } from './git.mjs'
import { alertToken, approvalAlert } from './approval-alerts.mjs'
import { bashInput, codexShellText, inspectBash } from './bash-permission.mjs'
import { isClaudePermission, toolProposal } from './tool-permission.mjs'
import { projectTrust } from './approval-trust.mjs'
import { scratchRegistry, scratchRequests } from './approval-scratch.mjs'
import { deliveryTrace, diagnostic, diagnosticError, record, step } from './approval-diagnostics.mjs'

const fields = new Map([
  ['commit', ['text']],
  ['push', ['target']],
  ['merge', ['target', 'text']],
  ['post', ['target', 'text']],
  ['delete', ['target', 'text']],
  ['approve full', ['target', 'text']],
  ['approve focused', ['target', 'text']],
  ['test', []]
])

function printable(value, limit, multiline = false) {
  return typeof value === 'string' && value.length <= limit && value.trim().length > 0 &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(multiline ? value.replaceAll('\n', '') : value)
}

function valid({ action, target, text, worktree, paths, ...other }) {
  const required = fields.get(action)

  if (worktree !== undefined && (!acceptsWorktree(action) ||
      !printable(worktree, 512) || !worktree.startsWith('/'))) {
    return false
  }

  if (!required || Object.keys(other).length || (paths !== undefined && action !== 'approve focused') ||
      (required.includes('text') ? !printable(text, 4000, true) : text !== undefined) ||
      (required.includes('target') ? !printable(target, 512) : target !== undefined)) {
    return false
  }

  if (action === 'push') {
    return /^[a-zA-Z0-9][\w.-]{0,63}$/.test(target)
  }

  if (action === 'merge') {
    return /^refs\/(heads|remotes)\/[\w./-]+$/.test(target) && !target.includes('..')
  }

  if (action === 'delete') {
    if (target === 'paths') {
      return text.split('\n').every(path => path.startsWith('/') && path.length <= 1024)
    }

    if (target === 'branch') {
      return /^refs\/heads\/[^\n]+$/.test(text)
    }

    return target === 'remote-branch' && /^refs\/remotes\/[a-zA-Z0-9][\w.-]{0,63}\/[^\n]+$/.test(text)
  }

  if (action === 'approve focused') {
    return validFocus(target, paths) && text.startsWith('STATUS: BLOCKED\n')
  }

  if (action === 'approve full') {
    return /^origin\/[\w./-]+$/.test(target) && !target.includes('..') && text.startsWith('STATUS: BLOCKED\n')
  }

  return true
}

export const approvalLifetime = 15 * 60_000

// ADV previews carry seconds in one byte. A handoff retains the original deadline
function deviceLifetime(action) {
  return isClaudePermission(action) || action === 'codex' ? 120_000 : 240_000
}

export function recheckUnavailable(reason) {
  return reason === 'sessions_unavailable' || reason === 'git_unavailable'
}

// ADQB reserves high nibbles 0..4 and 8..12 for older clients
// The new values carry the same five sound states and all 28 token bits
const codexReceipts = [5, 6, 7, 13, 14]

export function codexInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return false
  }

  const { workdir, command, description, ...extra } = input

  return !Object.keys(extra).length && printable(workdir, 512) && workdir.startsWith('/') &&
    printable(description, 512) && printable(command, 4000, true) &&
    codexShellText(command, description) && codexShellText(workdir)
}

// Keep the full snapshot in the local MCP process for the form comparison only
export function pendingProposal(view) {
  if (!isClaudePermission(view.action)) {
    return view
  }

  const { id, expires, session, sessionId, cwd, action, blocked } = view

  if (action === 'tool') {
    return { id, expires, session, sessionId, cwd, action, toolName: view.toolName, privatePreview: true,
      next: 'Show only the session, directory and tool. Full arguments appear in the human review form.' }
  }

  return { id, expires, session, sessionId, cwd, action, blocked, privatePreview: true,
    next: 'One Claude Bash invocation. Show this scope only. Full arguments appear in the human review form.' }
}

function quoted(value) {
  return JSON.stringify(value).replace(/[^\x20-\x7eА-Яа-яЁё]/g, c =>
    '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
}

export function toolDetails(view) {
  const lines = ['Однократный вызов инструмента Claude Code ' + quoted(view.toolName)]

  if (view.agentId !== undefined) {
    lines.push('Субагент ' + quoted(view.agentId))
  }

  if (view.mcpServer !== undefined) {
    lines.push('Сервер MCP ' + quoted(view.mcpServer))
  }

  return [...lines, 'Точные параметры в формате JSON', quoted(view.input)]
}

export function bashDetails(view) {
  const input = quoted(view.input)

  return ['Однократный запуск Bash в Claude Code', 'Точные параметры в формате JSON', input,
    view.blocked ? 'Запуск заблокирован · ' + view.blocked : 'Это отдельное решение о запуске команды']
}

async function directoryIdentity(path) {
  if (await realpath(path) !== path) {
    return null
  }

  const info = await stat(path, { bigint: true })

  return info.isDirectory() ? String(info.dev) + '/' + info.ino : null
}

export function approvalQueue(listAgents, {
  lifetime = approvalLifetime, git = approvalGit, notify, fitsDevice = () => true,
  identifySession, verifyOrigin, trust = projectTrust, directory = directoryIdentity,
  registry = scratchRegistry({ identifySession, trust })
} = {}) {
  const scratch = scratchRequests(registry, enqueue)
  const pending = new Map()
  const receipts = new Map()
  const history = []
  const closed = new Map()
  let generation = 0
  let token = 0
  let deviceUntil = 0
  let bashUntil = 0
  let toolUntil = 0
  let pagedUntil = 0
  let codexUntil = 0
  let focusedUntil = 0
  let scratchUntil = 0

  // Keep device metadata in memory only, separate from proposals and Mac reviews
  function report(entry, status, reason = entry.retryReason) {
    const { session, action } = entry.view

    return {
      ref: entry.id.slice(0, 8), session, action, status, reason,
      created: entry.created, at: Date.now(), receivedAt: entry.receivedAt,
      alerted: entry.alert.received(), previewed: Boolean(entry.ticket)
    }
  }

  function remember(ticket, row) {
    if (receipts.size >= 64) {
      const oldest = receipts.keys().next().value
      clearTimeout(receipts.get(oldest).timer)
      receipts.delete(oldest)
    }

    const timer = setTimeout(() => receipts.delete(ticket), 300_000)
    timer.unref()
    receipts.set(ticket, { row, timer })
  }

  function endDevice(entry, status, reason) {
    const row = report(entry, status, reason)
    history.unshift(row)

    if (history.length > 32) {
      history.pop()
    }

    if (entry.ticket) {
      remember(entry.ticket, row)
      delete entry.ticket
    }

    delete entry.previewBody
    entry.alert.close()
    entry.alert = null
  }

  async function snapshot(owner, proposal, rechecking = false, signal) {
    const { sessionId, cwd, pid: requester } = owner

    if (proposal.action === 'scratch') {
      return scratch.check(owner, proposal, signal)
    }

    if (proposal.action === 'codex') {
      if (!printable(cwd, 512) || !cwd.startsWith('/') || await trust(cwd) !== 'trusted') {
        return { error: 'untrusted_project' }
      }

      const identity = await step('codex_session', () => identifySession({ agent: 1, id: sessionId, cwd }))
        .catch(() => null)

      if (!identity || identity.id !== sessionId || identity.cwd !== cwd || !printable(identity.session, 256) ||
          !printable(identity.turn, 128) || (owner.turn && identity.turn !== owner.turn)) {
        return { error: 'session_changed' }
      }

      const root = await directory(proposal.input.workdir).catch(() => null)

      if (!root) {
        return { error: 'invalid_workdir' }
      }

      const source = { sessionId, cwd, turn: identity.turn, root }
      const view = { ...proposal, session: identity.session, sessionId, cwd }

      return { source, view }
    }

    const matches = await step('claude_sessions', async () => {
      const agents = await listAgents()

      if (!Array.isArray(agents)) {
        throw diagnosticError('invalid_list')
      }

      const found = agents.filter(item => item.sessionId === sessionId)

      if (!found.length) {
        const knownProcess = agents.some(item => item.pid === requester && Number.isSafeInteger(requester))
        record('session_detail', !agents.length ? 'empty_list' : knownProcess ? 'different_session' : 'process_missing')
      } else if (found.length > 1) {
        record('session_detail', 'ambiguous_session')
      }

      return found
    })
    const [agent] = matches

    if (matches.length !== 1 || agent.cwd !== cwd || agent.pid !== requester ||
        !['interactive', 'background'].includes(agent.kind) ||
        !Number.isSafeInteger(agent.pid) || agent.pid <= 1 || !Number.isSafeInteger(agent.startedAt) ||
        agent.startedAt <= 0 || !printable(cwd, 512) || !cwd.startsWith('/')) {
      return { error: matches.length ? 'session_changed' : 'session_missing' }
    }

    const { pid, startedAt, kind, name } = agent
    const source = { sessionId, cwd, pid, startedAt, kind, name }

    if (isClaudePermission(proposal.action) && owner.hook) {
      source.hook = owner.hook
    }

    // A known session change takes precedence over a later Git outage
    if (rechecking && (startedAt !== owner.startedAt || kind !== owner.kind || name !== owner.name)) {
      return { error: 'session_changed' }
    }

    let checkout = null
    let blocked

    if (proposal.action === 'bash') {
      const { reason, registration } = await inspectBash(proposal.input, cwd)

      if (reason) {
        record('bash_route', reason)

        blocked = reason
      }

      if (registration) {
        source.registration = registration
      }
    } else if (proposal.action !== 'test' && proposal.action !== 'tool') {
      try {
        const { registration, ...scope } = await step('git_scope', () => git(cwd, proposal))
        checkout = scope

        if (registration) {
          source.registration = registration
        }
      } catch (error) {
        return { error: approvalGitFailure(error) }
      }
    }

    const view = { ...proposal, session: name || 'Claude', sessionId, cwd, checkout }

    if (blocked) {
      view.blocked = blocked
    }

    const serialized = JSON.stringify(view)
    const largeDiff = ['merge', 'approve full', 'approve focused'].includes(proposal.action)

    // ADV checks the entire encoded preview
    if (!printable(view.session, 256) || (!largeDiff && !isClaudePermission(proposal.action) && serialized.length > 8000)) {
      return { error: 'invalid_preview' }
    }

    if (largeDiff && Buffer.byteLength(serialized) > 64 * 1024) {
      return { error: 'preview_too_large' }
    }

    return { source, view }
  }

  function finish(entry, status, reason) {
    if (!pending.delete(entry.id)) {
      return 'expired'
    }

    clearTimeout(entry.timer)
    clearTimeout(entry.connectionTimer)
    entry.signal.removeEventListener('abort', entry.cancel)

    // A slow Git check can cross the deadline before the timer callback runs
    if (Date.now() >= entry.expires) {
      status = 'expired'
      reason = undefined
    }

    if (entry.alert) {
      endDevice(entry, status, reason)
    }

    // Remember delivery only, never the decision or the contents of a closed form
    if (entry.originThread) {
      if (closed.size >= 64) {
        closed.delete(closed.keys().next().value)
      }

      closed.set(entry.id, { threadId: entry.originThread, until: performance.now() + 300_000 })
      setTimeout(id => closed.delete(id), 300_000, entry.id).unref()
    }

    entry.trace('delivery_end', status)
    entry.round.resolve(status)
    entry.resolve({ status, id: entry.id, action: entry.proposal.action, ...(reason ? { reason } : {}) })

    return status
  }

  async function request(source, input, signal) {
    const proposal = structuredClone(input)

    if (!proposal || !valid(proposal)) {
      return { status: 'invalid' }
    }

    return enqueue(source, proposal, signal, false)
  }

  // Only the authenticated PermissionRequest hook can enter this path
  function bash(source, input, signal, agentId) {
    if (!bashInput(input) || (agentId !== undefined && (typeof agentId !== 'string' || !agentId))) {
      return { status: 'invalid_input' }
    }

    if (performance.now() >= bashUntil) {
      record('bash_route', 'adv_unavailable')
    }

    const proposal = { action: 'bash', input: structuredClone(input) }

    if (agentId !== undefined) {
      proposal.agentId = agentId
    }

    return enqueue(source, proposal, signal, false)
  }

  function tool(source, request, signal) {
    const proposal = toolProposal(request)

    if (!proposal) {
      return { status: 'invalid_input' }
    }

    if (performance.now() >= toolUntil) {
      record('tool_route', 'adv_unavailable')
    }

    return enqueue(source, proposal, signal, false)
  }

  // A Codex decision belongs only to the original live tool call
  function codex(source, input, signal) {
    if (!codexInput(input)) {
      return { status: 'invalid' }
    }

    if (performance.now() >= codexUntil) {
      return { status: 'fallback' }
    }

    return enqueue(source, { action: 'codex', input: structuredClone(input) }, signal, true)
  }

  function sendToMac(entry) {
    const privateReview = isClaudePermission(entry.proposal.action)
    entry.route = null
    entry.trace('delivery', 'mac_lookup')

    if (!notify) {
      if (privateReview) {
        finish(entry, 'fallback')
      } else {
        entry.route = 'shared'
        entry.trace('delivery', 'shared')
      }

      return
    }

    const available = () => pending.has(entry.id) && !entry.opened && !entry.reviewing && !entry.deciding &&
      Date.now() < entry.expires
    // Origin matching uses the original Claude call time, even after a late handoff
    const { id, source, proposal, created, expires } = entry
    const setRoute = (direct, threadId, provisional = false) => {
      if (entry.route === null && pending.has(id)) {
        if (privateReview && (!direct || !threadId || !verifyOrigin)) {
          finish(entry, 'fallback')

          return
        }

        if (!entry.originThread) {
          entry.trace('delivery', direct ? 'direct' : 'shared')
        }

        // A failed or ambiguous notification must not publish a verified route in the shared list
        entry.originThread = direct ? threadId : undefined

        if (!provisional || !privateReview) {
          entry.route = direct ? 'direct' : 'shared'
        }
      }
    }

    const notice = outcome => {
      if (outcome === 'skipped') {
        outcome = pending.has(id) && Date.now() < expires ? 'claimed' : 'closed'
      }

      entry.trace('notice', outcome)
    }
    step('notify', () => notify(available, { id, source, proposal, created, expires }, setRoute, notice)).catch(() => {
      notice('failed')

      if (available()) {
        record('route', privateReview || entry.route === 'direct' ? 'check_origin' : 'check_shared')
      }
    }).finally(() => setRoute(false))
  }

  function handoff(entry, reason) {
    if (Date.now() >= entry.expires) {
      finish(entry, 'expired')

      return
    }

    if (entry.deviceOnly) {
      record('route', reason)
      entry.retryReason = reason
      finish(entry, 'fallback')

      return
    }

    endDevice(entry, 'handoff', reason)
    entry.trace('delivery', 'adv_handoff')
    clearTimeout(entry.connectionTimer)
    generation = (generation + 1) & 255
    record('route', reason)
    sendToMac(entry)
  }

  function remainingConnection(entry) {
    if (entry.proposal.action === 'tool') {
      return toolUntil - performance.now()
    }

    if (entry.paged) {
      return pagedUntil - performance.now()
    }

    if (entry.proposal.action === 'scratch') {
      return scratchUntil - performance.now()
    }

    if (entry.proposal.action === 'approve focused') {
      return focusedUntil - performance.now()
    }

    if (entry.proposal.action === 'codex') {
      return codexUntil - performance.now()
    }

    return (entry.proposal.action === 'bash' ? bashUntil : deviceUntil) - performance.now()
  }

  function watchConnection(entry) {
    if (!entry.alert || !pending.has(entry.id)) {
      return
    }

    const remaining = remainingConnection(entry)

    if (remaining > 0) {
      entry.connectionTimer = setTimeout(() => watchConnection(entry), Math.ceil(remaining))

      return
    }

    // Let a claimed answer finish its final check before considering a handoff
    if (entry.deciding) {
      return
    }

    handoff(entry, 'adv_lost')
  }

  function hasSession(id) {
    return [...pending.values()].some(item => item.source.sessionId === id)
  }

  async function enqueue(source, proposal, signal, deviceOnly) {
    if (typeof source?.sessionId !== 'string' ||
        !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(source.sessionId)) {
      return { status: 'invalid_session' }
    }

    if (proposal.action === 'scratch' && performance.now() >= scratchUntil) {
      return { status: 'adv_update_or_connection_required' }
    }

    const initial = await step('snapshot', () => snapshot(source, proposal, false, signal), item => item.error ?? 'ok')
      .catch(error => ({ error: 'sessions_unavailable', details: diagnostic(error) }))

    if (signal.aborted) {
      return { status: 'cancelled' }
    }

    if (initial.error) {
      return { status: initial.error, ...initial.details }
    }

    const connected = remainingConnection({ proposal, deviceOnly }) > 0

    if (deviceOnly && !connected) {
      record('route', 'adv_lost')

      return { status: 'fallback' }
    }

    if (hasSession(source.sessionId)) {
      return { status: 'already_pending' }
    }

    if (pending.size >= 16) {
      return { status: 'queue_full' }
    }

    const fits = connected && fitsDevice(initial.view)
    const paged = connected && !fits && isClaudePermission(proposal.action) && performance.now() < pagedUntil
    const ttl = fits || paged ? Math.min(lifetime, deviceLifetime(proposal.action)) : lifetime

    return new Promise(resolve => {
      const created = Date.now()
      const entry = {
        id: randomUUID(), ...initial, proposal, signal, resolve, round: Promise.withResolvers(),
        created, expires: created + ttl, deviceOnly, paged, trace: deliveryTrace(proposal.action)
      }
      entry.cancel = () => finish(entry, 'cancelled')
      entry.timer = setTimeout(() => finish(entry, 'expired'), ttl)
      signal.addEventListener('abort', entry.cancel, { once: true })
      pending.set(entry.id, entry)
      record('queue', 'pending')

      if (fits || paged) {
        entry.trace('delivery', 'adv')
        entry.alert = approvalAlert()
        generation = (generation + 1) & 255
        token = alertToken(token)
        record('route', 'adv')
        watchConnection(entry)
      } else if (deviceOnly) {
        record('route', connected ? 'adv_preview_too_large' : 'adv_lost')
        finish(entry, 'fallback')
      } else {
        if (connected) {
          record('route', 'adv_preview_too_large')
        }

        sendToMac(entry)
      }
    })
  }

  function canReview(entry, threadId) {
    return !isClaudePermission(entry.proposal.action) || (Boolean(threadId) && entry.originThread === threadId)
  }

  function list(device = false, id, threadId) {
    const visible = entry => entry.route === 'shared' ||
      (typeof threadId === 'string' && entry.originThread === threadId)

    return [...pending.values()].filter(entry =>
      !entry.deciding && entry.expires > Date.now() &&
      (device ? entry.alert : !entry.alert && !entry.reviewing && canReview(entry, threadId) &&
        (id === undefined ? visible(entry) : entry.id === id)))
      .map(entry => {
        const { expires, view } = entry

        if (!device && id === undefined) {
          return { id: entry.id, expires, session: view.session, action: view.action }
        }

        return structuredClone({ id: entry.id, expires, ...view })
      })
  }

  function noticeState(id, threadId) {
    const previous = closed.get(id)

    if (previous && previous.threadId === threadId && performance.now() < previous.until) {
      return 'already_closed'
    }

    const entry = pending.get(id)

    if (entry?.originThread && entry.originThread === threadId && (entry.reviewing || entry.deciding)) {
      return 'review_in_progress'
    }

    return 'unavailable'
  }

  function claim(entry, threadId) {
    if (entry?.originThread && entry.originThread === threadId) {
      entry.opened = true
      entry.route = 'direct'
    }
  }

  function opened(id, threadId, error) {
    const entry = pending.get(id)

    if (entry && canReview(entry, threadId)) {
      entry.trace('delivery', error ? 'preview_failed' : 'preview_sent')

      if (!error) {
        claim(entry, threadId)
      }
    }
  }

  function summary(receipt, supportsFocused = false, supportsScratch = false, supportsPages = false,
    supportsTools = false) {
    // A final recheck still needs the Bridge even after the buttons disappear
    const active = [...pending.values()].filter(e => e.expires > Date.now())

    if (receipt === undefined) {
      return { count: Math.max(active.length, Number(scratch.active())), generation }
    }

    // A late heartbeat cannot reclaim a request already released to Desktop
    for (const entry of active) {
      if (entry.alert && remainingConnection(entry) <= 0) {
        watchConnection(entry)
      }
    }

    const state = codexReceipts.indexOf(receipt >>> 28)
    deviceUntil = performance.now() + 10_000
    codexUntil = state >= 0 ? deviceUntil : 0
    focusedUntil = supportsFocused ? deviceUntil : 0
    scratchUntil = supportsScratch && state >= 0 ? deviceUntil : 0
    bashUntil = state >= 0 || receipt >>> 31 ? deviceUntil : 0
    pagedUntil = supportsPages && state >= 0 ? deviceUntil : 0
    toolUntil = supportsTools ? pagedUntil : 0

    if (state >= 0) {
      receipt = (receipt & 0x0fffffff) | (state << 28)
    } else if (receipt !== null) {
      receipt &= 0x7fffffff
    }

    let count = 0
    let retry = false

    for (const entry of active) {
      if (!entry.alert || !pending.has(entry.id)) {
        continue
      }

      if (remainingConnection(entry) <= 0) {
        watchConnection(entry)
        continue
      }

      count++
      retry = entry.alert.poll(token, receipt) || retry
    }

    return { count, generation, alert: count ? token | (retry ? 0x10000000 : 0) : 0 }
  }

  async function recheck(entry) {
    if (isClaudePermission(entry.proposal.action) && !entry.alert) {
      const { source, proposal, created, originThread } = entry
      const current = await step(proposal.action + '_origin', () => verifyOrigin({ source, proposal, created }, originThread))
        .catch(() => false)

      if (!current) {
        return 'session_changed'
      }
    }

    const now = await step('recheck', () => snapshot(entry.source, entry.proposal, true, entry.signal),
      item => item.error ?? 'ok')
      .catch(() => ({ error: 'sessions_unavailable' }))

    if (pending.get(entry.id) !== entry || Date.now() >= entry.expires) {
      return 'expired'
    }

    if ((entry.deviceOnly || (entry.alert && isClaudePermission(entry.proposal.action))) &&
        (entry.signal.aborted || remainingConnection(entry) <= 0)) {
      return 'device_unavailable'
    }

    if (now.error) {
      return now.error
    }

    if (!isDeepStrictEqual(now.source, entry.source)) {
      record('compare', 'session_changed')

      return 'session_changed'
    }

    const same = isDeepStrictEqual(now.view, entry.view)
    record('compare', same ? 'ok' : 'scope_changed')

    return same ? null : 'scope_changed'
  }

  // Claim the decision before awaiting Git, even if the other screen is still open
  async function decide(entry, word) {
    if (!entry || entry.deciding || pending.get(entry.id) !== entry || Date.now() >= entry.expires) {
      return 'expired'
    }

    entry.deciding = true

    if (entry.alert) {
      entry.receivedAt = Date.now()
      entry.retryReason = undefined
      record('device_answer', 'received')
      entry.trace('delivery', 'adv_answer')
    }

    if (word !== entry.proposal.action) {
      return finish(entry, word === 'decline' ? 'declined' : 'cancelled')
    }

    if (entry.view.blocked) {
      return finish(entry, 'stale', 'scope_changed')
    }

    const reason = await recheck(entry)

    if (recheckUnavailable(reason)) {
      // End both previews without reusing an answer or extending the request
      entry.round.resolve(reason)
      entry.round = Promise.withResolvers()
      entry.deciding = false
      entry.needsPreview = true
      entry.retryReason = reason
      record('decision', 'preview_required')

      if (entry.alert) {
        clearTimeout(entry.connectionTimer)
        watchConnection(entry)
      }

      return reason
    }

    if (reason) {
      return finish(entry, 'stale', reason)
    }

    return finish(entry, word === 'test' ? 'test-only' : 'approved')
  }

  async function preview(id, render) {
    const entry = pending.get(id)

    if (!entry?.alert || entry.deciding || remainingConnection(entry) <= 0) {
      return null
    }

    const round = entry.round
    const reason = entry.proposal.action === 'scratch' ? await scratch.preview(entry) : await recheck(entry)

    if (!entry.alert || entry.deciding || entry.round !== round || pending.get(id) !== entry ||
        remainingConnection(entry) <= 0) {
      return null
    }

    if (recheckUnavailable(reason)) {
      entry.retryReason = reason

      return null
    }

    if (reason) {
      finish(entry, 'stale', reason)

      return null
    }

    const body = render(structuredClone(entry.view), entry.paged)

    if (!body) {
      handoff(entry, 'adv_preview_too_large')

      return null
    }

    if (entry.ticket) {
      remember(entry.ticket, report(entry, 'stale', entry.retryReason ?? 'preview_replaced'))
    }

    entry.ticket = randomUUID()
    entry.trace('delivery', 'adv_preview')
    entry.receivedAt = undefined
    entry.retryReason = undefined
    entry.needsPreview = false

    if (entry.paged) {
      entry.previewBody = body
    }

    return { ticket: entry.ticket, action: entry.proposal.action, expires: entry.expires, body, paged: entry.paged }
  }

  // Read only the existing preview. Paging cannot issue a ticket or extend its lifetime
  function previewPage(ticket) {
    const entry = [...pending.values()].find(item => item.ticket === ticket)

    if (!entry?.paged || !entry.alert || entry.deciding || entry.needsPreview || entry.signal.aborted ||
        !entry.previewBody || remainingConnection(entry) <= 0 || Date.now() >= entry.expires) {
      return null
    }

    return { ticket, action: entry.proposal.action, expires: entry.expires, body: entry.previewBody, paged: true }
  }

  function answer(ticket, word, asyncCheck = false) {
    const entry = ticket && [...pending.values()].find(item =>
      item.alert && remainingConnection(item) > 0 && item.ticket === ticket && !item.needsPreview)

    // The signed answer is claimed synchronously. Poll its ticket during the long rescan
    if (asyncCheck && word === 'scratch' && entry?.proposal.action === word && !entry.deciding &&
        Date.now() < entry.expires) {
      decide(entry, word).catch(() => finish(entry, 'stale', 'scratch_incomplete'))

      return 'checking'
    }

    return decide(entry, word)
  }

  function deviceReport(ticket) {
    const entry = ticket && [...pending.values()].find(item => item.ticket === ticket)

    if (!entry) {
      return receipts.get(ticket)?.row
    }

    const status = Date.now() >= entry.expires ? 'expired' : entry.deciding ? 'checking' : 'waiting'

    return report(entry, status)
  }

  function outcome(ticket) {
    const status = deviceReport(ticket)?.status

    return status === 'handoff' ? 'stale' : status === 'fallback' ? 'unknown' : status ?? 'unknown'
  }

  function reports(ticket) {
    if (ticket === undefined) {
      return structuredClone(history)
    }

    const row = deviceReport(ticket)

    return row ? [{ ...row }] : []
  }

  // Only the original request may act on the decision made on ADV
  async function otherResult(round) {
    const status = await round.promise

    switch (status) {
      case 'approved': return 'approved_on_adv'
      case 'declined': return 'declined_on_adv'
      case 'test-only': return 'test_only_on_adv'
      default: return status
    }
  }

  async function review(id, ask, signal, threadId) {
    const entry = pending.get(id)

    if (entry && (entry.alert || !canReview(entry, threadId))) {
      return 'unavailable'
    }

    if (entry?.reviewing) {
      return 'review_in_progress'
    }

    if (!entry || entry.deciding || signal.aborted) {
      return 'unavailable'
    }

    if (isClaudePermission(entry.proposal.action)) {
      claim(entry, threadId)
    }

    entry.trace('delivery', 'review_started')
    entry.reviewing = true
    const round = entry.round
    // Losing the Desktop transport ends only this review. Do not reopen it
    // automatically or withdraw the original request from the paired ADV
    const disconnected = Promise.withResolvers()
    signal.addEventListener('abort', disconnected.resolve, { once: true })

    try {
      const reason = await recheck(entry)

      if (entry.deciding || entry.round !== round || !pending.has(id)) {
        return otherResult(round)
      }

      if (recheckUnavailable(reason)) {
        entry.trace('delivery', 'recheck_unavailable')

        return reason
      }

      if (reason) {
        return finish(entry, 'stale', reason)
      }

      if (signal.aborted) {
        entry.trace('delivery', 'review_disconnected')

        return 'unavailable'
      }

      // A decision on ADV or expiry must also release the waiting Desktop review
      const written = error => entry.trace('delivery', error ? 'form_failed' : 'form_sent')
      const reply = await Promise.race([
        ask(structuredClone({ id, expires: entry.expires, ...entry.view }), written),
        round.promise,
        disconnected.promise
      ])

      if (entry.deciding || entry.round !== round || !pending.has(id)) {
        return otherResult(round)
      }

      if (signal.aborted) {
        entry.trace('delivery', 'form_disconnected')

        return 'unavailable'
      }

      entry.trace('delivery', 'reply_received')

      if (reply?.action === 'decline' || reply?.action === 'cancel') {
        return decide(entry, reply.action === 'decline' ? 'decline' : null)
      }

      const confirmation = reply?.content?.confirmation

      if (reply?.action !== 'accept' || typeof confirmation !== 'string' ||
          !/^[A-Za-z ]+$/.test(confirmation) || confirmation.toLowerCase() !== entry.proposal.action ||
          !isDeepStrictEqual(reply.content, { confirmation })) {
        entry.trace('delivery', 'invalid_reply')

        return 'invalid_reply'
      }

      return await decide(entry, entry.proposal.action)
    } catch {
      entry.trace('delivery', signal.aborted ? 'form_disconnected' : 'review_failed')

      return 'unavailable'
    } finally {
      signal.removeEventListener('abort', disconnected.resolve)
      entry.reviewing = false
    }
  }

  return { request, scratch: scratch.request, bash, tool, previewPage, codex, list, noticeState, opened, review, summary,
    preview, answer, outcome, reports, hasSession }
}
