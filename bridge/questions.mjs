import { randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { diagnostic, step } from './approval-diagnostics.mjs'

const lifetime = 180_000
const connectWait = 20_000
const silence = 10_000

function printable(text, limit) {
  return typeof text === 'string' && text.length <= limit && text.trim() !== '' &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(text.replaceAll('\n', ''))
}

// Reject incomplete prompts instead of silently dropping options or previews
export function validQuestions(items) {
  if (!Array.isArray(items) || !items.length || items.length > 4 ||
      new Set(items.map(q => q?.question)).size !== items.length) {
    return false
  }

  return items.every(q => {
    if (!printable(q?.question, 1024) || (q.header !== undefined && !printable(q.header, 80)) ||
        (q.multiSelect !== undefined && typeof q.multiSelect !== 'boolean') ||
        Object.keys(q).some(k => !['header', 'question', 'options', 'multiSelect'].includes(k)) ||
        !Array.isArray(q.options) || q.options.length < 2 || q.options.length > 8 ||
        new Set(q.options.map(o => typeof o?.label === 'string' && o.label.trim())).size !== q.options.length) {
      return false
    }

    return q.options.every(o => printable(o?.label, 256) && !o.label.includes('\n') &&
      (o.description === undefined || o.description === '' || printable(o.description, 768)) &&
      Object.keys(o).every(k => ['label', 'description'].includes(k)))
  })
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

function render({ session, cwd, id }, questions) {
  const fields = [encode(session), encode(cwd), encode(id)]

  for (const q of questions) {
    fields.push(Buffer.from([q.options.length, Number(Boolean(q.multiSelect))]),
      encode(q.header || ''), encode(q.question))

    for (const o of q.options) {
      fields.push(encode(o.label), encode(o.description || ''))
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

    if (!validQuestions(questions)) {
      return { status: 'fallback', reason: 'invalid_form' }
    }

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

    const body = render(owner, questions)

    if (body.length > 12032) {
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

  return { ask, poll, device }
}
