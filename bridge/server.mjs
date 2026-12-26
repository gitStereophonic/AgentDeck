import { execFile } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { activity, claudeActivity, retainActive } from './activity.mjs'

const run = promisify(execFile)
const host = '127.0.0.1'
const port = 8764
const origin = `http://${host}:${port}`
const salt = randomBytes(32)
const pages = new Map([
  ['/', ['index.html', 'text/html']],
  ['/index.html', ['index.html', 'text/html']],
  ['/style.css', ['style.css', 'text/css']],
  ['/app.js', ['app.js', 'text/javascript']]
])

function session(id, cwd, label, pose, time, name) {
  const key = createHmac('sha256', salt).update(id).digest('hex').slice(0, 16)
  const project = basename(cwd || '') || '—'

  return {
    key, project,
    sessionName: name?.replace(/\s+/g, ' ').trim() || project + ' #' + key.slice(0, 4),
    label, pose, time
  }
}

async function claude() {
  const { stdout } = await run('claude', ['agents', '--json'], { timeout: 4000 })
  const labels = new Map([
    ['busy', ['Работает', 0]], ['running', ['Работает', 0]],
    ['blocked', ['Ждёт ввода', 2]], ['waiting', ['Ждёт ввода', 2]],
    ['idle', ['Свободен', 4]], ['shell', ['Терминал', 1]],
    ['completed', ['Готово', 3]], ['failed', ['Ошибка', 6]],
    ['interrupted', ['Прервано', 5]]
  ])

  const root = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
  const active = new Map()
  const rows = await Promise.all(JSON.parse(stdout).map(async item => {
    const status = item.status || item.state
    const [label, pose] = labels.get(status) || ['Открыта', 1]
    const id = item.sessionId || item.id

    if (pose === 0 && !active.has(id)) {
      active.set(id, claudeActivity(root, id, item.cwd))
    }

    return {
      ...session(id, item.cwd, label, pose, item.startedAt, item.name),
      status,
      activity: pose === 0 ? await active.get(id) : null
    }
  }))
  retainActive(active, 'claude')

  return rows.sort((a, b) => Number(b.pose === 2) - Number(a.pose === 2) || b.time - a.time)
}

const turnStates = new Map([
  ['inProgress', ['В процессе', 0]],
  ['completed', ['Готово', 3]],
  ['interrupted', ['Прервано', 5]],
  ['failed', ['Ошибка', 6]]
])

async function codex() {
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

      if (status === 'inProgress') {
        active.add(id)
        animation = await activity(root, id, rollout_path, turn)
      }

      return {
        ...session(id, cwd, label, pose, time, name),
        status,
        activity: animation,
        durationMs: turn?.duration_ms ?? elapsed
      }
    })
    retainActive(active)

    return Promise.all(items).then(list =>
      list.sort((a, b) => Number(b.status === 'inProgress') - Number(a.status === 'inProgress'))
    )
  } finally {
    history?.close()
    db.close()
  }
}

let expires = 0
let reading = false
let snapshot

function sessions() {
  if (!reading && Date.now() >= expires) {
    reading = true
    expires = Date.now() + 1000
    snapshot = Promise.allSettled([claude(), codex()]).then(results =>
      results.map(result => result.status === 'fulfilled' ? result.value : null)
    ).finally(() => {
      reading = false
    })
  }

  return snapshot
}

createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'")
  res.setHeader('X-Content-Type-Options', 'nosniff')

  if (req.method !== 'GET' || req.headers.host !== `${host}:${port}` ||
      (req.headers.origin && req.headers.origin !== origin)) {
    return res.writeHead(403).end()
  }

  try {
    if (req.url === '/sessions' && req.headers['x-agentdeck'] === '1') {
      res.setHeader('Content-Type', 'application/json')

      return res.end(JSON.stringify(await sessions()))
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
}).listen(port, host, () => console.log('AgentDeck · ' + origin))
