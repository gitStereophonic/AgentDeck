// Reject the whole prompt when hiding part of the command would change its meaning
const sensitive = [
  /(?:password|passwd|secret|token|authorization|api[-_]?key|private[-_]?key|access[-_]?key|bearer|cookie|credential|\.env\b|\.ssh\/|\.pem\b)/i,
  /(?:^|\s)(?:-[pH]|--(?:user|header|auth|data|key|password))(?:\s|=|$)/,
  /(?:[a-z]+:\/\/[^\s/]*@|-----BEGIN |\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-|AKIA)[\w-]+)/i,
  /(?:^|[\s;])(?:env\s+)?[A-Za-z_]\w*=[^\s]+/,
  /[A-Za-z0-9_+\/-]{48,}/
]

export function bashInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !['command', 'description', 'timeout', 'run_in_background'].includes(key))) {
    return false
  }

  const { command, description, timeout, run_in_background: background } = input

  if (typeof command !== 'string' || !command.trim() || command.length > 4000 ||
      (description !== undefined && (typeof description !== 'string' || description.length > 512)) ||
      (timeout !== undefined && (!Number.isSafeInteger(timeout) || timeout <= 0)) ||
      (background !== undefined && background !== false)) {
    return false
  }

  const text = command + '\n' + (description ?? '')

  return !/[^\x20-\x7e\nА-Яа-яЁё]/u.test(text) && !sensitive.some(pattern => pattern.test(text))
}

export async function bashPermission(event, call, signal) {
  if (event?.hook_event_name !== 'PermissionRequest' || event.tool_name !== 'Bash' ||
      event.agent_id || !bashInput(event.tool_input)) {
    return
  }

  const result = await call({
    op: 'bash', sessionId: event.session_id, cwd: event.cwd, input: event.tool_input
  }, signal)

  if (signal.aborted || result?.action !== 'bash' || !['approved', 'declined'].includes(result.status)) {
    return
  }

  // No command rewriting or persistent permission updates
  const decision = result.status === 'approved'
    ? { behavior: 'allow' }
    : { behavior: 'deny', message: 'User declined this Bash invocation on ADV' }

  return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } }
}
