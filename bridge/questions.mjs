import { randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { diagnostic, step } from './approval-diagnostics.mjs'

const lifetime = 180_000
const connectWait = 20_000
const silence = 10_000
const maxBody = 12032

function printable(text, limit) {
  return typeof text === 'string' && text.length <= limit && text.trim() !== '' &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(text.replaceAll('\n', ''))
}

function validAgentId(id) {
  return typeof id === 'string' && /^[\w.-]{1,128}$/.test(id)
}

// Reject incomplete prompts instead of silently dropping options or previews
export function validQuestions(items, claude = false) {
  if (!Array.isArray(items) || !items.length || items.length > 4 ||
      new Set(items.map(q => q?.question)).size !== items.length) {
    return false
  }

  const optionKeys = claude ? ['label', 'description', 'preview'] : ['label', 'description']
  // The Claude hook quotes unsupported glyphs and checks the entire encoded form before delivery
  const text = claude ? value => typeof value === 'string' && value.length <= maxBody && value.trim() !== '' : printable

  return items.every(q => {
    if (!text(q?.question, 1024) || (q.header !== undefined && !text(q.header, 80)) ||
        (q.multiSelect !== undefined && typeof q.multiSelect !== 'boolean') ||
        Object.keys(q).some(k => !['header', 'question', 'options', 'multiSelect'].includes(k)) ||
        !Array.isArray(q.options) || q.options.length < 2 || q.options.length > 8 ||
        new Set(q.options.map(o => typeof o?.label === 'string' && o.label.trim())).size !== q.options.length) {
      return false
    }

    return q.options.every(o => text(o?.label, 256) && (claude || !o.label.includes('\n')) &&
      (o.description === undefined || o.description === '' || text(o.description, 768)) &&
      (o.preview == null || (claude && typeof o.preview === 'string' && o.preview.length <= maxBody)) &&
      Object.keys(o).every(k => optionKeys.includes(k)))
  })
}

// Claude joins selected labels with commas. Check all nonempty subsets in display order
// before showing a choice that might be indistinguishable from another selection
function ambiguous(q) {
  if (!q.multiSelect || !q.options.some(o => o.label.includes(','))) {
    return false
  }

  const keys = new Set()

  for (let mask = 1; mask < 1 << q.options.length; mask++) {
    const key = q.options.filter((_, index) => mask & (1 << index)).map(o => o.label)
      .join(', ').split(',').map(part => part.trim()).join(',')

    if (keys.has(key)) {
      return true
    }

    keys.add(key)
  }

  return false
}

export async function claudeQuestion(event, call, signal, skip) {
  if (event?.hook_event_name !== 'PreToolUse' || event.tool_name !== 'AskUserQuestion') {
    return skip('unexpected_event')
  }

  const form = structuredClone(event.tool_input)
  const agentId = event.agent_id

  if (form && (Object.hasOwn(form, 'answers') || Object.hasOwn(form, 'annotations'))) {
    return skip('existing_answers')
  }

  if (!validQuestions(form?.questions, true) || (agentId !== undefined && !validAgentId(agentId))) {
    return skip('invalid_form')
  }

  if (form.questions.some(ambiguous)) {
    return skip('ambiguous_options')
  }

  if (signal.aborted) {
    return skip('cancelled')
  }

  const result = await call({
    op: agentId ? 'ask_agent' : 'ask', sessionId: event.session_id, cwd: event.cwd, agentId,
    questions: form.questions
  }, signal)

  if (signal.aborted || result?.status !== 'answered') {
    return skip('bridge_fallback')
  }

  if (!Array.isArray(result.answers) || result.answers.length !== form.questions.length) {
    return skip('invalid_reply')
  }

  const answers = []
  const annotations = []

  for (const [index, q] of form.questions.entries()) {
    const reply = result.answers[index]
    const selected = reply?.selected

    if (reply?.question !== q.question || !Array.isArray(selected) || !selected.length ||
        selected.length > (q.multiSelect ? q.options.length : 1)) {
      return skip('invalid_reply')
    }

    const options = q.options.filter(o => selected.includes(o.label))

    if (!isDeepStrictEqual(options.map(o => o.label), selected)) {
      return skip('invalid_reply')
    }

    answers.push([q.question, selected.join(', ')])

    if (options.length === 1 && options[0].preview) {
      annotations.push([q.question, { preview: options[0].preview }])
    }
  }

  const updatedInput = { ...form, answers: Object.fromEntries(answers) }

  if (annotations.length) {
    updatedInput.annotations = Object.fromEntries(annotations)
  }

  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput } }
}

// Each field is NUL terminated. Escape unavailable glyphs without making a
// literal backslash sequence indistinguishable from a substituted character
function encode(value) {
  const text = value.replaceAll('\\', '\\\\').replace(/[^\x20-\x7e\nА-Яа-яЁё]/g,
    c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))

  return Buffer.from(text.replace(/[А-Яа-яЁё]/g, c => String.fromCharCode(
    c === 'Ё' ? 192 : c === 'ё' ? 193 : c.charCodeAt(0) - 1040 + 128
  )) + '\0', 'latin1')
}

function render({ session, cwd, id }, questions, agentId) {
  const fields = [encode(agentId ? '[sub] ' + session : session), encode(cwd),
    encode(agentId ? id + '\nSubagent ' + agentId : id)]

  for (const q of questions) {
    const header = (agentId ? 'Subagent ' + agentId + '\n' : '') + (q.header || '')
    fields.push(Buffer.from([q.options.length, Number(Boolean(q.multiSelect))]),
      encode(header), encode(q.question))

    for (const o of q.options) {
      // The ADV already pages the focused description as inert text
      const description = o.description || ''
      const preview = o.preview ? (description ? '\n' : '') + '[Preview]\n' + o.preview : ''
      fields.push(encode(o.label), encode(description + preview))
    }
  }

  return Buffer.concat(fields)
}

function selections(questions, masks) {
  const answers = []

  for (const [i, mask] of masks.entries()) {
    const q = questions[i]

    if (!q && !mask) {
      continue
    }

    if (!q || !mask || mask >= 1 << q.options.length || (!q.multiSelect && (mask & (mask - 1)))) {
      return null
    }

    answers.push({
      question: q.question,
      selected: q.options.filter((_, j) => mask & (1 << j)).map(o => o.label)
    })
  }

  return answers
}

function frame(op, status, payload = Buffer.alloc(0)) {
  const header = Buffer.from([op, 0, 0, status])
  header.writeUInt16LE(4 + payload.length, 1)

  return Buffer.concat([header, payload])
}

// Questions return only to the waiting hook or MCP call, never via a text send
export function questionQueue(identify, { now = () => performance.now(), timeout = lifetime } = {}) {
  const pending = new Map()

  function finish(entry, reason, answers) {
    if (pending.get(entry.key) !== entry) {
      return
    }

    pending.delete(entry.key)
    clearTimeout(entry.timer)
    entry.signal.removeEventListener('abort', entry.cancel)
    const status = reason === 'client_cancelled' ? 'cancelled' : 'fallback'
    entry.resolve(answers ? { status: 'answered', answers } : { status, reason })
  }

  function active(entry) {
    if (!entry || pending.get(entry.key) !== entry) {
      return false
    }

    const time = now()

    if (entry.signal.aborted) {
      finish(entry, 'client_cancelled')
    } else if (time >= entry.expires) {
      finish(entry, entry.ticket ? 'answer_timeout' : 'not_opened')
    } else if (time >= entry.deadline) {
      finish(entry, entry.missed ? 'session_not_listed' : entry.advertised ? 'poll_lost' : 'no_device_poll')
    } else {
      return true
    }

    return false
  }

  function watch(entry) {
    clearTimeout(entry.timer)

    if (active(entry)) {
      entry.timer = setTimeout(() => watch(entry), Math.min(entry.expires, entry.deadline) - now())
    }
  }

  function poll(listed) {
    const keys = []

    for (const entry of pending.values()) {
      // A late poll must never revive a question already handed back to the Mac
      if (!active(entry)) {
        continue
      }

      entry.missed = !listed(entry.source, entry.owner)

      if (entry.missed) {
        continue
      }

      entry.advertised = true
      entry.deadline = now() + silence
      watch(entry)
      keys.push(entry.key)
    }

    return keys
  }

  function ask(source, questions, signal) {
    return step(source.agent === 1 ? 'question_codex' : 'question_claude',
      () => enqueue(source, questions, signal), result => result.reason ?? result.status)
  }

  async function enqueue(source, questions, signal) {
    const start = now()

    if (!validQuestions(questions, source.agent === 0) ||
        (source.agentId !== undefined && (source.agent !== 0 || !validAgentId(source.agentId)))) {
      return { status: 'fallback', reason: 'invalid_form' }
    }

    questions = structuredClone(questions)
    source = { ...source }
    let owner

    try {
      owner = await identify(source)
    } catch (error) {
      return { status: 'fallback', reason: 'lookup_' + diagnostic(error).reason }
    }

    if (signal.aborted) {
      return { status: 'cancelled', reason: 'client_cancelled' }
    }

    if (!owner || !printable(owner.session, 256) || !printable(owner.cwd, 512) ||
        !/^[0-9a-f]{16}$/.test(owner.key)) {
      return { status: 'fallback', reason: 'invalid_owner' }
    }

    if (active(pending.get(owner.key))) {
      return { status: 'fallback', reason: 'already_pending' }
    }

    if (pending.size >= 16) {
      return { status: 'fallback', reason: 'queue_full' }
    }

    const body = render(owner, questions, source.agentId)

    if (body.length > maxBody) {
      return { status: 'fallback', reason: 'form_too_large' }
    }

    return new Promise(resolve => {
      const entry = {
        key: owner.key, owner, source, questions, body, resolve, signal,
        expires: start + timeout, deadline: start + connectWait, advertised: false, missed: false
      }
      entry.cancel = () => finish(entry, 'client_cancelled')
      signal.addEventListener('abort', entry.cancel, { once: true })
      pending.set(entry.key, entry)
      watch(entry)
    })
  }

  async function device(data) {
    const op = data[0]

    if (op === 23 && data.length === 10 && data[1] <= 1) {
      const entry = pending.get(data.toString('hex', 2))

      if (!active(entry) || !entry.advertised || entry.missed || entry.source.agent !== data[1]) {
        return frame(op, 0)
      }

      entry.ticket = randomBytes(16)
      const ttl = Math.ceil((entry.expires - now()) / 1000)

      return frame(op, entry.questions.length, Buffer.concat([entry.ticket, Buffer.from([ttl]), entry.body]))
    }

    if ((op === 24 && data.length === 21) || ((op === 25 || op === 28) && data.length === 17)) {
      const entry = [...pending.values()].find(e => e.ticket?.equals(data.subarray(1, 17)))

      if (!active(entry)) {
        return frame(op, 0)
      }

      // Validate the original ticket without issuing a new one or extending the deadline
      if (op === 28) {
        return frame(op, 1)
      }

      if (op === 25) {
        finish(entry, 'handoff')

        return frame(op, 2)
      }

      const answers = selections(entry.questions, data.subarray(17))

      if (!answers) {
        return frame(op, 0)
      }

      const ticket = entry.ticket
      let owner

      try {
        owner = await identify(entry.source)
      } catch (error) {
        if (ticket === entry.ticket) {
          finish(entry, 'recheck_' + diagnostic(error).reason)
        }

        return frame(op, 0)
      }

      if (!active(entry) || ticket !== entry.ticket) {
        return frame(op, 0)
      }

      if (!isDeepStrictEqual(entry.owner, owner)) {
        finish(entry, 'session_changed')

        return frame(op, 0)
      }

      finish(entry, 'answered', answers)

      return frame(op, 1)
    }

    throw new Error('Invalid question frame')
  }

  return { ask, poll, device, has: key => pending.has(key), count: () => pending.size }
}
