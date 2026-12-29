import { record } from './approval-diagnostics.mjs'

// Reject the whole prompt when hiding part of the command would change its meaning
const sensitive = [
  /(?:password|passwd|secret|token|authorization|api[-_]?key|private[-_]?key|access[-_]?key|bearer|cookie|credential|\.env\b|\.ssh\/|\.pem\b)/i,
  /(?:^|\s)(?:-p|--(?:user|auth|data|key|password))(?:\s|=|$)/,
  /(?:[a-z]+:\/\/[^\s/]*@|-----BEGIN |\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-|AKIA)[\w-]+)/i,
  /(?:^|[\s;])(?:env\s+)?[A-Za-z_]\w*=[^\s]+/,
  /[A-Za-z0-9_+\/-]{48,}/
]

// Ignore at most one literal argument for the header check only
const jsonHeader = /(?:^|\s)(?:-H +|--header(?: +|=))(["'])(?:Content-Type|content-type): *application\/json\1(?=\s|$)/
const headerFlag = /(?:^|[\s;|&()])["']?(?:-H|--header(?=[\s"'=]|$))/
const codexHeader = /(?:^|\s)(?:-H|--header)(?:\s|=|$)/

function rejection(input, allowJsonHeader) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !['command', 'description', 'timeout', 'run_in_background'].includes(key))) {
    return 'invalid_input'
  }

  const { command, description, timeout, run_in_background: background } = input

  if (typeof command !== 'string' || !command.trim() || command.length > 4000 ||
      (description !== undefined && (typeof description !== 'string' || description.length > 512)) ||
      (timeout !== undefined && (!Number.isSafeInteger(timeout) || timeout <= 0))) {
    return 'invalid_input'
  }

  if (background !== undefined && background !== false) {
    return 'background'
  }

  const text = command + '\n' + (description ?? '')

  if (/[^\x20-\x7e\nА-Яа-яЁё]/u.test(text)) {
    return 'unsupported_characters'
  }

  const blockedHeader = allowJsonHeader
    ? headerFlag.test(command.replace(jsonHeader, ' ')) || headerFlag.test(description ?? '')
    : codexHeader.test(text)

  if (blockedHeader) {
    return 'header'
  }

  return sensitive.some(pattern => pattern.test(text)) ? 'sensitive' : null
}

export function bashInput(input, { allowJsonHeader = true } = {}) {
  return rejection(input, allowJsonHeader) === null
}

export async function bashPermission(event, call, signal) {
  if (event?.hook_event_name !== 'PermissionRequest' || event.tool_name !== 'Bash') {
    return record('bash_hook', 'unexpected_event')
  }

  const reason = event.agent_id ? 'subagent' : rejection(event.tool_input, true)

  if (reason) {
    return record('bash_hook', reason)
  }

  const result = await call({
    op: 'bash', sessionId: event.session_id, cwd: event.cwd, input: event.tool_input
  }, signal)

  if (signal.aborted || result?.action !== 'bash' || !['approved', 'declined'].includes(result.status)) {
    return record('bash_hook', signal.aborted ? 'cancelled' : 'bridge_fallback')
  }

  // No command rewriting or persistent permission updates
  const decision = result.status === 'approved'
    ? { behavior: 'allow' }
    : { behavior: 'deny', message: 'User declined this Bash invocation on ADV' }

  return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } }
}
