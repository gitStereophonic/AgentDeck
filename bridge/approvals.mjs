import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { approvalGit } from './git.mjs'

const fields = new Map([
  ['commit', ['text']],
  ['push', ['target']],
  ['merge', ['target', 'text']],
  ['post', ['target', 'text']],
  ['test', []]
])

function printable(value, limit, multiline = false) {
  return typeof value === 'string' && value.length <= limit && value.trim().length > 0 &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(multiline ? value.replaceAll('\n', '') : value)
}

function valid({ action, target, text, ...other }) {
  const required = fields.get(action)

  if (!required || Object.keys(other).length ||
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

  return true
}

export function approvalQueue(listAgents, { lifetime = 180000, git = approvalGit, notify } = {}) {
  const pending = new Map()
  let generation = 0

  async function snapshot({ sessionId, cwd, pid: requester }, proposal) {
    const matches = (await listAgents()).filter(item => item.sessionId === sessionId)
    const [agent] = matches

    if (matches.length !== 1 || agent.cwd !== cwd || agent.pid !== requester ||
        !['interactive', 'background'].includes(agent.kind) ||
        !Number.isSafeInteger(agent.pid) || agent.pid <= 1 || !Number.isSafeInteger(agent.startedAt) ||
        agent.startedAt <= 0 || !printable(cwd, 512) || !cwd.startsWith('/')) {
      throw new Error('Expected a single live Claude session')
    }

    const { pid, startedAt, kind, name } = agent
    const checkout = proposal.action === 'test' ? null : await git(cwd, proposal)
    const source = { sessionId, cwd, pid, startedAt, kind, name }
    const view = { ...proposal, session: name || 'Claude', sessionId, cwd, checkout }

    if (!printable(view.session, 256) || JSON.stringify(view).length > 8000) {
      throw new Error('Cannot display complete request')
    }

    return { source, view }
  }

  function finish(entry, status) {
    if (!pending.delete(entry.id)) {
      return 'expired'
    }

    clearTimeout(entry.timer)
    entry.signal.removeEventListener('abort', entry.cancel)
    entry.resolve({ status, id: entry.id, action: entry.proposal.action })

    return status
  }

  async function request(source, input, signal) {
    const proposal = structuredClone(input)

    if (!proposal || !valid(proposal) || typeof source?.sessionId !== 'string' ||
        !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(source.sessionId)) {
      return { status: 'invalid' }
    }

    const initial = await snapshot(source, proposal).catch(() => null)

    if (!initial || signal.aborted || pending.size >= 16 ||
        [...pending.values()].some(item => item.source.sessionId === source.sessionId)) {
      return { status: 'unavailable' }
    }

    return new Promise(resolve => {
      const entry = {
        id: randomUUID(), ...initial, proposal, signal, resolve, expires: Date.now() + lifetime
      }
      entry.cancel = () => finish(entry, 'cancelled')
      entry.timer = setTimeout(() => finish(entry, 'expired'), lifetime)
      signal.addEventListener('abort', entry.cancel, { once: true })
      pending.set(entry.id, entry)
      generation = (generation + 1) & 255

      if (notify) {
        const available = () => pending.has(entry.id) && !entry.reviewing && Date.now() < entry.expires
        // A failed or delayed notification must never decide or resubmit the request
        Promise.resolve().then(() => notify(available)).catch(() => {
          console.error('AgentDeck approval notification unavailable, check the queue manually')
        })
      }
    })
  }

  function list(device = false) {
    return [...pending.values()].filter(entry =>
      !entry.deciding && (device || !entry.reviewing) && entry.expires > Date.now())
      .map(({ id, expires, view }) => structuredClone({ id, expires, ...view }))
  }

  function summary() {
    const count = [...pending.values()].filter(e => !e.deciding && e.expires > Date.now()).length

    return { count, generation }
  }

  async function same(entry) {
    const now = await snapshot(entry.source, entry.proposal).catch(() => null)

    return now && pending.get(entry.id) === entry && Date.now() < entry.expires &&
      isDeepStrictEqual(now.source, entry.source) && isDeepStrictEqual(now.view, entry.view)
  }

  // Claim the decision before awaiting Git, even if the other screen is still open
  async function decide(entry, word) {
    if (!entry || entry.deciding || pending.get(entry.id) !== entry || Date.now() >= entry.expires) {
      return 'expired'
    }

    entry.deciding = true

    if (word !== entry.proposal.action) {
      return finish(entry, word === 'decline' ? 'declined' : 'cancelled')
    }

    if (!await same(entry)) {
      return finish(entry, 'stale')
    }

    return finish(entry, word === 'test' ? 'test-only' : 'approved')
  }

  async function preview(id, render) {
    const entry = pending.get(id)

    if (!entry || !await same(entry) || entry.deciding) {
      return null
    }

    const body = render(structuredClone(entry.view))

    if (!body) {
      return null
    }

    entry.ticket = randomUUID()

    return { ticket: entry.ticket, action: entry.proposal.action, expires: entry.expires, body }
  }

  function answer(ticket, word) {
    const entry = ticket && [...pending.values()].find(item => item.ticket === ticket)

    return decide(entry, word)
  }

  async function review(id, ask, signal) {
    const entry = pending.get(id)

    if (!entry || entry.reviewing || entry.deciding || signal.aborted) {
      return 'unavailable'
    }

    entry.reviewing = true
    signal.addEventListener('abort', entry.cancel, { once: true })

    try {
      if (!await same(entry)) {
        return finish(entry, 'stale')
      }

      if (entry.deciding) {
        return 'unavailable'
      }

      const reply = await ask(structuredClone({ id, expires: entry.expires, ...entry.view }))

      if (reply?.action !== 'accept' ||
          !isDeepStrictEqual(reply.content, { confirmation: entry.proposal.action })) {
        return decide(entry, reply?.action === 'decline' ? 'decline' : null)
      }

      return await decide(entry, reply.content.confirmation)
    } catch {
      return finish(entry, 'unavailable')
    } finally {
      signal.removeEventListener('abort', entry.cancel)
    }
  }

  return { request, list, review, summary, preview, answer }
}
