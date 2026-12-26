import { execFile } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'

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

function session(id, cwd, label, pose, time) {
  return {
    key: createHmac('sha256', salt).update(id).digest('hex').slice(0, 16),
    project: basename(cwd || '') || '—',
    label, pose, time
  }
}

async function claude() {
  const { stdout } = await run('claude', ['agents', '--json'], { timeout: 4000 })
  const labels = new Map([
    ['busy', ['Работает', 0]], ['running', ['Работает', 0]],
    ['blocked', ['Ждёт ввода', 2]], ['waiting', ['Ждёт ввода', 2]],
    ['idle', ['Свободен', 4]], ['shell', ['Терминал', 1]],
    ['completed', ['Готово', 3]], ['failed', ['Ошибка', 2]]
  ])

  return JSON.parse(stdout).map(item => {
    const [label, pose] = labels.get(item.status || item.state) || ['Открыта', 1]

    return session(item.sessionId || item.id, item.cwd, label, pose, item.startedAt)
  }).sort((a, b) => Number(b.pose === 2) - Number(a.pose === 2) || b.time - a.time)
}

async function codex() {
  const root = process.env.CODEX_HOME || join(homedir(), '.codex')
  const db = new DatabaseSync(join(root, 'state_5.sqlite'), { readOnly: true })

  try {
    const now = Date.now()
    const rows = db.prepare(`
      SELECT id, cwd, updated_at * 1000 AS time FROM threads
      WHERE archived = 0 AND source IN ('cli', 'vscode', 'appServer')
        AND updated_at > ?
      ORDER BY updated_at DESC, id LIMIT 20
    `).all(Math.floor(now / 1000) - 86400)

    return rows.map(({ id, cwd, time }) => {
      const fresh = now - time < 30000

      return session(id, cwd, fresh ? 'Обновлено' : 'В истории', fresh ? 0 : 4, time)
    })
  } finally {
    db.close()
  }
}

let expires = 0
let snapshot

function sessions() {
  if (Date.now() >= expires) {
    expires = Date.now() + 3000
    snapshot = Promise.allSettled([claude(), codex()]).then(results =>
      results.map(result => result.status === 'fulfilled' ? result.value : null)
    )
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
