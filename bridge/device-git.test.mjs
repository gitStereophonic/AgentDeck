import assert from 'node:assert/strict'
import { test } from 'node:test'
import { command } from './device-control.mjs'
import { deviceProof } from './paired.mjs'

const key = Buffer.alloc(32, 42)
const target = Buffer.from('1e010011223344556677', 'hex')
const local = {
  state: 'ready', repository: 'demo', branch: 'topic', head: '1234abcd', source: 'cwd',
  changed: 4, staged: 1, unstaged: 2, untracked: 1, conflicts: 0, upstream: true, ahead: 0, behind: 1
}

function snapshot(request = target) {
  return command(request, [], undefined, key)
}

test('extended Git uses the selected agent and key with a signed read, legacy stays local', async t => {
  const forge = { state: 'ready', provider: 'gitlab', review: 'draft', number: 98765,
    ci: 'failed', conflict: true, changes: true }
  const path = '/git/1/0011223344556677'
  t.mock.method(globalThis, 'fetch', async (url, { headers }) => {
    if (url.endsWith('/sessions')) {
      assert.equal(headers['X-AgentDeck-Proof'], undefined)

      return Response.json([[], [{ key: '0011223344556677', git: local }]])
    }

    assert.equal(url, 'http://127.0.0.1:8764' + path)
    assert.match(headers['X-AgentDeck-Time'], /^\d{13}$/)
    assert.equal(headers['X-AgentDeck-Proof'], deviceProof(key, path, headers['X-AgentDeck-Time']))

    return Response.json({ ...local, forge })
  })
  const legacy = Buffer.from(target)
  legacy[0] = 12
  const old = await snapshot(legacy)
  const packet = await snapshot()
  assert.equal(old.length, 248)
  assert.equal(old[0], 12)
  assert.equal(packet.length, 264)
  assert.deepEqual(packet.subarray(0, 10), target)
  assert.deepEqual(packet.subarray(1, 248), old.subarray(1))
  assert.deepEqual([...packet.subarray(248, 252)], [2, 2, 4, 3])
  assert.equal(packet.readUInt32LE(252), 98765)
  assert.equal(packet.toString('ascii', 256), local.head)
})

test('encode CI states without exposing provider payloads or losing local Git', async t => {
  let forge
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ...local, forge }))
  const checks = ['none', 'pending', 'running', 'passed', 'failed', 'skipped', 'cancelled', 'manual', 'different', 'unknown']

  for (const [code, ci] of checks.entries()) {
    forge = { state: 'ready', provider: 'github', review: 'merged', ci, number: 77, title: 'not transmitted' }
    const frame = await snapshot()
    assert.deepEqual([...frame.subarray(248, 252)], [1, 3, code, 0])
    assert.equal(frame.includes(forge.title), false)
  }

  for (const [state, code] of [['loading', 0], ['untracked', 3], ['unsupported', 4], ['unavailable', 5]]) {
    forge = { state }
    const frame = await snapshot()
    assert.equal(frame[10], 1)
    assert.equal(frame.readUInt32LE(12), 4)
    assert.equal(frame[248], code)
    assert.deepEqual(frame.subarray(249, 256), Buffer.alloc(7))
  }
})

test('malformed Git requests never reach Bridge', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected network request'))
  const wrongAgent = Buffer.from(target)
  wrongAgent[1] = 2

  for (const request of [wrongAgent, target.subarray(0, 9), Buffer.concat([target, Buffer.alloc(1)])]) {
    assert.equal((await snapshot(request)).toString(), 'invalid')
  }

  assert.equal(fetch.mock.callCount(), 0)
})
