import { recheckUnavailable } from './approvals.mjs'
import { isClaudePermission } from './tool-permission.mjs'

// This codec is used only by the verified Cardputer peer on the private socket
const actions = ['', 'commit', 'push', 'merge', 'post', 'test', 'delete', 'approve full', 'bash', 'codex',
  'approve focused', 'scratch', 'tool']
const outcomes = ['unknown', 'approved', 'declined', 'test-only', 'expired', 'stale', 'cancelled', 'waiting', 'checking']
const reportStates = [...outcomes, 'handoff', 'fallback']
const reportReasons = [
  undefined, 'adv_lost', 'adv_preview_too_large', 'sessions_unavailable', 'git_unavailable',
  'session_changed', 'session_missing', 'scope_changed', 'device_unavailable', 'untrusted_project',
  'invalid_workdir', 'preview_replaced', 'checkout_missing', 'invalid_worktree', 'git_busy',
  'dirty_worktree', 'empty_index', 'diff_changed', 'invalid_preview', 'preview_too_large',
  'detached_head', 'invalid_remote', 'already_merged', 'empty_diff', 'unreadable_diff',
  'invalid_deletion', 'branch_in_use', 'invalid_review', 'invalid_branch', 'merge_mismatch', 'unresolved_merge',
  'scratch_busy', 'scratch_changed', 'scratch_incomplete', 'scratch_timeout', 'scratch_activity_unknown',
  'scratch_repository', 'scratch_mount', 'scratch_unsafe_object', 'scratch_shared_store', 'scratch_limit',
  'scratch_preview_too_large', 'scratch_source_unavailable'
]
const uuid = bytes => bytes.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')
const bytes = id => Buffer.from(id.replaceAll('-', ''), 'hex')

function frame(op, status, payload = Buffer.alloc(0)) {
  const header = Buffer.from([op, 0, 0, status])
  header.writeUInt16LE(4 + payload.length, 1)

  return Buffer.concat([header, payload])
}

export function fitsDevice(view) {
  return render(view) !== null
}

// V1 reports carry a display reference only, never a request ID or preview ticket
function encodeReport(row) {
  const item = Buffer.alloc(54)
  item[0] = actions.indexOf(row.action)
  item[1] = Math.max(0, reportStates.indexOf(row.status))
  item[2] = reportReasons.indexOf(row.reason)
  item[3] = Number(row.alerted) | (Number(row.previewed) << 1) | (Number(row.receivedAt !== undefined) << 2)
  item.write(row.ref, 4, 4, 'hex')
  item.writeUInt32LE(Math.floor(row.created / 1000), 8)
  item.writeUInt32LE(Math.floor((row.receivedAt ?? 0) / 1000), 12)
  item.writeUInt32LE(Math.floor(row.at / 1000), 16)
  item.writeInt16LE(-new Date(row.at).getTimezoneOffset(), 20)
  const name = row.session.replace(/[^ -~А-Яа-яЁё]/gu, '?').replace(/[А-Яа-яЁё]/g, c =>
    String.fromCharCode(c === 'Ё' ? 192 : c === 'ё' ? 193 : c.charCodeAt(0) - 1040 + 128))
  item.write(name, 22, 32, 'latin1')

  return item
}

// Quote every value separately so a proposed message cannot add a field
function render(view, paged = false) {
  const { session, sessionId, cwd, action, target, text, checkout } = view
  let fields

  if (action === 'bash') {
    // Keep new or unusual option names inside JSON so they cannot forge preview fields
    const { command, description, timeout, run_in_background, ...extra } = view.input
    const options = Object.keys(extra).length ? extra : undefined
    fields = Object.entries({ action, session, sessionId, cwd, blocked: view.blocked,
      command, agentId: view.agentId, description, timeout, run_in_background, options })
  } else if (action === 'tool') {
    fields = Object.entries({ action, tool: view.toolName, session, sessionId, cwd,
      agentId: view.agentId, mcpServer: view.mcpServer, input: view.input })
  } else if (action === 'scratch') {
    const { agent, path, files, directories, links, bytes, dependencies, artifacts, changes, ...identity } = view.input
    fields = Object.entries({ action: 'delete', target, agent, session, path, cwd, changesCount: changes.length })

    for (const { kind, path: name } of changes) {
      if (!['modified', 'untracked', 'ignored', 'unverified'].includes(kind) || typeof name !== 'string') {
        return null
      }

      fields.push([kind, name])
    }

    fields.push(...Object.entries({ files, directories, links, bytes, dependencies, artifacts, sessionId, ...identity }))
  } else {
    fields = Object.entries({ action, session, sessionId, cwd, target, paths: view.paths, ...checkout, text, ...view.input })
  }

  const lines = fields.filter(([, value]) => value !== undefined)
    .map(([name, value]) => name + ' ' + JSON.stringify(value))
  const escaped = lines.join('\n').replace(/[^\x20-\x7e\nА-Яа-яЁё]/g, c =>
    '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
  const body = Buffer.from(escaped.replace(/[А-Яа-яЁё]/g, c => String.fromCharCode(
    c === 'Ё' ? 192 : c === 'ё' ? 193 : c.charCodeAt(0) - 1040 + 128
  )), 'latin1')

  return body.length <= 12032 || (paged && isClaudePermission(action)) ? body : null
}

// Each part fits the existing ADV receive buffer. Offsets describe the intersection
// of the highlighted command or tool with this part, including chunks starting mid-line
const partSize = 9120

function previewFrame(op, preview, index = 0) {
  const ttl = preview && Math.floor((preview.expires - Date.now()) / 1000)

  if (!preview || ttl <= 0) {
    return frame(op, 0)
  }

  const { body, ticket } = preview
  const header = [bytes(ticket), Buffer.from([Math.min(ttl, 255)])]

  if (!preview.paged) {
    return frame(op, actions.indexOf(preview.action), Buffer.concat([...header, body]))
  }

  const count = Math.ceil(body.length / partSize)
  const start = index * partSize
  const chunk = body.subarray(start, start + partSize)
  const highlight = body.indexOf(preview.action === 'tool' ? '\ntool "' : '\ncommand "') + 1
  const newline = body.indexOf(10, highlight)

  if (!highlight || count < 2 || count > 65535 || !chunk.length) {
    return frame(op, 0)
  }

  const relative = pos => Math.max(0, Math.min(chunk.length, pos - start))
  const meta = Buffer.alloc(8)
  meta.writeUInt16LE(index)
  meta.writeUInt16LE(count, 2)
  meta.writeUInt16LE(relative(highlight), 4)
  meta.writeUInt16LE(relative(newline < 0 ? body.length : newline), 6)

  return frame(op, 0x80 | actions.indexOf(preview.action), Buffer.concat([...header, meta, chunk]))
}

export async function deviceApproval(queue, data) {
  const op = data[0]

  // A legacy ADV rejects the entire list if it sees an unfamiliar action
  const version = data.length === 1 ? 1 : data.length === 2 && [2, 3, 4, 5, 6, 7, 8].includes(data[1]) ? data[1] : 0

  if (op === 20 && version) {
    const visible = queue.list(true).filter(item => {
      const code = actions.indexOf(item.action)

      return code > 0 && code <= [0, 5, 7, 8, 9, 10, 11, 11, 12][version]
    })
    const items = visible.map(({ id, session, action }) => {
      const item = Buffer.alloc(49)
      bytes(id).copy(item)
      item[16] = actions.indexOf(action)
      item.write(session.replace(/[^ -~]/gu, '?'), 17, 32, 'ascii')

      return item
    })

    return frame(op, items.length, Buffer.concat(items))
  }

  if (op === 21 && data.length === 17) {
    return previewFrame(op, await queue.preview(uuid(data.subarray(1)), render))
  }

  if (op === 35 && data.length === 19) {
    return previewFrame(op, queue.previewPage(uuid(data.subarray(1, 17))), data.readUInt16LE(17))
  }

  if (op === 22 && data.length === 24) {
    const word = data.toString('latin1', 17).replace(/\0+$/, '').toLowerCase()

    // The fixed seven-byte answer slot carries the short wire name only
    const decision = word === 'full' || word === 'focused' ? 'approve ' + word : word

    if (decision && (actions.includes(decision) || decision === 'decline')) {
      const status = await queue.answer(uuid(data.subarray(1, 17)), decision, true)

      return frame(op, Math.max(0, outcomes.indexOf(recheckUnavailable(status) ? 'waiting' : status)))
    }
  }

  if (op === 27 && data.length === 17) {
    const status = queue.outcome(uuid(data.subarray(1)))

    return frame(op, Math.max(0, outcomes.indexOf(status)))
  }

  if (op === 31 && ((data.length === 2 && [1, 2, 3].includes(data[1])) || data.length === 17)) {
    const rows = queue.reports(data.length === 17 ? uuid(data.subarray(1)) : undefined)
      .filter(row => data.length === 17 || (data[1] >= 3 || row.action !== 'tool') &&
        (data[1] >= 2 || row.action !== 'scratch'))

    return frame(op, rows.length, Buffer.concat(rows.map(encodeReport)))
  }

  throw new Error('Invalid device review')
}
