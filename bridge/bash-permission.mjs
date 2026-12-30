import { record } from './approval-diagnostics.mjs'
import { redactCacheText } from './cache-redaction.mjs'
import { matchesCheckoutHead } from './git.mjs'
import { parseBashRevisions, verifyPullRequest } from './bash-pr.mjs'

// Reject the whole prompt when hiding part of the command would change its meaning
const sensitiveWord = /(?:password|passwd|secret|token|authorization|api[-_]?key|private[-_]?key|access[-_]?key|bearer|cookie|credential|\.env\b|\.ssh\/|\.pem\b)/i
const sensitiveOption = /(?:^|\s)(?:-p|--(?:user|auth|data|key|password))(?:\s|=|$)/
const credential = /(?:[a-z]+:\/\/[^\s/]*@|-----BEGIN |\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-|AKIA)[\w-]+)/i
const assignment = /(?:^|[\s;|&()])(?:env\s+)?[A-Za-z_]\w*\+?=[^\s]+/
const longValue = /[A-Za-z0-9_+\/-]{48,}/

// Ignore at most one literal argument for the header check only
const jsonHeader = /(?:^|\s)(?:-H +|--header(?: +|=))(["'])(?:Content-Type|content-type): *application\/json\1(?=\s|$)/
const headerFlag = /(?:^|[\s;|&()])["']?(?:-H|--header(?=[\s"'=]|$))/
const codexHeader = /(?:^|\s)(?:-H|--header)(?:\s|=|$)/

// Only the fixed scratchpad path may exceed the opaque-value limit
function discussionInput(command) {
  const header = jsonHeader.exec(command)

  if (!header) {
    return false
  }

  const endpoint = command.slice(0, header.index)
  const mr = /^glab api -X POST "projects\/:fullpath\/merge_requests\/([1-9]\d{0,9})\/discussions"$/.exec(endpoint)
  const tail = command.slice(header.index + header[0].length)
  const path = /^ --input \/(?:private\/)?tmp\/claude-(\d{1,10})\/s\/\d{1,20}\/scratchpad\/mr(\d{1,10})-(?:comment|discussion)-\d{1,10}\.json$/.exec(tail)

  return Boolean(mr && path && path[1] === String(process.getuid()) && path[2] === mr[1])
}

// Only relax the keyword check inside a single, closed, non-expanding PR body
function literalPrBody(command) {
  const at = command.indexOf('<<')

  if (at < 0 || at !== command.lastIndexOf('<<')) {
    return false
  }

  const marker = /^<< *(['"])([A-Za-z_]\w{0,63})\1 *\n/.exec(command.slice(at))
  const line = command.slice(0, at).replaceAll('\\\n', ' ').split(/\n|&&|;/).at(-1).trim().replace(/ +/g, ' ')

  if (!marker || !/^gh pr create (?:[^&|<>]* )?--body-file -$/.test(line)) {
    return false
  }

  const start = at + marker[0].length
  const end = (command + '\n').indexOf('\n' + marker[2] + '\n', start - 1)

  if (end < start || sensitiveWord.test(command.slice(0, start)) || sensitiveWord.test(command.slice(end))) {
    return false
  }

  const body = command.slice(start, end)

  if (redactCacheText(body) !== body) {
    return false
  }

  // Ignore only the noun in a documentation phrase, never the rest of its line
  const prose = body.replace(/^#{1,6} +(?:Passwords|Tokens) *$/gim, '')
    .replace(/^[-*] +\*\*(?:Passwords|Tokens)\*\*:(?= +the +files? +[a-z])/gim, '')
    .replace(/^[-*] +(?:Tokens|Passwords)(?= +(?:through|via) +(?:\w+|\x60[\w.-]+\x60)(?: +(?:and|or)\b|[.,]| *$))/gim, '')
    .replace(/\b(?:its|their|no new) +(?:password|token)(?= +(?:and|or|from +(?:a|the) +file)\b)/gi, '')
    .replace(/(?<!\S)(?:password|token)(?= +files?(?:[.,;)]| *$))/gim, '')
    .replace(/\x60[A-Z][A-Z0-9_]*_(?:PASSWORD|TOKEN)_FILE\x60(?= +(?:gives|provides|supplies) +)/g, '')
    .replace(/\b[A-Z][A-Z0-9_]*_(?:PASSWORD|TOKEN)_FILE\b(?=\x60?(?:[.,;)]| *$))/gm, '')

  return !sensitiveWord.test(prose)
}

function rejection(input, claude, pins) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !['command', 'description', 'timeout', 'run_in_background'].includes(key))) {
    return 'invalid_input'
  }

  const { command, description, timeout, run_in_background: background } = input

  if (typeof command !== 'string' || !command.trim() ||
      (description !== undefined && (typeof description !== 'string' || description.length > 512)) ||
      (timeout !== undefined && (!Number.isSafeInteger(timeout) || timeout <= 0))) {
    return 'invalid_input'
  }

  if (command.length > (claude ? 12032 : 4000)) {
    return 'command_too_large'
  }

  if (background !== undefined && background !== false) {
    return 'background'
  }

  const text = command + '\n' + (description ?? '')
  // The device codec preserves the original description using JSON escapes
  const label = claude ? description?.replace(/№(?= *\d)/g, '#') : description

  if (/[^\x20-\x7e\nА-Яа-яЁё]/u.test(command + '\n' + (label ?? ''))) {
    return 'unsupported_characters'
  }

  const blockedHeader = claude
    ? headerFlag.test(command.replace(jsonHeader, ' ')) || headerFlag.test(description ?? '')
    : codexHeader.test(text)

  if (blockedHeader) {
    return 'header'
  }

  const checked = pins ? pins.scan + '\n' + (description ?? '') : text

  if (sensitiveOption.test(text) || sensitiveOption.test(checked) || credential.test(text) ||
      sensitiveWord.test(description ?? '')) {
    return 'sensitive'
  }

  if (assignment.test(checked)) {
    return 'sensitive_assignment'
  }

  if (longValue.test(checked) && (!claude || longValue.test(description ?? '') || !discussionInput(command))) {
    return 'sensitive_long_value'
  }

  if (sensitiveWord.test(command) && (!claude || !literalPrBody(command))) {
    return 'sensitive'
  }

  return null
}

export function bashInput(input, { allowJsonHeader = true } = {}) {
  return rejection(input, allowJsonHeader) === null
}

// Check the literal revision locally before sending and again on each Bridge snapshot
export async function inspectBash(input, cwd) {
  const command = typeof input?.command === 'string' && input.command.length <= 12032 ? input.command : ''
  const pins = parseBashRevisions(command)
  const reason = rejection(input, true, pins)

  if (reason) {
    return { reason }
  }

  if (pins && !pins.single) {
    return verifyPullRequest(cwd, pins)
  }

  if (pins && !await matchesCheckoutHead(cwd, pins.head).catch(() => false)) {
    return { reason: 'revision_unverified' }
  }

  return {}
}

export async function bashRejection(input, cwd) {
  return (await inspectBash(input, cwd)).reason ?? null
}

export async function bashPermission(event, call, signal, report) {
  if (event?.hook_event_name !== 'PermissionRequest' || event.tool_name !== 'Bash') {
    return record('bash_hook', 'unexpected_event')
  }

  const { session_id: sessionId, cwd } = event
  const input = structuredClone(event.tool_input)
  const reason = event.agent_id ? 'subagent' : await bashRejection(input, cwd)

  if (reason || signal.aborted) {
    record('bash_hook', reason ?? 'cancelled')

    if (reason && !signal.aborted && report) {
      await report(reason)
    }

    return
  }

  const result = await call({ op: 'bash', sessionId, cwd, input }, signal)

  if (signal.aborted || result?.action !== 'bash' || !['approved', 'declined'].includes(result.status)) {
    return record('bash_hook', signal.aborted ? 'cancelled' : 'bridge_fallback')
  }

  // No command rewriting or persistent permission updates
  const decision = result.status === 'approved'
    ? { behavior: 'allow' }
    : { behavior: 'deny', message: 'User declined this Bash invocation through AgentDeck' }

  return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } }
}
