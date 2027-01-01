import { execFile } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { activity, claudeActivity, claudeVersion, retainActive } from './activity.mjs'
import { claudeContext, codexContext } from './context.mjs'
import { verifyDevice } from './paired.mjs'
import { address, closeClaude, deliver } from './delivery.mjs'
import { startWhisper, transcribe } from './dictation.mjs'
import { deviceGit, withGit } from './git.mjs'
import { inbox, sessionHistory } from './inbox.mjs'
import { screenTargets } from './screen.mjs'
import { attachable } from './attach.mjs'
import { startApprovals } from './approval-channel.mjs'
import { questionQueue } from './questions.mjs'
import { diagnosticError } from './approval-diagnostics.mjs'

const run = promisify(execFile)
const host = '127.0.0.1'
const port = 8764
const origin = `http://${host}:${port}`
const salt = randomBytes(32)
let approvals
// Paired devices remember rows across restarts, while revisions remain process-local
const [codexSalt, claudeSalt] = await readFile(new URL('../firmware/.agentdeck/key', import.meta.url))
  .then(key => ['codex-visibility', 'claude-cache'].map(domain =>
    createHmac('sha256', key).update('AgentDeck/' + domain + '/v1').digest()))
  .catch(error => {
    if (error.code !== 'ENOENT') {
      throw error
    }

    return [salt, salt]
  })
const pages = new Map([
  ['/', ['index.html', 'text/html']],
  ['/index.html', ['index.html', 'text/html']],
  ['/style.css', ['style.css', 'text/css']],
  ['/voice.js', ['voice.js', 'text/javascript']],
  ['/pcm.js', ['pcm.js', 'text/javascript']],
  ['/shortcuts.js', ['shortcuts.js', 'text/javascript']],
  ['/app.js', ['app.js', 'text/javascript']]
])

function session(id, cwd, label, pose, time, name, version, { screen = null, processInfo = null, keySalt = salt }) {
  const key = createHmac('sha256', keySalt).update(id).digest('hex').slice(0, 16)
  const identity = [id, cwd, name, version]

  if (processInfo) {
    identity.push(processInfo)
  }

  if (screen) {
    identity.push(screen)
  }

  const revision = createHmac('sha256', salt).update(JSON.stringify(identity)).digest('hex')
  const project = basename(cwd || '') || '—'

  return {
    key, project, revision, [address]: { id, cwd, version, screen, processInfo },
    sessionName: name?.replace(/\s+/g, ' ').trim() || project + ' #' + key.slice(0, 4),
    label, pose, time
  }
}

// Background state can outlive the process, but Claude reports pid and status only while it runs
function isLiveClaudeAgent({ kind, pid, status }) {
  return kind !== 'background' || (Number.isSafeInteger(pid) && pid > 0) || Boolean(status)
}

async function listAgents() {
  const reconcile = approvals?.prompts.beginRead()
  const { stdout } = await run('claude', ['agents', '--json'], { timeout: 4000 })

  const agents = JSON.parse(stdout)

  if (!Array.isArray(agents) || agents.some(agent => !agent || typeof agent !== 'object')) {
    throw diagnosticError('invalid_list')
  }

  const live = agents.filter(isLiveClaudeAgent)
  reconcile?.(live)

  return live
}

async function claude(lookup = false) {
  const labels = new Map([
    ['busy', ['Работает', 0]], ['running', ['Работает', 0]],
    ['blocked', ['Ждёт ввода', 2]], ['waiting', ['Ждёт ввода', 2]],
    ['idle', ['Свободен', 4]], ['shell', ['Терминал', 1]],
    ['completed', ['Готово', 3]], ['failed', ['Ошибка', 6]],
    ['interrupted', ['Прервано', 5]]
  ])

  const root = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
  const active = new Map()
  const agents = await listAgents()
  const targets = await screenTargets(agents)
  const rows = await Promise.all(agents.map(async item => {
    const status = item.status || item.state
    const [label, pose] = labels.get(status) || ['Открыта', 1]
    const id = item.sessionId || item.id

    if (!lookup && pose === 0 && !active.has(id)) {
      active.set(id, claudeActivity(root, id, item.cwd))
    }

    const background = attachable(item, agents)
    const version = await claudeVersion(root, id, item.cwd, background)
    const target = targets.get(item.pid)
    const screen = target && item.kind === 'interactive' ? { pid: item.pid, ...target } : null
    const canSend = version !== null && item.kind === 'interactive' && status === 'idle'
    const attach = background && version !== null
    const ready = attach && item.status === 'idle' && !item.waitingFor
    const processInfo = { kind: item.kind, pid: item.pid, job: item.id, attach }

    return {
      ...session(id, item.cwd, label, pose, item.startedAt, item.name, [item.startedAt, version], {
        screen, processInfo, keySalt: claudeSalt
      }),
      context: lookup ? null : await claudeContext(root, id, item.cwd),
      // The input route is independent of whether Claude is ready for a new turn
      inputMode: screen || attach ? 'direct' : item.kind === 'interactive' ? 'relay' : 'readOnly',
      canSend,
      canSlash: ready || (canSend && Boolean(screen)),
      canDirect: ready || (canSend && Boolean(screen) && !item.waitingFor),
      canClose: status === 'idle' && !item.waitingFor && Boolean(version) &&
        (item.kind === 'interactive' || (item.kind === 'background' && item.state === 'done')),
      status,
      activity: pose === 0 ? await active.get(id) : null
    }
  }))

  if (!lookup) {
    retainActive(active, 'claude')
  }

  return rows.sort((a, b) => Number(b.pose === 2) - Number(a.pose === 2) || b.time - a.time)
}

const turnStates = new Map([
  ['inProgress', ['В процессе', 0]],
  ['completed', ['Готово', 3]],
  ['interrupted', ['Прервано', 5]],
  ['failed', ['Ошибка', 6]]
])

async function codex(lookup = false) {
  const root = process.env.CODEX_HOME || join(homedir(), '.codex')
  const db = new DatabaseSync(join(root, 'state_5.sqlite'), { readOnly: true })
  let history

  try {
    history = new DatabaseSync(join(root, 'thread_history_1.sqlite'), { readOnly: true })
    const latest = history.prepare(`
      SELECT turn_id, rollout_byte_offset, status, started_at * 1000 AS start,
        completed_at * 1000 AS end, duration_ms
      FROM thread_turns WHERE thread_id = ? ORDER BY rollout_ordinal DESC LIMIT 1
    `)
    const rows = db.prepare(`
      SELECT id, cwd, rollout_path, name FROM threads
      WHERE archived = 0 AND source IN ('cli', 'vscode', 'appServer')
        AND updated_at > ?
      ORDER BY updated_at DESC, id LIMIT 20
    `).all(Math.floor(Date.now() / 1000) - 86400)
    history.exec('BEGIN')

    const active = new Set()
    const items = rows.map(async ({ id, cwd, rollout_path, name }) => {
      const turn = latest.get(id)
      const status = turnStates.has(turn?.status) ? turn.status : 'unknown'
      const [label, pose] = turnStates.get(status) || ['Нет данных', 4]
      const time = turn?.start ?? null
      const elapsed = time != null && turn?.end != null ? turn.end - time : null
      let animation = null

      if (!lookup && status === 'inProgress') {
        active.add(id)
        animation = await activity(root, id, rollout_path, turn)
      }

      return {
        ...session(id, cwd, label, pose, time, name, turn?.turn_id, { keySalt: codexSalt }),
        context: lookup ? null : await codexContext(root, rollout_path),
        canSend: status !== 'unknown',
        status,
        activity: animation,
        durationMs: turn?.duration_ms ?? elapsed
      }
    })

    if (!lookup) {
      retainActive(active)
    }

    return Promise.all(items).then(list =>
      list.sort((a, b) => Number(b.status === 'inProgress') - Number(a.status === 'inProgress'))
    )
  } finally {
    history?.close()
    db.close()
  }
}

async function identifySession({ agent, id, cwd, pid }) {
  if (typeof id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) {
    throw diagnosticError('invalid_session')
  }

  if (agent === 1) {
    const matches = (await codex(true)).filter(row => row[address].id === id)
    const [row] = matches

    if (matches.length !== 1 || row[address].cwd !== cwd) {
      throw diagnosticError('session_mismatch')
    }

    if (row.status !== 'inProgress' || !row[address].version) {
      throw diagnosticError('inactive_turn')
    }

    return { id, cwd, key: row.key, session: row.sessionName, turn: row[address].version }
  }

  const matches = (await listAgents()).filter(item => item.sessionId === id)
  const [item] = matches

  if (matches.length !== 1 || !Number.isSafeInteger(pid) || pid <= 1 || item.pid !== pid ||
      item.cwd !== cwd || !Number.isSafeInteger(item.startedAt) || !['interactive', 'background'].includes(item.kind)) {
    throw diagnosticError('session_mismatch')
  }

  const row = session(id, cwd, '', 0, null, item.name, null, { keySalt: claudeSalt })

  return { id, cwd, key: row.key, session: row.sessionName, pid, startedAt: item.startedAt }
}

const questions = questionQueue(identifySession)

// Only sessions included in the paired device's snapshot can carry a question
function questionListed(lists, { agent }, owner) {
  const row = lists[agent]?.slice(0, 20).find(item => item.key === owner.key)
  const target = row?.[address]

  if (!target || target.id !== owner.id || target.cwd !== owner.cwd) {
    return false
  }

  return agent === 1 ? row.status === 'inProgress' && target.version === owner.turn :
    target.processInfo?.pid === owner.pid && target.version[0] === owner.startedAt
}

// A slow CLI must not consume the entire Cardputer deadline or start duplicate reads
function sessionReader(name, read) {
  let snapshot
  let expires = 0
  let warnAfter = 0

  return () => {
    const start = performance.now()

    if (start < expires) {
      return snapshot
    }

    function warn(reason) {
      const now = performance.now()

      if (now >= warnAfter) {
        warnAfter = now + 30000
        console.warn(new Date().toISOString(), 'AgentDeck sessions', name, reason, Math.round(now - start), 'ms')
      }
    }

    expires = Infinity
    let timer
    const deadline = new Promise(resolve => {
      timer = setTimeout(() => {
        warn('slow')
        resolve(null)
      }, 1500)
    })
    const reading = Promise.resolve().then(read).catch(() => {
      warn('failed')

      return null
    }).then(rows => {
      clearTimeout(timer)
      const now = performance.now()
      const late = now - start >= 1500

      if (late) {
        warn('slow')
      }

      // Let the next poll use a recent late result, never an old pre-sleep list
      expires = late ? now + 1000 : start + 1000
      snapshot = now - start < 4200 ? rows : null

      return snapshot
    })
    snapshot = Promise.race([reading, deadline])

    return snapshot
  }
}

const readClaude = sessionReader('Claude', claude)
const readCodex = sessionReader('Codex', codex)

async function sessions() {
  return withGit(await Promise.all([readClaude(), readCodex()]))
}

let dictating = false

async function dictate(req, res) {
  const bytes = Number(req.headers['content-length'])

  if (req.headers['content-type'] !== 'application/octet-stream' ||
      !Number.isInteger(bytes) || bytes < 3200 || bytes > 960000 || bytes % 2) {
    return res.writeHead(400).end()
  }

  if (dictating) {
    return res.writeHead(429).end()
  }

  const chunks = []

  for await (const chunk of req) {
    chunks.push(chunk)
  }

  if (dictating) {
    return res.writeHead(429).end()
  }

  dictating = true

  try {
    const result = await transcribe(Buffer.concat(chunks))
    res.setHeader('Content-Type', 'application/json')

    return res.end(JSON.stringify(result))
  } catch {
    return res.writeHead(503).end()
  } finally {
    dictating = false
  }
}

const http = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'")
  res.setHeader('X-Content-Type-Options', 'nosniff')

  if (req.headers.host !== `${host}:${port}` ||
      (req.headers.origin && req.headers.origin !== origin)) {
    return res.writeHead(403).end()
  }

  try {
    if (req.method === 'POST' && ['/send', '/dictate', '/close', '/direct'].includes(req.url)) {
      if (req.headers.origin !== origin || req.headers['sec-fetch-site'] !== 'same-origin' ||
          req.headers['x-agentdeck'] !== '1') {
        return res.writeHead(403).end()
      }

      if (req.url === '/dictate') {
        return await dictate(req, res)
      }

      if (req.headers['content-type'] !== 'application/json') {
        return res.writeHead(415).end()
      }

      if (!(Number(req.headers['content-length']) <= 26000)) {
        return res.writeHead(413).end()
      }

      let raw = ''
      req.setEncoding('utf8')

      for await (const chunk of req) {
        raw += chunk
      }

      let body

      try {
        body = JSON.parse(raw)
      } catch {
        return res.writeHead(400).end()
      }

      const direct = req.url === '/direct'

      if (direct || req.url === '/close') {
        const header = direct ? 'x-agentdeck-direct' : 'x-agentdeck-close'

        if (!await verifyDevice(req.url, raw, req.headers[header])) {
          return res.writeHead(403).end()
        }
      }

      const state = req.url === '/close'
        ? await closeClaude(body, () => claude(true))
        : await deliver(body, agent => agent === 'Claude' ? claude(true) : codex(true), direct)
      res.setHeader('Content-Type', 'application/json')

      return res.end(JSON.stringify({ state }))
    }

    if (req.method !== 'GET') {
      return res.writeHead(405).end()
    }

    if (req.url === '/sessions' && req.headers['x-agentdeck'] === '1') {
      res.setHeader('Content-Type', 'application/json')
      const poll = req.headers['x-agentdeck-question-poll']
      const ack = req.headers['x-agentdeck-alert']
      const extended = typeof ack === 'string' && /^(?:v[5678]:)?[0-9a-f]{8}$/.test(ack)
      const paired = typeof poll === 'string' && /^\d{13}$/.test(poll) && Math.abs(Date.now() - Number(poll)) < 5000 &&
        await verifyDevice('/questions', extended ? poll + ':' + ack : poll, req.headers['x-agentdeck-proof'])
      const lists = await sessions()
      const fresh = paired && Math.abs(Date.now() - Number(poll)) < 5000

      if (approvals) {
        const receipt = extended ? Number.parseInt(ack.slice(-8), 16) : null
        const { count, generation, alert } = approvals.summary(fresh ? receipt : undefined,
          fresh && extended && ack.startsWith('v'), fresh && extended && /^v[678]:/.test(ack),
          fresh && extended && /^v[78]:/.test(ack), fresh && extended && ack.startsWith('v8:'))
        // An unauthenticated status check counts all requests for maintenance
        // A rejected device poll must not expose the Desktop queue on ADV
        res.setHeader('X-AgentDeck-Reviews', poll && !fresh ? '255,0' : count + ',' + generation)

        if (fresh && extended) {
          res.setHeader('X-AgentDeck-Alert', String(alert))
        }
      }

      if (fresh) {
        const keys = questions.poll((source, owner) => questionListed(lists, source, owner))
        res.setHeader('X-AgentDeck-Questions', keys.join(','))

        if (approvals && extended && ack.startsWith('v8:')) {
          const rows = approvals.prompts.snapshot(lists[0], owner => questionListed(lists, { agent: 0 }, owner))

          return res.end(JSON.stringify([rows, lists[1]]))
        }
      }

      return res.end(JSON.stringify(lists))
    }

    const git = /^\/git\/([01])\/([a-f0-9]{16})$/.exec(req.url)

    if (git) {
      const stamp = req.headers['x-agentdeck-time']

      if (req.headers['x-agentdeck'] !== '1' || typeof stamp !== 'string' ||
          !/^\d{13}$/.test(stamp) || Math.abs(Date.now() - Number(stamp)) >= 5000 ||
          !await verifyDevice(req.url, stamp, req.headers['x-agentdeck-proof'])) {
        return res.writeHead(403).end()
      }

      res.setHeader('Content-Type', 'application/json')

      return res.end(JSON.stringify(deviceGit(await sessions(), Number(git[1]), git[2])))
    }

    const history = /^\/history\/([01])\/([a-f0-9]{16})$/.exec(req.url)

    if (req.url === '/inbox' || history) {
      const site = req.headers['sec-fetch-site']

      if (req.headers['x-agentdeck'] !== '1' || (site && site !== 'same-origin')) {
        return res.writeHead(403).end()
      }

      res.setHeader('Content-Type', 'application/json')

      const lists = await sessions()
      const result = history ? await sessionHistory(lists, Number(history[1]), history[2]) : await inbox(lists)

      if (!result) {
        return res.writeHead(404).end()
      }

      return res.end(JSON.stringify(result))
    }

    const page = pages.get(req.url)

    if (!page) {
      return res.writeHead(404).end()
    }

    const [file, type] = page
    const body = await readFile(new URL('../simulator/' + file, import.meta.url))
    res.setHeader('Content-Type', type + '; charset=utf-8')
    res.end(body)
  } catch {
    res.writeHead(500).end()
  }
}).listen(port, host, () => {
  startApprovals(listAgents, questions, identifySession).then(service => {
    approvals = service

    function shutdown() {
      process.off('SIGINT', shutdown)
      process.off('SIGTERM', shutdown)
      setTimeout(() => process.exit(1), 5000).unref()
      Promise.all([service.close(), http[Symbol.asyncDispose]()])
        .then(() => process.exit(0), () => process.exit(1))
    }

    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
  }).catch(() => console.error('Local approval channel unavailable'))
  startWhisper()
  console.log('AgentDeck · ' + origin)
})
