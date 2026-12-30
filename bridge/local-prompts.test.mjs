import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { approvalQueue } from './approvals.mjs'
import { fitsDevice } from './device-approvals.mjs'
import { localPrompts, noticeRequest, promptFlags } from './local-prompts.mjs'
import { questionQueue } from './questions.mjs'

function setup(t) {
  t.mock.method(console, 'error', () => {})
  const agent = { name: 'Demo', sessionId: randomUUID(), cwd: '/demo', kind: 'interactive', pid: 42, startedAt: 100,
    status: 'waiting' }
  const row = Object.freeze({ key: 'abcd0123456789ef', pose: 2, inputMode: 'relay' })
  const identify = async source => {
    assert.deepEqual(source, { agent: 0, id: agent.sessionId, cwd: agent.cwd, pid: agent.pid })

    return { ...source, key: row.key, session: agent.name, startedAt: agent.startedAt }
  }
  const approvals = approvalQueue(async () => [agent], { fitsDevice })
  const questions = questionQueue(identify)
  const prompts = localPrompts(identify, owner => approvals.hasSession(owner.id) || questions.has(owner.key))
  const refresh = (agents = [agent]) => prompts.beginRead()(agents)
  const request = type => noticeRequest({
    hook_event_name: 'Notification', notification_type: type, session_id: agent.sessionId, cwd: agent.cwd,
    pid: 777, message: 'private-message', title: 'private-title', url: 'private-url', response: 'private-answer'
  })
  const send = type => prompts.receive(request(type), agent.pid)
  const snapshot = (rows = [row]) => prompts.snapshot(rows,
    owner => owner.pid === agent.pid && owner.startedAt === agent.startedAt)

  return { agent, row, prompts, request, send, snapshot, approvals, questions, refresh }
}

test('only fixed Notification kinds and session coordinates leave the hook', async t => {
  const { agent, row, request, prompts, snapshot } = setup(t)
  const notice = request('permission_prompt')
  assert.deepEqual(notice, { op: 'local_prompt', type: 'permission_prompt', sessionId: agent.sessionId, cwd: agent.cwd })
  assert.equal(request('idle_prompt'), null)
  assert.equal(request('auth_success'), null)
  assert.equal(noticeRequest({ hook_event_name: 'PermissionRequest', notification_type: 'permission_prompt',
    session_id: agent.sessionId, cwd: agent.cwd }), null)
  assert.equal(await prompts.receive({ ...notice, type: 'other' }, agent.pid), 'invalid_notice')
  assert.equal(await prompts.receive(notice, undefined), 'invalid_notice')
  await assert.rejects(prompts.receive(notice, 777))
  await assert.rejects(prompts.receive({ ...notice, cwd: '/other' }, agent.pid))
  await assert.rejects(prompts.receive({ ...notice, sessionId: randomUUID() }, agent.pid))
  assert.deepEqual(snapshot(), [row])
})

test('a signed v8 snapshot adds two bits without changing cached rows, input modes or question flags', async t => {
  const { row, send, snapshot } = setup(t)
  const other = { ...row, key: '0123456789abcdef' }

  for (const [i, type] of ['permission_prompt', 'elicitation_dialog', 'elicitation_url_dialog'].entries()) {
    assert.equal(await send(type), 'recorded')
    const [unchanged, tagged] = snapshot([other, row])
    assert.equal(unchanged, other)
    assert.deepEqual(tagged, { ...row, macPrompt: i + 1 })
    assert.equal(row.macPrompt, undefined)
    assert.equal(promptFlags(tagged, false, 'v7:'), 0)
    assert.equal(promptFlags(tagged, false, ''), 0)
    assert.equal(promptFlags(tagged, true, 'v8:'), 128)
    assert.equal(promptFlags(tagged, false, 'v8:') | 2, ((i + 1) << 5) | 2)
  }

  assert.equal(promptFlags({ ...row, macPrompt: 4 }, false, 'v8:'), 0)
  assert.doesNotMatch(JSON.stringify([snapshot(), console.error.mock.calls]), /private-/)
})

test('hints survive long waits, missing polls and a session temporarily outside the visible list', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const { agent, row, send, snapshot, refresh } = setup(t)
  const others = Array.from({ length: 20 }, (_, i) => ({ ...row, key: String(i) }))

  for (const [i, type] of ['permission_prompt', 'elicitation_dialog', 'elicitation_url_dialog'].entries()) {
    await send(type)
    t.mock.timers.tick(31_000)
    refresh()
    assert.equal(snapshot()[0].macPrompt, i + 1)
    assert.equal(snapshot(null), null)
    assert.deepEqual(snapshot([...others, row]), [...others, row])
    assert.deepEqual(snapshot([{ ...row, pose: 4 }]), [{ ...row, pose: 4 }])
    t.mock.timers.tick(180_000)
    refresh([{ ...agent, status: undefined, state: 'blocked' }])
    assert.equal(snapshot()[0].macPrompt, i + 1)
  }
})

test('only matching MCP completion events clear a hint before the next registry read', async t => {
  const { row, send, snapshot } = setup(t)

  for (const type of ['elicitation_response', 'elicitation_complete']) {
    await send('elicitation_url_dialog')
    assert.equal(snapshot()[0].macPrompt, 3)
    await send(type)
    assert.deepEqual(snapshot(), [row])
  }

  await send('elicitation_dialog')
  await send('elicitation_complete')
  assert.equal(snapshot()[0].macPrompt, 2)
  await send('elicitation_response')
  assert.deepEqual(snapshot(), [row])
  await send('permission_prompt')
  await send('elicitation_response')
  assert.equal(snapshot()[0].macPrompt, 1)
})

test('a fresh registry retires hints even without an ADV poll and never revives them on the next wait', async t => {
  const { agent, row, send, snapshot, refresh } = setup(t)

  for (const agents of [
    [], [agent, agent], [{ ...agent, pid: 43 }], [{ ...agent, startedAt: 101 }], [{ ...agent, cwd: '/other' }],
    [{ ...agent, status: 'running' }], [{ ...agent, status: 'idle' }], [{ ...agent, waitingFor: 'input needed' }]
  ]) {
    await send('permission_prompt')
    refresh(agents)
    refresh()
    assert.deepEqual(snapshot(), [row])
  }
})

test('a delayed registry read cannot dismiss a newer prompt for the same session', async t => {
  const { agent, row, prompts, send, snapshot, refresh } = setup(t)
  await send('permission_prompt')
  const finish = prompts.beginRead()
  await send('elicitation_dialog')
  finish([{ ...agent, status: 'idle' }])
  refresh([{ ...agent, waitingFor: 'input needed' }])
  assert.equal(snapshot()[0].macPrompt, 2)
  refresh([{ ...agent, waitingFor: 'permission prompt' }])
  assert.deepEqual(snapshot(), [row])
})

test('active Fn+A and Fn+Q suppress notifications in either arrival order without deciding anything', async t => {
  const { agent, row, send, snapshot, approvals, questions } = setup(t)
  approvals.summary(0x50000000, true, true, true, true)
  const source = { agent: 0, id: agent.sessionId, cwd: agent.cwd, pid: agent.pid }
  const form = [{ header: 'Pick', question: 'Which?', multiSelect: false, options: [
    { label: 'A', description: 'First' }, { label: 'B', description: 'Second' }
  ] }]

  for (const start of [
    signal => approvals.tool(agent, { toolName: 'Read', input: { file_path: 'example' } }, signal),
    signal => questions.ask(source, form, signal)
  ]) {
    const controller = new AbortController()
    t.after(() => controller.abort())
    assert.equal(await send('permission_prompt'), 'recorded')
    const job = start(controller.signal)
    await flush()
    assert.ok(approvals.hasSession(agent.sessionId) || questions.has(row.key))
    assert.deepEqual(snapshot(), [row])
    assert.equal(await send('permission_prompt'), 'already_routed')
    assert.equal(await send('permission_prompt'), 'already_routed')
    assert.equal(approvals.list(true).length, approvals.hasSession(agent.sessionId) ? 1 : 0)
    assert.deepEqual(approvals.list(false), [])
    assert.deepEqual(snapshot(), [row])
    controller.abort()
    assert.equal((await job).status, 'cancelled')
    assert.deepEqual(snapshot(), [row])
  }
})
