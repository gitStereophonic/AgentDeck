// The last two events clear an MCP hint without carrying the response or URL
const kinds = new Map([
  ['permission_prompt', 1], ['elicitation_dialog', 2], ['elicitation_url_dialog', 3],
  ['elicitation_complete', 0], ['elicitation_response', 0]
])

export function noticeRequest(event) {
  if (event?.hook_event_name !== 'Notification' || !kinds.has(event.notification_type) ||
      typeof event.session_id !== 'string' || typeof event.cwd !== 'string') {
    return null
  }

  return { op: 'local_prompt', type: event.notification_type, sessionId: event.session_id, cwd: event.cwd }
}

function stillWaiting(agents, { owner, kind }) {
  const matches = agents.filter(agent => agent.sessionId === owner.id)
  const [agent] = matches

  if (matches.length !== 1 || agent.pid !== owner.pid || agent.startedAt !== owner.startedAt ||
      agent.cwd !== owner.cwd || !['waiting', 'blocked'].includes(agent.status || agent.state)) {
    return false
  }

  // Claude can switch prompts without an observable idle state between them
  if (agent.waitingFor === 'permission prompt') {
    return kind === 1
  }

  return agent.waitingFor !== 'input needed' || kind !== 1
}

export function localPrompts(identify, busy) {
  const notices = new Map()

  // Only a successful, uncached registry read can retire hints seen before it started
  function beginRead() {
    const pending = [...notices]

    return agents => {
      for (const [key, entry] of pending) {
        if (notices.get(key) === entry && !stillWaiting(agents, entry)) {
          notices.delete(key)
        }
      }
    }
  }

  function dropRouted() {
    for (const [key, entry] of notices) {
      if (busy(entry.owner)) {
        notices.delete(key)
      }
    }
  }

  async function receive(request, pid) {
    const kind = kinds.get(request.type)

    if (kind === undefined || !Number.isSafeInteger(pid) || pid <= 1) {
      return 'invalid_notice'
    }

    const source = { agent: 0, id: request.sessionId, cwd: request.cwd, pid }
    const owner = await identify(source)
    dropRouted()
    const previous = notices.get(owner.key)

    if (!kind) {
      const closes = previous?.kind === 3 || (previous?.kind === 2 && request.type === 'elicitation_response')

      if (closes && previous.owner.pid === pid && previous.owner.startedAt === owner.startedAt) {
        notices.delete(owner.key)
      }

      return 'closed'
    }

    if (busy(owner)) {
      return 'already_routed'
    }

    if (!previous && notices.size >= 20) {
      return 'queue_full'
    }

    notices.set(owner.key, { kind, owner })

    return 'recorded'
  }

  // Only decorate the signed device response, never the cached session rows
  function snapshot(rows, listed) {
    dropRouted()

    if (!rows || !notices.size) {
      return rows
    }

    const visible = new Map()

    for (const [key, { owner, kind }] of notices) {
      const row = rows.slice(0, 20).find(item => item.key === key)

      if (row?.pose === 2 && listed(owner)) {
        visible.set(row, kind)
      }
    }

    return rows.map(row => visible.has(row) ? { ...row, macPrompt: visible.get(row) } : row)
  }

  return { receive, beginRead, snapshot }
}

export function promptFlags(row, question, capability) {
  if (question) {
    return 128
  }

  return capability === 'v8:' && row.pose === 2 && [1, 2, 3].includes(row.macPrompt) ? row.macPrompt << 5 : 0
}
