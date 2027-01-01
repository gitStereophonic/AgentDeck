import assert from 'node:assert/strict'
import { test } from 'node:test'
import { approvalEvents, deliveryTrace, traceApproval } from './approval-diagnostics.mjs'
import { bridgeHealth } from './health.mjs'
import { questionQueue } from './questions.mjs'

const channel = {
  ready: () => true,
  summary(...args) {
    assert.equal(args.length, 0)

    return { count: 2 }
  }
}
const questions = questionQueue(assert.fail)

test('health only reads counters and cannot stand in for a device poll', () => {
  let now = 100
  const health = bridgeHealth(() => now)
  const offline = health.snapshot(undefined, questions, false)
  assert.equal(offline.status, 'unavailable')
  assert.equal(offline.pending.approvals, null)
  const ready = health.snapshot(channel, questions, true)
  assert.equal(ready.status, 'idle')
  assert.equal(ready.dictating, true)
  assert.deepEqual(ready.pending, { approvals: 2, questions: 0 })
  assert.equal(ready.devicePollAgeMs, null)
  assert.deepEqual(health.snapshot(channel, questions, true).sessions, ready.sessions)
  health.devicePoll()
  now += 25
  const replaced = health.snapshot({ ...channel, ready: () => false }, questions, false)
  assert.equal(replaced.status, 'unavailable')
  assert.equal(replaced.devicePollAgeMs, 25)
})

test('failed and slow polls stay distinct from empty lists and recover on a fresh read', async () => {
  let now = 0
  const health = bridgeHealth(() => now)
  const snapshot = () => health.snapshot(channel, questions, false)
  const delayed = Promise.withResolvers()
  const slow = health.claude(() => delayed.promise)
  assert.deepEqual(await health.codex(async () => []), [])
  assert.equal(snapshot().sessions.claude.count, 0)
  delayed.resolve(null)
  assert.equal(await slow, null)
  assert.equal(snapshot().status, 'degraded')
  assert.equal(snapshot().sessions.claude.failed, 1)
  assert.equal(snapshot().sessions.codex.failed, 0)
  const rows = [{ name: 'private-example' }]
  assert.equal(await health.claude(async () => rows), rows)
  assert.equal(snapshot().status, 'ok')
  assert.equal(JSON.stringify(snapshot()).includes('private-example'), false)
  await assert.rejects(health.codex(async () => {
    throw new Error('unavailable')
  }), /unavailable/)
  assert.equal(snapshot().status, 'degraded')
  now += 60000
  assert.equal(snapshot().status, 'idle')
  assert.equal(snapshot().sessions.codex.failed, 1)
})

test('the latency window stays bounded and counters reset with the process', () => {
  const health = bridgeHealth()

  for (let i = 0; i < 120; i++) {
    health.observe({ stage: 'verify_client', outcome: i < 20 ? 'timeout' : 'ok', ms: i < 20 ? 5000 : i - 19 })
  }

  const stats = health.snapshot(channel, questions, false).verifyClient
  assert.equal(stats.count, 120)
  assert.equal(stats.failed, 20)
  assert.equal(stats.p95Ms, 95)
  assert.equal(stats.lastMs, 100)
  const fresh = bridgeHealth().snapshot(channel, questions, false).verifyClient
  assert.equal(fresh.count, 0)
  assert.equal(fresh.p95Ms, null)
})

test('interleaved deliveries count terminal results once and distinguish failed writes from declines', t => {
  t.mock.method(console, 'error', () => {})
  const health = bridgeHealth()
  approvalEvents.subscribe(health.observe)
  t.after(() => approvalEvents.unsubscribe(health.observe))
  const first = traceApproval('bridge', () => deliveryTrace('bash'))
  const second = traceApproval('bridge', () => deliveryTrace('merge'))
  first('notice', 'queued')
  first('delivery', 'preview_sent')
  second('delivery', 'adv_handoff')
  first('delivery', 'form_sent')
  second('delivery', 'form_failed')
  second('delivery', 'review_disconnected')
  second('delivery_end', 'expired')
  second('delivery_end', 'declined')
  first('delivery', 'reply_received')
  first('delivery_end', 'declined')
  health.observe({ stage: 'result_write', outcome: 'failed' })
  health.observe({ stage: 'bash_permission', outcome: 'queue_full' })
  health.observe({ stage: 'connection', outcome: 'dropped' })
  health.observe({ stage: 'delivery', outcome: 'private-example' })
  const stats = health.snapshot(channel, questions, false)
  assert.equal(stats.approvals.queued, 2)
  assert.equal(stats.approvals.declined, 1)
  assert.equal(stats.approvals.expired, 1)
  assert.equal(stats.notices.queued, 1)
  assert.equal(stats.delivery.form_sent, 1)
  assert.equal(stats.delivery.form_failed, 1)
  assert.equal(stats.delivery.review_disconnected, 1)
  assert.equal(stats.resultWrites.failed, 1)
  assert.equal(stats.queueFull, 1)
  assert.equal(stats.droppedConnections, 1)
  assert.equal(JSON.stringify(stats).includes('private-example'), false)
  stats.approvals.queued = 0
  assert.equal(health.snapshot(channel, questions, false).approvals.queued, 2)
})
