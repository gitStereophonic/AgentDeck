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

export function localPrompts(identify, busy, now = Date.now) {
  const notices = new Map()

  function prune() {
    for (const [key, entry] of notices) {
      if (now() >= entry.expires || busy(entry.owner)) {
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
    prune()
    const previous = notices.get(owner.key)

    if (!kind) {
      if (previous?.kind > 1 && previous.owner.pid === pid && previous.owner.startedAt === owner.startedAt) {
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

    notices.set(owner.key, { kind, owner, expires: now() + 30_000 })

    return 'recorded'
  }

  // Only decorate the signed device response, never the cached session rows
  function snapshot(rows, listed) {
    prune()

    if (!rows || !notices.size) {
      return rows
    }

    const visible = new Map()

    for (const [key, { owner, kind }] of notices) {
      const row = rows.slice(0, 20).find(item => item.key === key)

      if (row?.pose !== 2 || !listed(owner)) {
        notices.delete(key)
        continue
      }

      visible.set(row, kind)
    }

    return rows.map(row => visible.has(row) ? { ...row, macPrompt: visible.get(row) } : row)
  }

  return { receive, snapshot }
}

export function promptFlags(row, question, capability) {
  if (question) {
    return 128
  }

  return capability === 'v8:' && row.pose === 2 && [1, 2, 3].includes(row.macPrompt) ? row.macPrompt << 5 : 0
}
