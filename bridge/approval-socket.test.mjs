import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtempDisposable, rename } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { diagnostic } from './approval-diagnostics.mjs'
import { listenForApprovals, selectSocket } from './approval-socket.mjs'

const names = ['10.sock', '20.sock', 'unrelated']
const owner = 'p10\nn/demo/10.sock\n'
const missing = () => Object.assign(new Error('PID exited'), { code: 1, stdout: owner })

test('a vanished PID triggers one fresh owner check before connecting', async () => {
  const checks = []
  const path = await selectSocket('/demo', names, {
    alive: pid => pid === 10 || !checks.length,
    inspect: async pids => {
      checks.push(pids)

      if (checks.length === 1) {
        throw missing()
      }

      return owner
    }
  })
  assert.equal(path, '/demo/10.sock')
  assert.deepEqual(checks, [[10, 20], [10]])
})

test('never trust partial output, an unrelated PID or multiple owners', async () => {
  for (const [output, expected] of [
    ['p20\nn/demo/10.sock\n', 'bridge_missing'],
    [owner + 'p20\nn/demo/20.sock\n', 'multiple_bridges']
  ]) {
    await assert.rejects(selectSocket('/demo', names, {
      alive: () => true, inspect: async () => output
    }), error => diagnostic(error).reason === expected)
  }

  for (const code of [1, 2, 'ETIMEDOUT']) {
    let calls = 0
    const error = Object.assign(missing(), { code })
    await assert.rejects(selectSocket('/demo', names, {
      alive: pid => code === 1 || pid === 10 || !calls,
      inspect: async () => {
        calls++
        throw error
      }
    }), e => e === error)
    assert.equal(calls, 1)
  }
})

test('a failed second owner check stops discovery without guessing or replaying', async () => {
  let calls = 0
  await assert.rejects(selectSocket('/demo', names, {
    alive: pid => pid === 10 || !calls,
    inspect: async () => {
      calls++
      throw missing()
    }
  }), { code: 1 })
  assert.equal(calls, 2)
})

test('a restart ignores dead PIDs and leaves the previous path intact', async t => {
  const temp = await mkdtempDisposable(join(tmpdir(), 'deck-ipc-'))
  t.after(() => temp.remove())
  const path = join(temp.path, '20.sock')
  const previous = join(temp.path, '10.sock')
  const server = createServer()
  const close = await listenForApprovals(server, path)
  t.after(() => server.close())
  await rename(path, previous)
  const replacement = createServer()
  const stop = await listenForApprovals(replacement, path)
  t.after(() => replacement.close())
  await assert.rejects(close(), error => diagnostic(error).reason === 'socket_changed')
  assert.ok(existsSync(path))
  assert.equal(await selectSocket(temp.path, names, {
    alive: pid => pid === 20, inspect: assert.fail
  }), path)
  await stop()
  assert.equal(existsSync(path), false)
  assert.ok(existsSync(previous))
  await rename(previous, path)
  await close()
  assert.equal(existsSync(path), false)
})
