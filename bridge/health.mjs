// Keep counters for the life of this process and a bounded latency window per operation
function measurements(now) {
  const samples = []
  let count = 0
  let failed = 0
  let lastOk
  let lastAt

  function add(ok, ms) {
    count++
    failed += Number(!ok)
    lastOk = ok
    lastAt = now()
    samples.push(Math.max(0, Math.round(ms)))

    if (samples.length > 100) {
      samples.shift()
    }
  }

  function snapshot() {
    const sorted = samples.toSorted((a, b) => a - b)
    const ageMs = count ? Math.max(0, now() - lastAt) : null

    return {
      state: !count || ageMs >= 60000 ? 'idle' : lastOk ? 'ok' : 'unavailable',
      count, failed, ageMs, lastMs: samples.at(-1) ?? null,
      p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1] ?? null
    }
  }

  return { add, snapshot }
}

export function bridgeHealth(now = Date.now) {
  const claude = measurements(now)
  const codex = measurements(now)
  const verifyClient = measurements(now)
  const approvals = {
    queued: 0, approved: 0, declined: 0, expired: 0, cancelled: 0, stale: 0, fallback: 0, 'test-only': 0
  }
  const delivery = {
    preview_sent: 0, preview_failed: 0, form_sent: 0, form_failed: 0, form_disconnected: 0,
    review_disconnected: 0, reply_received: 0, adv_preview: 0, adv_answer: 0, adv_handoff: 0
  }
  const notices = { queued: 0, failed: 0, no_origin: 0, target_unavailable: 0, recheck_failed: 0 }
  const resultWrites = { sent: 0, failed: 0 }
  let droppedConnections = 0
  let queueFull = 0
  let lastDevicePoll

  function observe({ stage, outcome, ms }) {
    if (stage === 'verify_client') {
      verifyClient.add(outcome === 'ok', ms)
    } else if (stage === 'connection' && outcome === 'dropped') {
      droppedConnections++
    } else if (stage === 'delivery_start') {
      approvals.queued++
    } else if (stage === 'delivery_end' && outcome !== 'queued' && Object.hasOwn(approvals, outcome)) {
      approvals[outcome]++
    } else if (stage === 'delivery' && Object.hasOwn(delivery, outcome)) {
      delivery[outcome]++
    } else if (stage === 'notice' && Object.hasOwn(notices, outcome)) {
      notices[outcome]++
    } else if (stage === 'result_write' && Object.hasOwn(resultWrites, outcome)) {
      resultWrites[outcome]++
    } else if (outcome === 'queue_full' &&
        ['request', 'bash_permission', 'tool_permission', 'codex_permission', 'scratch'].includes(stage)) {
      queueFull++
    }
  }

  async function poll(source, read) {
    const start = performance.now()
    let rows

    try {
      rows = await read()

      return rows
    } finally {
      source.add(Array.isArray(rows), performance.now() - start)
    }
  }

  function snapshot(channel, questions, dictating) {
    const ready = channel?.ready() ?? false
    const sessions = { claude: claude.snapshot(), codex: codex.snapshot() }
    const states = Object.values(sessions).map(source => source.state)

    return {
      status: !ready ? 'unavailable' : states.includes('unavailable') ? 'degraded' :
        states.includes('idle') ? 'idle' : 'ok',
      uptimeSeconds: Math.floor(process.uptime()),
      channelReady: ready, droppedConnections, verifyClient: verifyClient.snapshot(), sessions,
      pending: { approvals: channel?.summary().count ?? null, questions: questions.count() },
      dictating, devicePollAgeMs: lastDevicePoll === undefined ? null : Math.max(0, now() - lastDevicePoll),
      approvals: { ...approvals }, queueFull, delivery: { ...delivery }, notices: { ...notices },
      resultWrites: { ...resultWrites }
    }
  }

  return {
    observe, snapshot,
    devicePoll() {
      lastDevicePoll = now()
    },
    claude: read => poll(claude, read),
    codex: read => poll(codex, read)
  }
}
