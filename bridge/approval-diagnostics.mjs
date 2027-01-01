import { AsyncLocalStorage } from 'node:async_hooks'
import { channel } from 'node:diagnostics_channel'

export const approvalEvents = channel('agentdeck.approvals')

// Correlate concurrent calls within one process without logging request or session IDs
const context = new AsyncLocalStorage()
const failures = new WeakMap()
let serial = 0

// Rejections may cross the local socket only as fixed codes, never as hook input
const bashReasons = new Set([
  'invalid_input', 'input_too_large', 'command_too_large', 'background', 'unsupported_characters',
  'subagent', 'header', 'sensitive', 'sensitive_assignment', 'sensitive_long_value',
  'worktree_unverified', 'remote_unverified', 'revision_unverified', 'body_unverified'
])

export function bashNotice(reason) {
  return bashReasons.has(reason) ? { op: 'bash_rejected', reason } : null
}

export function traceApproval(side, run) {
  return context.run(side + '-' + ++serial, run)
}

// Preview, review and device callbacks can all arrive on different connections
export function deliveryTrace(action) {
  const write = AsyncLocalStorage.bind(record)
  const start = performance.now()
  const kind = ['bash', 'tool', 'codex', 'scratch'].includes(action) ? action : 'mcp'
  let last = 'queued'
  let closed = false
  write('delivery_start', kind, start)

  return (stage, outcome) => {
    if (closed && stage !== 'notice') {
      return
    }

    if (stage === 'delivery') {
      last = outcome
    } else if (stage === 'delivery_end') {
      closed = true

      if (outcome === 'expired') {
        write('expired_at', last, start)
      }
    }

    write(stage, outcome, start)
  }
}

export function diagnosticError(reason) {
  const error = new Error('Approval operation failed')
  failures.set(error, { reason })

  return error
}

function cause(error) {
  if (error?.name === 'TimeoutError' || error?.code === 'ETIMEDOUT' || error?.killed) {
    return 'timeout'
  }

  if (error?.name === 'AbortError') {
    return 'cancelled'
  }

  if (error instanceof SyntaxError) {
    return 'invalid_json'
  }

  switch (error?.code) {
    case 'ENOENT': return 'missing'
    case 'EACCES':
    case 'EPERM': return 'denied'
    case 'ECONNREFUSED': return 'refused'
    case 'EPIPE':
    case 'ECONNRESET': return 'disconnected'
    case 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER': return 'output_limit'
    default: return Number.isInteger(error?.code) ? 'process_exit' : 'failed'
  }
}

export function diagnostic(error) {
  return failures.get(error) ?? { reason: cause(error) }
}

// Stage and outcome are internal constants only. Never print an error, payload or command line
export function record(stage, outcome, start = performance.now()) {
  const ms = Math.max(0, Math.round(performance.now() - start))
  console.error(new Date().toISOString(), 'AgentDeck MCP', context.getStore() ?? 'local', stage, outcome, ms, 'ms')

  if (approvalEvents.hasSubscribers) {
    approvalEvents.publish({ stage, outcome, ms })
  }
}

export async function step(stage, run, outcome = () => 'ok') {
  const start = performance.now()

  try {
    const value = await run()
    record(stage, outcome(value), start)

    return value
  } catch (error) {
    const details = diagnostic(error)

    if (!details.stage && error instanceof Error) {
      failures.set(error, { ...details, stage })
    }

    record(stage, details.reason, start)
    throw error
  }
}
