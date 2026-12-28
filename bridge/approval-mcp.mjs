import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { basename, dirname } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'

// Keep the PID, parent and command line used by approval-peer.py for the entire session
const folder = import.meta.dirname
const launcher = import.meta.filename

function stamp(path) {
  const info = statSync(path, { throwIfNoEntry: false })

  if (!info) {
    return null
  }

  return [info.ino, info.size, info.mtimeMs, info.ctimeMs].join('/')
}

function blob(source, length) {
  return createHash(length === 64 ? 'sha256' : 'sha1')
    .update('blob ' + source.length + '\0').update(source).digest('hex')
}

async function loadRuntime() {
  const files = new Map([[launcher, stamp(launcher)]])
  const { tree } = workerData
  registerHooks({
    load(url, context, next) {
      if (url.startsWith('node:')) {
        return next(url, context)
      }

      const path = fileURLToPath(url)
      const name = basename(path)

      if (dirname(path) !== folder || !name.endsWith('.mjs')) {
        throw new Error('Unexpected MCP dependency')
      }

      files.set(path, stamp(path))
      const source = readFileSync(path)

      if (tree && blob(source, tree.get(name)?.length) !== tree.get(name)) {
        throw new Error('Uncommitted MCP dependency')
      }

      return { format: 'module', shortCircuit: true, source }
    }
  })
  const { tools } = await import('./approval-runtime.mjs')

  if (!Array.isArray(tools) || !tools.length || !parentPort.listenerCount('message')) {
    throw new Error('Missing MCP handler')
  }

  parentPort.postMessage({ files, schema: JSON.stringify(tools) })
}

async function committedTree() {
  const { stdout } = await promisify(execFile)('/usr/bin/git', ['ls-tree', '--full-tree', 'HEAD:bridge'], {
    cwd: folder, env: { PATH: '/usr/bin:/bin' }, timeout: 1500
  })
  const tree = new Map()

  for (const line of stdout.split('\n')) {
    const match = /^100(?:644|755) blob ([a-f0-9]+)\t([\w.-]+\.mjs)$/.exec(line)

    if (match) {
      tree.set(match[2], match[1])
    }
  }

  return tree
}

function send(packet) {
  process.stdout.write(JSON.stringify(packet) + '\n')
}

async function host(role) {
  const initial = readFileSync(launcher)
  let current
  let closing = false
  let busy = 0
  let state = { ready: false, supportsForms: false, pinnedUntil: 0 }

  function start(tree) {
    const worker = new Worker(launcher, { workerData: { role, tree, ...state }, stdout: true })
    worker.stdout.resume()

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        worker.terminate()
        reject(new Error('MCP startup timeout'))
      }, 3000)
      worker.on('error', reject)
      worker.once('exit', () => {
        clearTimeout(timer)

        if (current?.worker === worker && !closing) {
          // Never replay an in-flight call after an unexpected exit
          process.exit(1)
        }

        reject(new Error('MCP stopped'))
      })
      worker.on('message', message => {
        if (message.files) {
          clearTimeout(timer)
          resolve({ worker, files: message.files, schema: message.schema })
        } else if (current?.worker === worker) {
          if (message.done) {
            const { ready, supportsForms, pinnedUntil } = message
            state = { ready, supportsForms, pinnedUntil }
            busy--
          } else if (message.reply) {
            send(message.reply)
          }
        }
      })
    })
  }

  async function refresh() {
    // Keep a pending preview and its matching review in the same runtime
    if (busy || state.pinnedUntil > Date.now()) {
      return
    }

    try {
      if (![...current.files].some(([path, before]) => stamp(path) !== before)) {
        return
      }

      const tree = await committedTree()
      const id = tree.get(basename(launcher))

      if (!id || blob(initial, id.length) !== id || !initial.equals(readFileSync(launcher))) {
        console.error('AgentDeck MCP reload needs reconnect')

        return
      }

      const previous = current
      current = await start(tree)
      previous.worker.terminate()
      console.error('AgentDeck MCP reload ready')

      if (state.ready && current.schema !== previous.schema) {
        send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
      }
    } catch {
      console.error('AgentDeck MCP reload deferred')
    }
  }

  current = await start()
  const input = createInterface({ input: process.stdin })

  for await (const line of input) {
    let packet

    try {
      packet = JSON.parse(line)
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } })
      continue
    }

    if (packet?.method === 'tools/call' || packet?.method === 'tools/list') {
      await refresh()
    }

    busy++
    current.worker.postMessage({ packet })
  }

  closing = true
  current.worker.postMessage({ close: true })
}

if (isMainThread) {
  await host(process.argv[2])
} else {
  await loadRuntime()
}
