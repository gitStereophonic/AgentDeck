import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { claudeFile } from './activity.mjs'
import { record } from './approval-diagnostics.mjs'
import { isClaudePermission } from './tool-permission.mjs'

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

// Created only for a PermissionRequest from the authenticated hook socket
// Keep the original invocation and its lifetime out of previews and diagnostics
export function permissionSource(pid, request, signal) {
  const { sessionId, cwd, promptId } = request
  const source = { sessionId, cwd, pid }

  if (promptId === undefined || !['tool', 'bash'].includes(request.op)) {
    return source
  }

  const { op, input, toolName, mcpServer, agentId } = structuredClone(request)
  const expected = op === 'tool' ? { action: 'tool', toolName, input } : { action: 'bash', input }

  if (op === 'tool' && mcpServer !== undefined) {
    expected.mcpServer = mcpServer
  }

  let pinned
  source.hook = (owner, proposal, peer, prompt, last, recorded) => {
    if (signal.aborted || agentId !== undefined || owner.pid !== pid || owner.sessionId !== sessionId ||
        owner.cwd !== cwd || !isDeepStrictEqual(proposal, expected)) {
      return false
    }

    if (typeof promptId !== 'string' || !uuid.test(promptId) || prompt.promptId !== promptId ||
        (prompt.turnPromptId !== undefined && prompt.turnPromptId !== promptId)) {
      record('permission_origin', 'prompt_mismatch')

      return false
    }

    // The journal may catch up, but a recorded call must never disappear or change
    if (pinned && (peer.uuid !== pinned.peer || prompt.uuid !== pinned.prompt || (pinned.recorded && !recorded) ||
        (pinned.recorded === recorded && last.uuid !== pinned.last))) {
      return false
    }

    if (!pinned || pinned.recorded !== recorded) {
      record('permission_origin', recorded ? 'transcript' : 'live_hook')
      pinned = { peer: peer.uuid, prompt: prompt.uuid, last: last.uuid, recorded }
    }

    return true
  }

  return source
}

function results(row) {
  const blocks = row.message?.content

  return row.type === 'user' && !row.origin && Array.isArray(blocks) && blocks.length &&
    blocks.every(block => block?.type === 'tool_result')
}

function unmatched(reason) {
  record('origin_detail', reason)

  return false
}

// A task completion can establish the destination, never the decision
const identifier = /^[\w-]{1,128}$/
const approvals = 'mcp__agentdeck_approvals__request'

function notification(row) {
  const { origin, message } = row

  if (origin.producer !== 'session-task' || row.rowSource !== 'recorded' ||
      row.turnOrigin !== 'task_notification' || typeof message?.content !== 'string') {
    return null
  }

  const match = /^<task-notification>\s*<task-id>([\w-]{1,128})<\/task-id>\s*/.exec(message.content)

  if (!match || !message.content.trimEnd().endsWith('</task-notification>')) {
    return null
  }

  const task = match[1]
  const header = message.content.slice(match[0].length)
  const shell = /^<tool-use-id>([\w-]{1,128})<\/tool-use-id>\s*<output-file>[^<>]+<\/output-file>\s*<status>completed<\/status>/.exec(header)

  if (shell && !origin.mcpTask) {
    return { type: 'local', task, tool: shell[1] }
  }

  if (header.startsWith('<status>completed</status>') && origin.mcpTask?.description === 'agentdeck_approvals/request') {
    return { type: 'mcp', task }
  }

  return null
}

function handback(row) {
  const { origin } = row

  if (row.isMeta !== true || row.turnOrigin !== 'peer' || origin.handback !== true ||
      typeof origin.senderTaskId !== 'string' || !identifier.test(origin.senderTaskId) ||
      origin.from !== origin.senderTaskId || typeof origin.handbackToolUseId !== 'string' ||
      !/^toolu_[\w-]{1,128}$/.test(origin.handbackToolUseId) ||
      origin.verifiedPeerPid !== undefined) {
    return null
  }

  return { type: 'agent', task: origin.senderTaskId, handback: origin.handbackToolUseId }
}

function launch(call, block, result) {
  if (call.name === 'Agent' && result?.isAsync === true && result.status === 'async_launched') {
    return { type: 'agent', task: result.agentId }
  }

  if (call.name === 'SendMessage' && call.input?.type === 'message' && result?.success === true &&
      call.input.to === call.input.recipient && call.input.to === result.resumedAgentId &&
      call.input.to === result.revivedAgentId) {
    return { type: 'agent', task: call.input.to }
  }

  if (call.name === 'Bash' && call.input?.run_in_background === true && result?.interrupted === false) {
    return { type: 'local', task: result.backgroundTaskId, tool: call.id }
  }

  if (call.name === 'Workflow' && result?.taskType === 'local_workflow' && result.status === 'async_launched') {
    return { type: 'local', task: result.taskId, tool: call.id }
  }

  // The MCP runner puts its task ID in two places in the tool result
  const content = block.content

  if (call.name !== approvals || !Array.isArray(content) || content.length !== 1 ||
      content[0]?.type !== 'text' || typeof content[0].text !== 'string' ||
      !isDeepStrictEqual(result, content)) {
    return null
  }

  const text = content[0].text
  const match = /^MCP tool "agentdeck_approvals\/request" is still running after 120s\. It was moved to the background as task ([\w-]{1,128}) and keeps running/.exec(text)

  return match && text.includes('TaskStop with task_id "' + match[1] + '"') ? { type: 'mcp', task: match[1] } : null
}

// Background tasks can complete out of order. Track only launches confirmed
// by Claude's result metadata and an originating call on the active branch
function tracker(chain) {
  const calls = new Map()
  const pending = new Map()
  const used = new Set()

  function collect(row, promptId) {
    if (row.type === 'assistant' && chain.has(row.uuid) && Array.isArray(row.message?.content)) {
      for (const block of row.message.content) {
        if (block.type === 'tool_use' && typeof block.id === 'string' && block.id) {
          if (calls.has(block.id)) {
            return false
          }

          calls.set(block.id, { block, id: row.uuid, promptId })
        }
      }
    }

    if (results(row) && row.promptId === promptId && row.sourceToolAssistantUUID === row.parentUuid) {
      for (const block of row.message.content) {
        const call = calls.get(block.tool_use_id)

        if (!call || call.id !== row.parentUuid || call.promptId !== promptId || block.is_error) {
          continue
        }

        const start = launch(call.block, block, row.toolUseResult)

        if (start && typeof start.task === 'string' && identifier.test(start.task)) {
          // Several messages to the same agent still permit only one return
          const previous = pending.get(start.task)
          const resumed = previous?.type === 'agent' && call.block.name === 'SendMessage'

          if ((previous && !resumed) || used.has(call.block.id)) {
            return false
          }

          used.add(call.block.id)
          pending.set(start.task, start)
        }
      }
    }

    return true
  }

  function consume(expected) {
    const entry = pending.get(expected.task)
    const key = expected.handback ?? expected.task

    if (used.has(key) || entry?.type !== expected.type || entry.tool !== expected.tool) {
      return false
    }

    used.add(key)
    pending.delete(expected.task)

    return true
  }

  return { collect, consume }
}

function continuation(rows, peer, last, requireMcpTask) {
  if (peer.isMeta !== true || peer.promptSource !== 'system' || peer.turnOrigin !== 'peer' ||
      !Number.isSafeInteger(peer.origin.verifiedPeerPid) || peer.origin.verifiedPeerPid <= 1 ||
      !uuid.test(peer.promptId) || peer.turnPromptId !== peer.promptId) {
    return 'unverified_peer'
  }

  const chain = new Set()
  let cursor = last

  while (cursor && cursor !== peer && !chain.has(cursor.uuid)) {
    chain.add(cursor.uuid)
    cursor = rows.get(cursor.subtype === 'compact_boundary' ? cursor.logicalParentUuid : cursor.parentUuid)
  }

  if (cursor !== peer) {
    return 'broken_chain'
  }

  const prompts = new Set([peer.promptId])
  const tasks = tracker(chain)
  let parent = peer.uuid
  let prompt
  let boundary
  let reason

  for (const row of rows.values()) {
    if (row === peer) {
      prompt = peer
      continue
    }

    if (!prompt) {
      continue
    }

    if (chain.has(row.uuid)) {
      const previous = row.subtype === 'compact_boundary' ? row.logicalParentUuid : row.parentUuid

      if (previous !== parent) {
        return 'broken_chain'
      }

      parent = row.uuid
    }

    if (row.subtype === 'compact_boundary') {
      if (requireMcpTask) {
        return 'permission_turn_changed'
      }

      if (boundary || !chain.has(row.uuid) || row.type !== 'system' || row.parentUuid !== null ||
          row.compactMetadata?.trigger !== 'auto' ||
          row.compactMetadata.preservedSegment?.tailUuid !== row.logicalParentUuid) {
        return 'compaction_unverified'
      }

      boundary = row
      continue
    }

    if (boundary) {
      if (row.type === 'attachment') {
        continue
      }

      if (row.type !== 'user' || row.isCompactSummary !== true || row.isVisibleInTranscriptOnly !== true ||
          !chain.has(row.uuid) || boundary.compactMetadata.preservedSegment?.anchorUuid !== row.uuid ||
          row.promptId !== prompt.promptId || row.turnPromptId !== prompt.promptId ||
          row.turnOrigin !== prompt.turnOrigin || row.origin) {
        return 'compaction_unverified'
      }

      boundary = null
      reason = 'auto_compaction'
      continue
    }

    if (row.isCompactSummary) {
      return 'compaction_unverified'
    }

    if (row.type !== 'user' || results(row)) {
      if (!tasks.collect(row, prompt.promptId)) {
        return 'ambiguous_launch'
      }

      continue
    }

    if (!chain.has(row.uuid) || row.promptSource !== 'system' || !uuid.test(row.promptId) ||
        row.turnPromptId !== row.promptId || prompts.has(row.promptId)) {
      return 'new_input'
    }

    const task = row.origin?.kind === 'task-notification'
    const expected = task ? notification(row) : row.origin?.kind === 'peer' && handback(row)

    if (requireMcpTask && expected?.type !== 'mcp') {
      return 'permission_turn_changed'
    }

    if (!expected || !tasks.consume(expected)) {
      return task ? 'task_unverified' : row.origin?.handback ? 'handback_unverified' : 'new_input'
    }

    prompts.add(row.promptId)
    prompt = row
    reason = task ? 'linked_task' : 'linked_handback'
  }

  return boundary || !reason ? 'broken_chain' : { reason }
}

// Follow only the active tool call's parents. A later user turn, even in the
// same Claude process, must never inherit the preceding chat's destination
export function matchesTurn(data, messageId, { source, proposal, created }) {
  const rows = new Map()
  let last
  let prompt

  for (const line of data.split('\n')) {
    if (!line) {
      continue
    }

    const row = JSON.parse(line)

    if (row.isSidechain || row.sessionId !== source.sessionId || !row.uuid) {
      continue
    }

    if (rows.has(row.uuid)) {
      return unmatched('duplicate_row')
    }

    rows.set(row.uuid, row)

    if (row.isCompactSummary || row.subtype === 'compact_boundary' || (row.type === 'user' && !results(row))) {
      prompt = row
    }

    if (row.type === 'assistant' || row.type === 'user') {
      last = row
    }
  }

  const permission = isClaudePermission(proposal.action)
  const hook = permission && source.hook
  const peer = rows.get(messageId)

  if (peer?.type !== 'user' || peer.origin?.kind !== 'peer') {
    return unmatched('receipt_mismatch')
  }

  const liveBash = proposal.action === 'bash' && Boolean(hook)

  if (permission && (proposal.agentId !== undefined || (prompt !== peer && !liveBash))) {
    return unmatched('permission_turn_changed')
  }

  const calls = last.type === 'assistant' && last.message?.content
  const recorded = Array.isArray(calls) && calls.some(block => block.type === 'tool_use')

  if (recorded) {
    const tool = permission ? (proposal.action === 'bash' ? 'Bash' : proposal.toolName) : approvals
    const input = permission ? proposal.input : proposal

    if (!(Math.abs(Date.parse(last.timestamp) - created) <= 30_000) ||
        !calls.some(block => block.type === 'tool_use' && block.name === tool && isDeepStrictEqual(block.input, input))) {
      return unmatched('call_mismatch')
    }
  } else if (!hook) {
    return unmatched('call_missing')
  }

  if (prompt !== peer) {
    const result = continuation(rows, peer, last, liveBash)

    if (typeof result === 'string') {
      return unmatched(result)
    }

    record('origin_detail', result.reason)

    if (!permission) {
      return true
    }
  }

  const completed = new Set()

  for (let row = last; row; row = rows.get(row.parentUuid)) {
    rows.delete(row.uuid)

    if (row.isCompactSummary || row.subtype === 'compact_boundary') {
      return false
    }

    if (row === prompt) {
      // The relay identifies the chat, the live hook identifies the active prompt
      return !hook || hook(source, proposal, peer, prompt, last, recorded)
    }

    if (!recorded && results(row)) {
      for (const block of row.message.content) {
        completed.add(block.tool_use_id)
      }
    }

    // A completed MCP approval may precede the next permission in the same turn
    if (!recorded && row.type === 'assistant') {
      const blocks = row.message?.content

      if (!Array.isArray(blocks) || blocks.some(b => b.type === 'tool_use' && (!b.id || !completed.has(b.id)))) {
        return unmatched('unresolved_call')
      }
    }
  }

  return unmatched('broken_chain')
}

export async function approvalOrigin(folder, request) {
  const { sessionId, cwd } = request.source

  if (!uuid.test(sessionId)) {
    return null
  }

  const file = await open(join(folder, 'origin-' + sessionId + '.json'), flags)
  let receipt

  try {
    const info = await file.stat()

    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) || info.size > 1024) {
      record('origin_detail', 'invalid_receipt')

      return null
    }

    receipt = JSON.parse(await file.readFile('utf8'))
  } finally {
    await file.close()
  }

  const { threadId, messageId, offset } = receipt

  if (typeof threadId !== 'string' || !uuid.test(threadId) ||
      typeof messageId !== 'string' || !uuid.test(messageId) ||
      !Number.isSafeInteger(offset) || offset < 0) {
    record('origin_detail', 'invalid_receipt')

    return null
  }

  const root = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
  const path = await claudeFile(root, sessionId, cwd)
  const log = await open(path, flags)

  try {
    const info = await log.stat()
    const length = info.size - offset
    const limit = (isClaudePermission(request.proposal.action) ? 8 : 16) * 1024 * 1024

    if (!info.isFile() || info.uid !== process.getuid() || length <= 0 || length > limit) {
      record('origin_detail', length > limit ? 'transcript_limit' : 'invalid_transcript')

      return null
    }

    const data = Buffer.alloc(length)
    const { bytesRead } = await log.read(data, 0, length, offset)
    const after = await log.stat()

    if (bytesRead !== length || data[length - 1] !== 10 || after.size !== info.size ||
        after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) {
      record('origin_detail', 'transcript_changing')

      return null
    }

    return matchesTurn(data.toString('utf8'), messageId, request) ? threadId : null
  } finally {
    await log.close()
  }
}
