import { record } from './approval-diagnostics.mjs'
import { matchesCheckoutHead } from './git.mjs'
import { parseBashRevisions, verifyPullRequest } from './bash-pr.mjs'

// Codex confirm_command has a separate, deliberately restricted input contract
const sensitiveWord = /(?:password|passwd|secret|token|authorization|api[-_]?key|private[-_]?key|access[-_]?key|bearer|cookie|credential|\.env\b|\.ssh\/|\.pem\b)/i
const sensitiveOption = /(?:^|\s)(?:-p|--(?:user|auth|data|key|password))(?:\s|=|$)/
const credential = /(?:[a-z]+:\/\/[^\s/]*@|-----BEGIN |\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-|AKIA)[\w-]+)/i
const assignment = /(?:^|[\s;|&()])(?:env\s+)?[A-Za-z_]\w*\+?=[^\s]+/
const longValue = /[A-Za-z0-9_+\/-]{48,}/

const codexHeader = /(?:^|\s)(?:-H|--header)(?:\s|=|$)/

export function codexShellText(command, description = '') {
  const text = command + '\n' + description

  return !/[^\x20-\x7e\nА-Яа-яЁё]/u.test(text) && !codexHeader.test(text) &&
    !sensitiveOption.test(text) && !credential.test(text) && !sensitiveWord.test(text) &&
    !assignment.test(text) && !longValue.test(text)
}

// A PermissionRequest carries data for the human, never a command for Bridge to evaluate
export function bashInput(input) {
  return input !== null && typeof input === 'object' && !Array.isArray(input) &&
    typeof input.command === 'string' && input.command.trim().length > 0 &&
    (input.description === undefined || typeof input.description === 'string') &&
    (input.timeout === undefined || (Number.isSafeInteger(input.timeout) && input.timeout > 0)) &&
    (input.run_in_background === undefined || typeof input.run_in_background === 'boolean')
}

// Git checks constrain the decision, never the delivery of the prompt
export async function inspectBash(input, cwd) {
  const pins = parseBashRevisions(input.command)

  if (pins?.invalid) {
    return { reason: 'revision_unverified' }
  }

  if (pins && !pins.single) {
    return verifyPullRequest(cwd, pins)
  }

  if (pins && !await matchesCheckoutHead(cwd, pins.head).catch(() => false)) {
    return { reason: 'revision_unverified' }
  }

  return {}
}

// Offline diagnostics only. A failed Git check still gets a visible, blocked preview
export async function bashRejection(input, cwd) {
  if (!bashInput(input)) {
    return 'invalid_input'
  }

  return (await inspectBash(input, cwd)).reason ?? null
}

export async function bashPermission(event, call, signal, report) {
  if (event?.hook_event_name !== 'PermissionRequest' || event.tool_name !== 'Bash') {
    return record('bash_hook', 'unexpected_event')
  }

  const { session_id: sessionId, cwd } = event
  const input = structuredClone(event.tool_input)
  const reason = bashInput(input) ? null : 'invalid_input'

  if (reason || signal.aborted) {
    record('bash_hook', reason ?? 'cancelled')

    if (reason && !signal.aborted && report) {
      await report(reason)
    }

    return
  }

  // Older bridges must never mistake a subagent for the parent session
  const op = event.agent_id === undefined ? 'bash' : 'bash_agent'
  const result = await call({ op, sessionId, cwd, input, agentId: event.agent_id, promptId: event.prompt_id }, signal)

  if (signal.aborted || result?.action !== 'bash' || !['approved', 'declined'].includes(result.status)) {
    return record('bash_hook', signal.aborted ? 'cancelled' : 'bridge_fallback')
  }

  // No command rewriting or persistent permission updates
  const decision = result.status === 'approved'
    ? { behavior: 'allow' }
    : { behavior: 'deny', message: 'User declined this Bash invocation through AgentDeck' }

  return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } }
}
