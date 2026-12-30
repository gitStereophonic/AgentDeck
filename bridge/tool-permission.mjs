import { record } from './approval-diagnostics.mjs'

const requestId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/

export function isClaudePermission(action) {
  return action === 'bash' || action === 'tool'
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// Only these fields from PermissionRequest belong in the private preview
export function toolProposal({ toolName, input, agentId, mcpServer }) {
  if (typeof toolName !== 'string' || !/^[\w.:-]{1,512}$/.test(toolName) ||
      ['Bash', 'AskUserQuestion'].includes(toolName) || !object(input) ||
      (agentId !== undefined && (typeof agentId !== 'string' || !agentId)) ||
      (mcpServer !== undefined && !object(mcpServer))) {
    return null
  }

  // A file path alone does not show the plan the user would accept
  if (toolName === 'ExitPlanMode' && (typeof input.plan !== 'string' || !input.plan.trim())) {
    return null
  }

  const proposal = { action: 'tool', toolName, input }

  if (agentId !== undefined) {
    proposal.agentId = agentId
  }

  if (mcpServer !== undefined) {
    proposal.mcpServer = mcpServer
  }

  return structuredClone(proposal)
}

export async function toolPermission(event, call, signal) {
  if (event?.hook_event_name !== 'PermissionRequest' || event.tool_name === 'AskUserQuestion') {
    return
  }

  const proposal = toolProposal({
    toolName: event.tool_name, input: event.tool_input, agentId: event.agent_id, mcpServer: event.mcp_server
  })

  if (!proposal || signal.aborted) {
    return record('tool_hook', signal.aborted ? 'cancelled' : 'invalid_input')
  }

  const { action, ...fields } = proposal
  const result = await call({
    op: action, sessionId: event.session_id, cwd: event.cwd, promptId: event.prompt_id, ...fields
  }, signal)

  if (signal.aborted || result?.action !== action || typeof result.id !== 'string' ||
      !requestId.test(result.id) || !['approved', 'declined'].includes(result.status)) {
    return record('tool_hook', signal.aborted ? 'cancelled' : 'bridge_fallback')
  }

  const decision = result.status === 'approved'
    ? { behavior: 'allow' }
    : { behavior: 'deny', message: 'User declined this tool invocation through AgentDeck' }

  // Never apply suggested policy changes or take replacement input from a reviewer
  if (decision.behavior === 'allow' && proposal.toolName === 'ExitPlanMode') {
    decision.updatedInput = proposal.input
  }

  return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } }
}
