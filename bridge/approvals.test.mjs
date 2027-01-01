import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtempDisposable, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { supportsReview, waitForClaudeApproval } from './approval-channel.mjs'
import { traceApproval } from './approval-diagnostics.mjs'
import { approvalOrigin, matchesTurn, permissionSource } from './approval-origin.mjs'
import { approvalQueue, bashDetails, codexInput, pendingProposal, toolDetails } from './approvals.mjs'
import { bashInput, bashPermission } from './bash-permission.mjs'
import { toolPermission } from './tool-permission.mjs'
import { deviceApproval, fitsDevice } from './device-approvals.mjs'

// Bound real time even when a regression leaves a virtual timer or request pending
const test = (name, run) => nodeTest(name, { timeout: 2000 }, run)
const merge = { action: 'merge', target: 'refs/heads/topic', text: 'Merge topic' }
const resultCodes = { approved: 1, declined: 2, expired: 4, stale: 5 }
const full = {
  action: 'approve full', target: 'origin/main',
  text: "STATUS: BLOCKED\n2 full reviews of task 'DEMO-1' already ran in cycle 1: the review and its one automatic follow-up."
}
const focused = {
  action: 'approve focused', target: 'd'.repeat(40),
  text: full.text.replace('full reviews', 'focused reviews')
}

function setup(t, options = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1000 })
  t.mock.method(performance, 'now', () => Date.now())
  t.mock.method(console, 'error', () => {})
  const agents = ['Alpha', 'Beta'].map((name, i) => ({
    name, sessionId: randomUUID(), cwd: '/demo', kind: 'interactive', pid: i + 10, startedAt: 1
  }))
  const files = Array.from({ length: 65 }, (_, i) => 'src/components/example-' + i + '.js')
  const checkout = {
    root: '/demo', branch: 'refs/heads/DEMO-1', head: 'a'.repeat(40), digest: 'b'.repeat(64),
    files, stat: files.map(file => file + ' | 60 ' + '+'.repeat(60)).join('\n')
  }
  const notify = t.mock.fn((available, request, setRoute) => setRoute(false))
  const queue = approvalQueue(async () => agents, {
    git: async () => structuredClone(checkout), fitsDevice, notify, ...options
  })
  const controller = new AbortController()
  t.after(() => controller.abort())
  const signal = controller.signal
  const submit = (agent, proposal) => queue.request(agent, proposal, signal)
  queue.summary(0)

  return { agents, checkout, queue, notify, submit, signal }
}

async function preview(queue, id) {
  const bytes = Buffer.from(id.replaceAll('-', ''), 'hex')
  const frame = await deviceApproval(queue, Buffer.concat([Buffer.from([21]), bytes]))
  assert.equal(frame.readUInt16LE(1), frame.length)
  assert.ok(frame[3] > 0)

  return {
    action: frame[3], ticket: frame.subarray(4, 20), seconds: frame[20],
    body: frame.subarray(21).toString('latin1')
  }
}

async function answer(queue, ticket, word) {
  const frame = Buffer.alloc(24)
  frame[0] = 22
  ticket.copy(frame, 1)
  frame.write(word, 17)

  return (await deviceApproval(queue, frame))[3]
}

async function scratchSetup(t, agent = 0, extra = {}) {
  const path = '/tmp/agentdeck-scratch-fixture'
  const tree = {
    path, session: 'Example', turn: agent ? 'turn-1' : undefined, dev: '123', ino: '456',
    digest: 'a'.repeat(64), files: 3, bytes: 128, links: 1, directories: 2,
    changes: [{ path: 'draft', kind: 'unverified' }], dependencies: 1, artifacts: 0, head: null
  }
  const registry = {
    create: t.mock.fn(async () => path),
    inspect: t.mock.fn(async () => ({ path, session: tree.session, turn: tree.turn, dev: tree.dev, ino: tree.ino })),
    scan: t.mock.fn(async () => structuredClone(tree)),
    revoke: t.mock.fn(() => true)
  }
  const { queue, notify, signal, agents } = setup(t, { registry, ...extra })
  const source = { agent, cwd: '/project', sessionId: agents[0].sessionId,
    ...(agent ? { turn: tree.turn } : { pid: 10 }) }
  const call = (input, who = source) => queue.scratch(who, input, signal)
  assert.deepEqual(await call({ action: 'create' }), { status: 'created', path })
  const inspected = await call({ action: 'inspect', path })
  assert.equal(inspected.status, 'inspected')
  assert.equal(inspected.agent, agent ? 'Codex' : 'Claude')
  const ask = { action: 'delete', target: 'scratch', path, digest: inspected.digest }
  queue.summary(0x50000000, true, true)

  async function begin() {
    const job = call(ask)
    await flush()
    const [view] = queue.list(true)
    assert.equal(view.action, 'scratch')
    assert.equal(view.input.digest, inspected.digest)
    assert.deepEqual(queue.list(false), [])
    assert.equal(await queue.review(view.id, assert.fail, signal), 'unavailable')
    const { ticket } = await queue.preview(view.id, item => JSON.stringify(item))

    return { job, ticket, verify: { action: 'verify', path, digest: inspected.digest, id: view.id } }
  }

  return { queue, notify, signal, registry, call, begin, source, ask, tree }
}

test('only v6 lists scratch and long rescans expose a ticket without repeating the answer', async t => {
  const { queue, call, ask, registry, tree } = await scratchSetup(t, 1)
  const job = call(ask)
  await flush()
  assert.equal((await deviceApproval(queue, Buffer.from([20, 5])))[3], 0)
  const list = await deviceApproval(queue, Buffer.from([20, 6]))
  assert.equal(list[3], 1)
  assert.equal(list[20], 11)
  const [item] = queue.list(true)
  const scans = registry.scan.mock.callCount()
  const { ticket, body, action } = await preview(queue, item.id)
  assert.equal(action, 11)
  assert.equal(scans, registry.scan.mock.callCount())

  for (const field of ['action "delete"', 'target "scratch"', 'agent "Codex"', 'cwd "/project"',
    'path "' + tree.path + '"', 'files 3', 'links 1', 'bytes 128', 'dependencies 1', 'artifacts 0',
    'changesCount 1', 'unverified "draft"', 'digest "' + ask.digest + '"']) {
    assert.ok(body.split('\n').includes(field))
  }

  const wait = Promise.withResolvers()
  registry.scan.mock.mockImplementationOnce(() => wait.promise)
  assert.equal(await answer(queue, ticket, 'scratch'), 8)
  assert.equal(await answer(queue, ticket, 'scratch'), resultCodes.expired)

  for (let i = 0; i < 8; i++) {
    t.mock.timers.tick(5000)
    queue.summary(0x50000000, true, true)
    assert.equal((await reports(queue, ticket))[5], 8)
  }

  assert.equal(registry.scan.mock.callCount(), scans + 1)
  wait.resolve(tree)
  assert.equal((await job).status, 'verification_required')
  assert.equal((await reports(queue, ticket))[5], 1)
  assert.equal((await reports(queue))[3], 0)
  const history = await deviceApproval(queue, Buffer.from([31, 2]))
  assert.deepEqual([...history.subarray(3, 6)], [1, 11, 1])
  assert.equal((await call({ ...ask, action: 'verify', target: undefined, id: item.id })).status, 'invalid')
  assert.equal((await call({ action: 'verify', path: ask.path, digest: ask.digest, id: item.id })).status, 'approved')
})

test('scratch previews require the same root and a full device payload', async t => {
  const { queue, tree, call, ask } = await scratchSetup(t)
  const job = call(ask)
  await flush()
  const [item] = queue.list(true)
  tree.ino = '789'
  assert.equal(await queue.preview(item.id, assert.fail), null)
  assert.equal((await job).status, 'stale')
  const changes = [{ kind: 'unverified', path: 'a'.repeat(12032) }]
  assert.equal(fitsDevice({ ...item, input: { ...item.input, changes } }), false)
})

test('scratch requires a distinct ADV decision and one final verification in the original session', async t => {
  const { queue, notify, registry, call, begin, source, ask } = await scratchSetup(t)
  const { job, ticket, verify } = await begin()
  assert.equal((await call(ask)).status, 'scratch_busy')
  assert.equal(await queue.answer(ticket, 'scratch'), 'approved')
  assert.equal(await queue.answer(ticket, 'scratch'), 'expired')
  const result = await job
  assert.equal(result.status, 'verification_required')
  assert.equal(result.id, verify.id)
  assert.equal(queue.summary().count, 1)
  assert.equal((await call(ask)).status, 'verification_pending')
  assert.equal((await call(verify, { ...source, sessionId: randomUUID() })).status, 'scratch_unknown')
  assert.equal((await call(verify, { ...source, agent: 1 })).status, 'scratch_unknown')
  const checks = await Promise.all([call(verify), call(verify)])
  assert.deepEqual(checks.map(check => check.status), ['approved', 'scratch_busy'])
  assert.equal(checks[0].target, 'scratch')
  assert.equal((await call(verify)).status, 'scratch_unknown')
  assert.equal(registry.revoke.mock.callCount(), 1)
  assert.equal(notify.mock.callCount(), 0)
  assert.equal(queue.summary().count, 0)
})

test('Codex scratch verification consumes the decision even after a change or turn switch', async t => {
  const { queue, call, begin, tree, registry } = await scratchSetup(t, 1)
  const { job, ticket, verify } = await begin()
  assert.equal(await queue.answer(ticket, 'scratch'), 'approved')
  assert.equal((await job).status, 'verification_required')
  tree.turn = 'turn-2'
  assert.equal((await call(verify)).status, 'stale')
  tree.turn = 'turn-1'
  assert.equal((await call(verify)).status, 'scratch_unknown')
  const next = await begin()
  await queue.answer(next.ticket, 'scratch')
  await next.job
  tree.digest = 'b'.repeat(64)
  assert.equal((await call(next.verify)).status, 'stale')
  assert.equal(registry.revoke.mock.callCount(), 0)
})

test('scratch never falls through to Git deletion, old devices or Desktop', async t => {
  const { queue, notify, signal, call, source, ask } = await scratchSetup(t, 1)
  assert.equal((await queue.request(source, { action: 'delete', target: 'scratch', text: ask.path }, signal)).status,
    'invalid')

  for (const input of [{ ...ask, worktree: ask.path }, { ...ask, target: 'paths' }, { ...ask, digest: '' },
    { action: 'create', path: ask.path }, { ...ask, pid: 123 }, { ...ask, sessionId: randomUUID() }]) {
    assert.equal((await call(input)).status, 'invalid')
  }

  assert.equal((await call({ ...ask, digest: 'b'.repeat(64) })).status, 'scope_changed')
  queue.summary(0x50000000, true)
  assert.equal((await call(ask)).status, 'adv_update_or_connection_required')
  queue.summary(0x50000000, true, true)
  const job = call(ask)
  await flush()
  t.mock.timers.tick(10001)
  assert.equal((await job).status, 'fallback')
  assert.equal(notify.mock.callCount(), 0)
  assert.equal(queue.summary().count, 0)
})

test('scratch rejects changed inventory before approval, decline and expired verification', async t => {
  const { queue, call, begin, tree } = await scratchSetup(t)
  const original = await begin()
  tree.changes.push({ path: 'new', kind: 'unverified' })
  assert.equal(await queue.answer(original.ticket, 'scratch'), 'stale')
  assert.equal((await original.job).status, 'stale')
  assert.equal((await call(original.verify)).status, 'scratch_unknown')
  tree.changes.pop()
  const declined = await begin()
  await queue.answer(declined.ticket, 'decline')
  assert.equal((await declined.job).status, 'declined')
  assert.equal((await call(declined.verify)).status, 'scratch_unknown')
  const granted = await begin()
  await queue.answer(granted.ticket, 'scratch')
  await granted.job
  t.mock.timers.tick(120001)
  assert.equal((await call(granted.verify)).status, 'scratch_unknown')
  assert.equal(queue.summary().count, 0)
})

function desktop(t) {
  const chat = { id: randomUUID(), cwd: '/demo', turn: randomUUID(), session: 'Build' }
  const source = { sessionId: chat.id, cwd: chat.cwd }
  const input = { workdir: '/demo/app', command: 'printf "ok"', description: 'Print once' }
  const state = { trust: 'trusted', root: '1/2' }
  const env = setup(t, {
    trust: async cwd => cwd === chat.cwd ? state.trust : 'not_listed',
    directory: async path => path === '/demo/app' ? state.root : null,
    identifySession: async ({ agent, id }) => agent === 1 && id === chat.id ? chat : null
  })
  const run = () => env.queue.codex(source, input, env.signal)
  env.queue.summary(0x50000000)

  return { ...env, chat, state, source, input, run }
}

test('only the original Codex call receives one decision for the exact ADV preview', async t => {
  const { queue, input, source, run, notify, signal } = desktop(t)
  const job = run()
  input.command = 'another command'
  await flush()
  const [{ id }] = queue.list(true)
  assert.equal((await run()).status, 'already_pending')
  assert.deepEqual(queue.list(false, id), [])
  assert.equal(await queue.review(id, assert.fail, signal), 'unavailable')
  assert.equal((await deviceApproval(queue, Buffer.from([20, 3])))[3], 0)
  const list = await deviceApproval(queue, Buffer.from([20, 4]))
  assert.equal(list[3], 1)
  assert.equal(list[20], 9)
  const { ticket, body, action, seconds } = await preview(queue, id)
  assert.equal(action, 9)
  assert.equal(seconds, 120)
  assert.ok(body.includes('sessionId ' + JSON.stringify(source.sessionId)))
  assert.ok(body.includes('workdir "/demo/app"'))
  assert.ok(body.includes('command ' + JSON.stringify('printf "ok"')))
  assert.ok(body.includes('description "Print once"'))
  assert.equal(await answer(queue, ticket, 'codex'), resultCodes.approved)
  assert.equal(await answer(queue, ticket, 'codex'), resultCodes.expired)
  assert.deepEqual(await job, { status: 'approved', id, action: 'codex' })
  assert.equal(notify.mock.callCount(), 0)
})

test('Codex commands require an active trusted turn and valid non-sensitive input', async t => {
  const { queue, input, source, signal, state, run } = desktop(t)
  assert.equal((await queue.request(source, { action: 'codex', input }, signal)).status, 'invalid')

  for (const fields of [{ command: 'cat .env' }, { workdir: '../app' }, { description: '' },
    { command: 'printf x\r' }, { sessionId: randomUUID() }, { description: 'password' }]) {
    assert.equal((await queue.codex(source, { ...input, ...fields }, signal)).status, 'invalid')
  }

  state.trust = 'not_listed'
  assert.equal((await run()).status, 'untrusted_project')
  state.trust = 'trusted'
  state.root = null
  assert.equal((await run()).status, 'invalid_workdir')
  source.turn = randomUUID()
  assert.equal((await run()).status, 'session_changed')
  assert.equal(queue.summary().count, 0)
})

test('Codex rechecks the turn, workdir and trust after preview', async t => {
  const { queue, state, chat, run } = desktop(t)

  for (const change of [() => chat.turn = randomUUID(), () => state.root = '1/3', () => state.trust = 'not_trusted']) {
    const job = run()
    await flush()
    const { ticket } = await preview(queue, queue.list(true)[0].id)
    change()
    assert.equal(await answer(queue, ticket, 'codex'), resultCodes.stale)
    assert.equal((await job).status, 'stale')
  }
})

test('Codex falls back on older firmware and disconnect, never on explicit refusal', async t => {
  const { queue, run, notify } = desktop(t)
  queue.summary(0x80000000)
  assert.equal((await run()).status, 'fallback')
  queue.summary(0x50000000)
  const job = run()
  await flush()
  const { ticket } = await preview(queue, queue.list(true)[0].id)
  t.mock.timers.tick(10001)
  assert.equal((await job).status, 'fallback')
  assert.equal(await answer(queue, ticket, 'codex'), resultCodes.expired)
  assert.equal((await run()).status, 'fallback')
  queue.summary(0x50000000)
  const next = run()
  await flush()
  const { alert } = queue.summary(0x50000000)

  for (const state of [6, 7, 13, 14]) {
    assert.equal(queue.summary((state << 28) | alert).count, 1)
  }

  const current = await preview(queue, queue.list(true)[0].id)
  assert.equal(await answer(queue, current.ticket, 'decline'), resultCodes.declined)
  assert.equal((await next).status, 'declined')
  assert.equal(notify.mock.callCount(), 0)
})

test('Codex and Claude Bash share the alert without sharing decisions', async t => {
  const { queue, agents, signal, run } = desktop(t)
  const job = run()
  const bash = queue.bash(agents[0], { command: 'printf ok' }, signal)
  await flush()
  assert.equal(queue.list(true).length, 2)
  const legacy = await deviceApproval(queue, Buffer.from([20, 3]))
  assert.equal(legacy[3], 1)
  assert.equal(legacy[20], 8)
  assert.equal(queue.summary(0x80000000).count, 1)
  assert.equal((await job).status, 'fallback')
  const { ticket } = await preview(queue, queue.list(true)[0].id)
  assert.equal(await answer(queue, ticket, 'bash'), resultCodes.approved)
  assert.equal((await bash).status, 'approved')
})

const jsonCommand = 'glab api -X POST "projects/:fullpath/merge_requests" -H "Content-Type: application/json" ' +
  '--input /tmp/example.json | jq .iid'

function permission(agent, tool_input) {
  return { hook_event_name: 'PermissionRequest', tool_name: 'Bash', session_id: agent.sessionId, cwd: agent.cwd, tool_input }
}

test('post and the following JSON Bash command need separate ADV decisions', async t => {
  const { queue, agents: [agent], submit, signal, notify } = setup(t, {
    git: async () => ({ root: '/demo', branch: 'refs/heads/topic', head: 'a'.repeat(40) })
  })
  queue.summary(0x50000000)
  const tool = { command: jsonCommand, description: 'Create a merge request' }
  const call = request => queue.bash({ sessionId: request.sessionId, cwd: request.cwd, pid: agent.pid },
    request.input, signal)

  for (const word of ['decline', 'bash']) {
    const post = submit(agent, { action: 'post', target: 'Create MR', text: 'Title and body' })
    await flush()
    const [first] = queue.list(true)
    const proposal = await preview(queue, first.id)
    assert.equal(proposal.action, 4)
    assert.equal(await answer(queue, proposal.ticket, 'post'), resultCodes.approved)
    assert.deepEqual(await post, { status: 'approved', action: 'post', id: first.id })
    const job = bashPermission(permission(agent, tool), call, signal)
    await flush()
    const [second] = queue.list(true)
    assert.notEqual(second.id, first.id)
    assert.deepEqual(queue.list(false, second.id), [])
    const bash = await preview(queue, second.id)
    assert.equal(bash.action, 8)
    assert.notDeepEqual(proposal.ticket, bash.ticket)
    assert.ok(bash.body.split('\n').includes('command ' + JSON.stringify(jsonCommand)))
    assert.equal(await answer(queue, proposal.ticket, 'bash'), resultCodes.expired)
    assert.equal(await answer(queue, bash.ticket, word), word === 'bash' ? resultCodes.approved : resultCodes.declined)
    const decision = (await job).hookSpecificOutput.decision
    assert.equal(decision.behavior, word === 'bash' ? 'allow' : 'deny')
    assert.equal(await answer(queue, bash.ticket, word), resultCodes.expired)
  }

  assert.equal(notify.mock.callCount(), 0)
})

const discussionPath = '/private/tmp/claude-' + process.getuid() + '/s/12345678901/scratchpad/mr17-comment-2.json'
const discussionCommand = 'glab api -X POST "projects/:fullpath/merge_requests/17/discussions" ' +
  '-H "Content-Type: application/json" --input ' + discussionPath

test('GitLab inline comments preserve the Bash command and numbered description on ADV', async t => {
  const { queue, agents: [agent], signal } = setup(t)
  queue.summary(0x50000000)
  const input = { command: discussionCommand, description: 'Post comment №2 on MR !17' }
  const call = request => queue.bash(agent, request.input, signal)
  assert.equal(bashInput({ ...input, description: 'Post comment #2' }), true)
  assert.equal(bashInput({ command: 'printf ok', description: 'Comment № 2' }), true)
  assert.equal(codexInput({ command: 'printf ok', description: 'Comment №2', workdir: '/demo' }), false)

  for (const word of ['decline', 'bash']) {
    const job = bashPermission(permission(agent, input), call, signal)
    await flush()
    const [item] = queue.list(true)
    const { action, ticket, body } = await preview(queue, item.id)
    assert.equal(action, 8)
    assert.ok(body.split('\n').includes('command ' + JSON.stringify(input.command)))
    const description = body.split('\n').find(line => line.startsWith('description '))
    assert.equal(JSON.parse(description.slice('description '.length)), input.description)
    assert.equal(await answer(queue, ticket, word), word === 'bash' ? resultCodes.approved : resultCodes.declined)
    assert.equal((await job).hookSpecificOutput.decision.behavior, word === 'bash' ? 'allow' : 'deny')
    assert.equal(await answer(queue, ticket, word), resultCodes.expired)
  }
})

test('Bash routes nested GitLab files, compound commands and arbitrary text without logging arguments', async t => {
  const { queue, agents: [agent], signal, notify } = setup(t)
  queue.summary(0x50000000)
  const nested = discussionCommand.replace('mr17-comment-2.json', 'post/draft2.json')
  const log = discussionPath.replace('mr17-comment-2.json', 'post/result.json')
  const inputs = [
    { command: nested, description: 'Post comment №2' },
    { command: nested.replace('/discussions', '').replace('POST', 'PUT') + ' > ' + log + '; jq . ' + log },
    { command: nested + ' --header "Authorization: Bearer private-value" --data $PAYLOAD' },
    { command: 'X=private-value && printf "%s" "$X"', run_in_background: true, timeout: 12345 },
    { command: 'printf "№2 ⛵️ 你好 🐟 \u202e\t\\u0041"\r\ncommand "second"', description: '测试\n' + 'x'.repeat(600) },
    { command: 'printf ' + 'a'.repeat(90), ['\ncommand "forged"']: 1, session: 'forged-session' },
    { command: 'printf ok', description: 'token private-value', other: { content: 'line\nbreak' } }
  ]

  for (const input of inputs) {
    const job = bashPermission(permission(agent, input), r => queue.bash(agent, r.input, signal), signal)
    await flush()
    const [item] = queue.list(true)
    assert.deepEqual(item.input, input)
    assert.deepEqual(queue.list(false, item.id), [])
    const { ticket, body } = await preview(queue, item.id)
    const fields = body.split('\n').map(line => {
      const at = line.indexOf(' ')

      return [line.slice(0, at), JSON.parse(line.slice(at + 1))]
    })
    const view = Object.fromEntries(fields)
    assert.equal(fields.filter(([key]) => key === 'command').length, 1)
    assert.equal(view.session, agent.name)
    const { command, description, timeout, run_in_background, ...extra } = input
    assert.equal(view.command, command)
    assert.equal(view.description, description)
    assert.equal(view.timeout, timeout)
    assert.equal(view.run_in_background, run_in_background)
    assert.deepEqual(view.options ?? {}, extra)
    assert.doesNotMatch(body, /\u202e|\r|\t/)
    assert.equal(await answer(queue, ticket, 'decline'), resultCodes.declined)
    assert.equal((await job).hookSpecificOutput.decision.behavior, 'deny')
    assert.equal(await answer(queue, ticket, 'bash'), resultCodes.expired)
  }

  assert.equal(notify.mock.callCount(), 0)
  const logs = JSON.stringify(console.error.mock.calls.map(call => call.arguments))
  assert.doesNotMatch(logs + JSON.stringify(queue.reports()), /scratchpad|draft2|private-value|glab api|forged/)
})

test('only valid Claude events reach Bridge and Codex restrictions stay separate', async t => {
  const { queue, agents: [agent], signal } = setup(t)

  for (const input of [null, [], {}, { command: 1 }, { command: ' ' }, { command: 'ok', timeout: 0 },
    { command: 'ok', run_in_background: 'yes' }, { command: 'ok', description: {} }]) {
    assert.equal(await bashPermission(permission(agent, input), assert.fail, signal), undefined)
    assert.equal((await queue.bash(agent, input, signal)).status, 'invalid_input')
  }

  for (const command of [discussionCommand, 'printf ok --data test', 'X=value printf ok', 'echo token',
    'printf 🐟', 'printf ' + 'x'.repeat(48), 'printf ok -H "X: y"', 'cat .env']) {
    assert.equal(bashInput({ command }), true)
    assert.equal(codexInput({ command, workdir: '/demo', description: 'Check' }), false)
  }

  const event = permission(agent, { command: 'printf ok' })
  assert.equal(await bashPermission({ ...event, tool_name: 'Read' }, assert.fail, signal), undefined)
  assert.equal(await bashPermission({ ...event, hook_event_name: 'PreToolUse' }, assert.fail, signal), undefined)
  assert.equal(await bashPermission(event, assert.fail, AbortSignal.abort()), undefined)
  assert.equal(queue.summary().count, 0)
})

test('a subagent is identified on ADV and cannot inherit the parent relay thread', async t => {
  const { queue, agents: [agent], signal } = setup(t)
  queue.summary(0x50000000)
  const input = { command: 'printf ok' }
  const event = { ...permission(agent, input), agent_id: 'child' }
  const job = bashPermission(event, request => {
    assert.equal(request.op, 'bash_agent')

    return queue.bash(agent, request.input, signal, request.agentId)
  }, signal)
  await flush()
  const [item] = queue.list(true)
  const { body, ticket } = await preview(queue, item.id)
  assert.ok(body.split('\n').includes('agentId "child"'))
  assert.equal(await answer(queue, ticket, 'decline'), resultCodes.declined)
  assert.equal((await job).hookSpecificOutput.decision.behavior, 'deny')
})

test('long Claude commands reach ADV in full or stay on Mac without granting permission', async t => {
  const { queue, agents: [agent], signal, notify } = setup(t)
  queue.summary(0x50000000)
  const call = request => queue.bash(agent, request.input, signal)
  const command = 'printf "sample line"\n'.repeat(400)
  const event = permission(agent, { command })
  assert.equal(codexInput({ command, workdir: '/demo', description: 'Example' }), false)
  const job = bashPermission(event, call, signal)
  await flush()
  const [item] = queue.list(true)
  assert.ok(item)
  const { body, ticket } = await preview(queue, item.id)
  assert.ok(body.split('\n').includes('command ' + JSON.stringify(command)))
  assert.equal(await answer(queue, ticket, 'bash'), resultCodes.approved)
  assert.deepEqual((await job).hookSpecificOutput.decision, { behavior: 'allow' })
  assert.equal(await answer(queue, ticket, 'bash'), resultCodes.expired)

  const escaped = permission(agent, { command: '"'.repeat(6500) })
  assert.equal(await bashPermission(escaped, call, signal), undefined)
  assert.equal(await bashPermission(permission(agent, { command: 'a '.repeat(6100) }), call, signal), undefined)
  assert.equal(queue.summary().count, 0)
  assert.equal(notify.mock.callCount(), 2)
  assert.deepEqual(queue.list(), [])
  const logs = JSON.stringify(console.error.mock.calls.map(call => call.arguments))
  assert.match(logs, /route.*adv_preview_too_large/)
  assert.doesNotMatch(logs, /sample line/)
})

function previewPart(queue, ticket, index) {
  const request = Buffer.alloc(19)
  request[0] = 35
  ticket.copy(request, 1)
  request.writeUInt16LE(index, 17)

  return deviceApproval(queue, request)
}

test('paged Bash preserves the full escaped command with one ticket and a fixed deadline', async t => {
  const { queue, agents: [agent], signal, notify } = setup(t)
  const beat = () => queue.summary(0x50000000, true, true, true)
  beat()
  const command = 'printf "🐟"\n'.repeat(5500)
  const description = 'argument '.repeat(2100)
  const job = queue.bash(agent, { command, description }, signal)
  await flush()
  const list = await deviceApproval(queue, Buffer.from([20, 7]))
  assert.equal(list[3], 1)
  const id = queue.list(true)[0].id
  const first = await preview(queue, id)
  assert.equal(first.action, 0x88)
  const { ticket } = first
  const count = Buffer.from(first.body, 'latin1').readUInt16LE(2)
  assert.ok(count > 10)
  const parts = []
  const highlights = []

  for (let i = 0; i < count; i++) {
    t.mock.timers.tick(1000)
    beat()
    const frame = await previewPart(queue, ticket, i)
    assert.equal(frame[3], 0x88)
    assert.ok(frame.length <= 21 + 12032)
    assert.equal(frame.length, frame.readUInt16LE(1))
    assert.deepEqual(frame.subarray(4, 20), ticket)
    assert.equal(frame[20], 119 - i)
    assert.equal(frame.readUInt16LE(21), i)
    assert.equal(frame.readUInt16LE(23), count)
    const text = frame.subarray(29).toString('latin1')
    parts.push(text)
    highlights.push(text.slice(frame.readUInt16LE(25), frame.readUInt16LE(27)))
  }

  const lines = parts.join('').split('\n')
  const line = lines.find(row => row.startsWith('command '))
  assert.equal(highlights.join(''), line)
  assert.equal(JSON.parse(line.slice(8)), command)
  assert.equal(JSON.parse(lines.find(row => row.startsWith('description ')).slice(12)), description)
  assert.equal((await previewPart(queue, ticket, count))[3], 0)
  assert.equal((await previewPart(queue, Buffer.alloc(16), 0))[3], 0)
  const reopened = await preview(queue, id)
  assert.notDeepEqual(reopened.ticket, ticket)
  assert.equal((await previewPart(queue, ticket, 1))[3], 0)
  assert.equal(await answer(queue, ticket, 'bash'), resultCodes.expired)
  assert.equal(await answer(queue, reopened.ticket, 'bash'), resultCodes.approved)
  assert.equal((await job).status, 'approved')
  assert.equal((await previewPart(queue, reopened.ticket, 0))[3], 0)
  assert.equal(notify.mock.callCount(), 0)
})

test('only oversized Bash previews use paging and a firmware downgrade revokes the ticket', async t => {
  const { queue, agents: [agent], signal } = setup(t)
  queue.summary(0x50000000, true, true, true)
  const short = queue.bash(agent, { command: 'printf ok' }, signal)
  await flush()
  const basic = await preview(queue, queue.list(true)[0].id)
  assert.equal(basic.action, 8)
  assert.equal((await previewPart(queue, basic.ticket, 0))[3], 0)
  assert.equal(await answer(queue, basic.ticket, 'decline'), resultCodes.declined)
  assert.equal((await short).status, 'declined')
  const long = queue.bash(agent, { command: 'a'.repeat(12032) }, signal)
  await flush()
  const big = await preview(queue, queue.list(true)[0].id)
  assert.equal(big.action, 0x88)
  queue.summary(0x50000000, true, true)
  assert.equal((await long).status, 'fallback')
  assert.equal((await previewPart(queue, big.ticket, 1))[3], 0)
  assert.equal(await answer(queue, big.ticket, 'bash'), resultCodes.expired)
})

test('a native tool requires a fresh human decision and cannot replace Bash, questions or explicit approvals', async t => {
  const { queue, agents: [agent], submit, signal } = setup(t)
  const event = { ...permission(agent, { file_path: 'example' }), tool_name: 'Read',
    permission_suggestions: [{ type: 'setMode' }] }

  for (const change of [{ tool_name: 'Bash' }, { tool_name: 'AskUserQuestion' }, { tool_name: 'ExitPlanMode' },
    { tool_name: 'Write\nother' }, { hook_event_name: 'PreToolUse' }, { tool_input: [] }, { agent_id: '' },
    { tool_input: null }, { mcp_server: 'invalid' }]) {
    assert.equal(await toolPermission({ ...event, ...change }, assert.fail, signal), undefined)
  }

  const id = randomUUID()

  for (const result of [{ status: 'approved', action: 'tool' }, { id, status: 'approved', action: 'bash' },
    { id, status: 'approved', action: 'post' },
    ...['expired', 'cancelled', 'fallback', 'stale', 'approved_on_adv'].map(status => ({ id, status, action: 'tool' }))]) {
    assert.equal(await toolPermission(event, async () => result, signal), undefined)
  }

  const proposal = { action: 'tool', toolName: 'Read', input: event.tool_input }
  assert.equal((await submit(agent, proposal)).status, 'invalid')
  assert.equal((await queue.tool(agent, { ...proposal, toolName: 'Bash' }, signal)).status, 'invalid_input')
  const cancel = new AbortController()
  const result = await toolPermission(event, async () => {
    cancel.abort()

    return { id, status: 'approved', action: 'tool' }
  }, cancel.signal)
  assert.equal(result, undefined)
  assert.equal(queue.summary().count, 0)
})

test('a post decision grants nothing to a subsequent native MCP permission', async t => {
  const { queue, agents: [agent], signal, submit } = setup(t, { git: async () => ({}) })
  queue.summary(0x50000000, true, true, true, true)
  const post = submit(agent, { action: 'post', target: 'Example', text: 'Draft' })
  await flush()
  const [first] = queue.list(true)
  const original = await preview(queue, first.id)
  assert.equal(await answer(queue, original.ticket, 'post'), resultCodes.approved)
  assert.equal((await post).status, 'approved')
  const event = { ...permission(agent, { body: 'Draft' }), tool_name: 'mcp__example__post' }
  const job = toolPermission(event, request => queue.tool(agent, request, signal), signal)
  await flush()
  const [second] = queue.list(true)
  assert.notEqual(first.id, second.id)
  const next = await preview(queue, second.id)
  assert.equal(await answer(queue, original.ticket, 'tool'), resultCodes.expired)
  assert.equal(await answer(queue, next.ticket, 'decline'), resultCodes.declined)
  assert.equal((await job).hookSpecificOutput.decision.behavior, 'deny')
})

test('only an approved ExitPlanMode echoes the reviewed plan and its original options', async t => {
  const { queue, agents: [agent], signal } = setup(t)
  const plan = { plan: 'Review\nStep 1', planFilePath: '/demo/plan', allowedPrompts: [{ tool: 'Bash', prompt: 'test' }] }
  const call = request => queue.tool(agent, request, signal)
  queue.summary(0x50000000, true, true, true, true)

  for (const word of ['decline', 'tool']) {
    const event = { ...permission(agent, structuredClone(plan)), tool_name: 'ExitPlanMode',
      permission_suggestions: [{ type: 'setMode' }] }
    const job = toolPermission(event, call, signal)
    event.tool_input.plan = 'changed'
    await flush()
    const [{ id }] = queue.list(true)
    const { body, ticket, action } = await preview(queue, id)
    assert.equal(action, 12)
    assert.deepEqual(JSON.parse(body.split('\ninput ')[1]), plan)
    assert.equal(await answer(queue, ticket, word), word === 'tool' ? resultCodes.approved : resultCodes.declined)
    const { hookSpecificOutput: output } = await job
    assert.equal(output.hookEventName, 'PermissionRequest')

    if (word === 'tool') {
      assert.deepEqual(output.decision, { behavior: 'allow', updatedInput: plan })
    } else {
      assert.equal(output.decision.behavior, 'deny')
      assert.equal(output.decision.updatedInput, undefined)
    }
  }
})

test('v8 delivers a complete paged native tool snapshot privately with a single ticket', async t => {
  const { queue, agents: [agent], signal, notify } = setup(t, { git: assert.fail })
  queue.summary(0x50000000, true, true, true, true)
  const input = { command: 'tool "other"\ncommand "other"', content: 'private-value 🐟\n'.repeat(1800),
    options: { action: 'commit', title: '\u202e', values: [null, false, 0] } }
  const event = { ...permission(agent, input), tool_name: 'mcp__example__write',
    agent_id: 'child', mcp_server: { name: 'example', source: 'user' } }
  const job = toolPermission(event, request => {
    assert.equal(request.op, 'tool')
    assert.equal(request.sessionId, agent.sessionId)
    assert.equal(request.cwd, agent.cwd)

    return queue.tool(agent, request, signal)
  }, signal)
  await flush()
  assert.equal((await deviceApproval(queue, Buffer.from([20, 7])))[3], 0)
  const list = await deviceApproval(queue, Buffer.from([20, 8]))
  assert.equal(list[3], 1)
  assert.equal(list[20], 12)
  const [{ id }] = queue.list(true)
  assert.deepEqual(queue.list(false, id, randomUUID()), [])
  const { action, ticket, body } = await preview(queue, id)
  assert.equal(action, 0x8c)
  const count = Buffer.from(body, 'latin1').readUInt16LE(2)
  assert.ok(count > 2)
  let all = ''
  let highlight = ''

  for (let index = 0; index < count; index++) {
    const frame = await previewPart(queue, ticket, index)
    assert.equal(frame[3], 0x8c)
    assert.deepEqual(frame.subarray(4, 20), ticket)
    assert.equal(frame.readUInt16LE(21), index)
    const chunk = frame.subarray(29).toString('latin1')
    all += chunk
    highlight += chunk.slice(frame.readUInt16LE(25), frame.readUInt16LE(27))
  }

  assert.equal(highlight, 'tool "mcp__example__write"')
  assert.match(all, /\nagentId "child"\n/)
  assert.deepEqual(JSON.parse(all.split('\nmcpServer ')[1].split('\n')[0]), event.mcp_server)
  assert.deepEqual(JSON.parse(all.split('\ninput ')[1]), input)
  assert.equal(await answer(queue, ticket, 'tool'), resultCodes.approved)
  assert.deepEqual((await job).hookSpecificOutput.decision, { behavior: 'allow' })
  assert.equal(await answer(queue, ticket, 'tool'), resultCodes.expired)
  assert.equal((await previewPart(queue, ticket, 0))[3], 0)
  assert.equal((await deviceApproval(queue, Buffer.from([31, 2])))[3], 0)
  assert.equal((await deviceApproval(queue, Buffer.from([31, 3])))[4], 12)
  assert.equal(notify.mock.callCount(), 0)
  assert.doesNotMatch(JSON.stringify([queue.reports(), console.error.mock.calls]), /private-value|example__write/)
})

test('native tools require a compatible ADV or a verified origin and reject a replaced session', async t => {
  const { queue, agents: [agent], signal } = setup(t)
  const request = { toolName: 'Edit', input: { file_path: 'private-value', old_string: 'a', new_string: 'b' } }
  queue.summary(0x50000000, true, true, true)
  assert.equal((await queue.tool(agent, request, signal)).status, 'fallback')
  assert.deepEqual(queue.list(false), [])
  queue.summary(0x50000000, true, true, true, true)
  const job = queue.tool(agent, request, signal)
  await flush()
  const [{ id }] = queue.list(true)
  const { ticket } = await preview(queue, id)
  agent.startedAt++
  assert.equal(await answer(queue, ticket, 'tool'), resultCodes.stale)
  assert.equal((await job).reason, 'session_changed')
})

test('only the original thread can review a native tool after a downgrade, without exposing arguments', async t => {
  const thread = randomUUID()
  const notify = t.mock.fn((available, request, setRoute) => setRoute(true, thread))
  const verifyOrigin = t.mock.fn(async (request, id) => id === thread)
  const { queue, agents: [agent], signal } = setup(t, { notify, verifyOrigin })
  const request = { toolName: 'mcp__example__update', input: { body: 'private-value\n\u202e' },
    mcpServer: { name: 'private-source', source: 'user' } }
  assert.equal(supportsReview({ threadId: thread, bashReview: 2 }, 'tool'), false)
  assert.equal(supportsReview({ toolReview: 1 }, 'tool'), false)
  assert.equal(supportsReview({ threadId: thread, toolReview: 1 }, 'tool'), true)
  queue.summary(0x50000000, true, true, true, true)
  const job = queue.tool(agent, request, signal)
  await flush()
  const [{ id }] = queue.list(true)
  const { ticket } = await preview(queue, id)
  assert.deepEqual(queue.list(false, id, thread), [])
  queue.summary(0x50000000, true, true, true)
  await flush()
  assert.equal(await answer(queue, ticket, 'tool'), resultCodes.expired)
  assert.equal(notify.mock.callCount(), 1)
  assert.deepEqual(queue.list(false), [])
  assert.deepEqual(queue.list(false, id, randomUUID()), [])
  assert.equal(await queue.review(id, assert.fail, signal, randomUUID()), 'unavailable')
  const [view] = queue.list(false, id, thread)
  const scope = pendingProposal(view)
  assert.equal(scope.toolName, request.toolName)
  assert.equal(scope.privatePreview, true)
  assert.doesNotMatch(JSON.stringify([scope, queue.list(false, undefined, thread)]), /private-value|private-source/)
  const status = await queue.review(id, async form => {
    const lines = toolDetails(form)
    assert.match(lines[1], /private-source/)
    assert.deepEqual(JSON.parse(lines.at(-1)), request.input)
    assert.doesNotMatch(lines.at(-1), /[\n\u202e]/)

    return { action: 'accept', content: { confirmation: 'tool' } }
  }, signal, thread)
  assert.equal(status, 'approved')
  assert.equal(verifyOrigin.mock.callCount(), 2)
  assert.equal((await job).status, 'approved')
  assert.doesNotMatch(JSON.stringify(console.error.mock.calls), /private-value|private-source/)
})

test('a native tool must match the actual call and the same peer turn through the final decision', async t => {
  const thread = randomUUID()
  const messageId = randomUUID()
  const proposal = { toolName: 'Write', input: { file_path: '/demo/report', content: 'private-value' } }
  const call = { type: 'tool_use', name: proposal.toolName, input: structuredClone(proposal.input) }
  const peer = { type: 'user', uuid: messageId, origin: { kind: 'peer' } }
  const last = { type: 'assistant', parentUuid: messageId, uuid: randomUUID(), message: { content: [call] } }
  const matches = request => matchesTurn([peer, last].map(row =>
    JSON.stringify({ ...row, sessionId: request.source.sessionId, timestamp: new Date(request.created).toISOString() })
  ).join('\n'), messageId, request)
  const { queue, agents: [agent], signal } = setup(t, {
    notify: (available, request, setRoute) => setRoute(matches(request), thread),
    verifyOrigin: matches
  })
  assert.equal((await queue.tool(agent, { ...proposal, toolName: 'Read' }, signal)).status, 'fallback')
  assert.equal((await queue.tool(agent, { ...proposal, agentId: 'other' }, signal)).status, 'fallback')
  const job = queue.tool(agent, proposal, signal)
  await flush()
  const [{ id }] = queue.list(false, undefined, thread)
  const status = await queue.review(id, async () => {
    call.input.content = 'changed'

    return { action: 'accept', content: { confirmation: 'tool' } }
  }, signal, thread)
  assert.equal(status, 'stale')
  assert.equal((await job).reason, 'session_changed')
})

test('live permissions reach only the relay thread while Claude is buffering the tool call', async t => {
  const thread = randomUUID()
  const promptId = randomUUID()
  const peer = { type: 'user', uuid: randomUUID(), origin: { kind: 'peer' }, promptId, turnPromptId: promptId }
  const rows = [peer]
  const matches = request => matchesTurn(rows.map(row =>
    JSON.stringify({ sessionId: agent.sessionId, ...row })).join('\n'), peer.uuid, request)
  const verifyOrigin = t.mock.fn(async (request, id) => id === thread && matches(request))
  const { queue, agents: [agent], signal } = setup(t, {
    notify: (available, request, setRoute) => setRoute(matches(request), thread), verifyOrigin
  })
  const call = request => {
    const source = permissionSource(agent.pid, request, signal)

    return request.op === 'bash' ? queue.bash(source, request.input, signal) : queue.tool(source, request, signal)
  }
  const event = { ...permission(agent, { file_path: '/demo/private-value', limit: 1 }),
    tool_name: 'Read', prompt_id: promptId }
  const read = toolPermission(event, call, signal)
  await flush()
  const [first] = queue.list(false, undefined, thread)
  assert.equal(first.action, 'tool')
  assert.deepEqual(queue.list(false, first.id, randomUUID()), [])
  const [view] = queue.list(false, first.id, thread)
  assert.doesNotMatch(JSON.stringify([view, pendingProposal(view)]), new RegExp(promptId))
  assert.equal(await queue.review(first.id, async form => {
    assert.deepEqual(form.input, event.tool_input)

    return { action: 'accept', content: { confirmation: 'tool' } }
  }, signal, thread), 'approved')
  assert.equal((await read).hookSpecificOutput.decision.behavior, 'allow')
  assert.equal(await queue.review(first.id, assert.fail, signal, thread), 'unavailable')

  const previous = { type: 'assistant', uuid: randomUUID(), parentUuid: peer.uuid,
    message: { content: [{ type: 'tool_use', id: 'prior', name: 'mcp__agentdeck_approvals__request',
      input: { action: 'post' } }] } }
  const result = { type: 'user', uuid: randomUUID(), parentUuid: previous.uuid,
    message: { content: [{ type: 'tool_result', tool_use_id: 'prior' }] } }
  rows.push(previous, result)
  const bash = bashPermission({ ...permission(agent, { command: jsonCommand }), prompt_id: promptId }, call, signal)
  await flush()
  const [second] = queue.list(false, undefined, thread)
  assert.equal(second.action, 'bash')
  assert.notEqual(second.id, first.id)
  assert.equal(await queue.review(second.id, async form => {
    assert.equal(form.input.command, jsonCommand)

    return { action: 'decline' }
  }, signal, thread), 'declined')
  assert.equal((await bash).hookSpecificOutput.decision.behavior, 'deny')
  assert.deepEqual(queue.list(false, undefined, thread), [])
  assert.doesNotMatch(JSON.stringify(console.error.mock.calls), new RegExp(promptId + '|private-value|glab api'))
})

test('delayed transcript requires an exact live invocation, peer prompt and uninterrupted parent chain', t => {
  t.mock.method(console, 'error', () => {})
  const sessionId = randomUUID()
  const promptId = randomUUID()
  const peer = { type: 'user', uuid: randomUUID(), origin: { kind: 'peer' }, promptId }
  const controller = new AbortController()
  const input = { file_path: '/demo/example' }
  const hook = { op: 'tool', sessionId, cwd: '/demo', promptId, toolName: 'Read', input }
  const binding = changes => permissionSource(10, { ...hook, ...changes }, controller.signal)
  const proposal = { action: 'tool', toolName: 'Read', input }
  const created = Date.now()
  const match = (source, rows, action = proposal) => matchesTurn(rows.map(row =>
    JSON.stringify({ sessionId, ...row })).join('\n'), peer.uuid, { source, proposal: action, created })

  for (const change of [{ promptId: undefined }, { promptId: randomUUID() }, { promptId: 'invalid' },
    { agentId: 'child' }, { toolName: 'Write' }, { input: { ...input, limit: 1 } }, { mcpServer: {} }]) {
    assert.equal(match(binding(change), [peer]), false)
  }

  const source = binding()
  const use = { type: 'tool_use', id: 'read', name: 'Read', input }
  const last = { type: 'assistant', uuid: randomUUID(), parentUuid: peer.uuid,
    timestamp: new Date(created).toISOString(), message: { content: [use] } }

  for (const rows of [[{ ...peer, origin: { kind: 'human' } }], [{ ...peer, turnPromptId: randomUUID() }],
    [peer, peer], [peer, { ...peer, uuid: randomUUID() }, last], [peer, { ...last, parentUuid: randomUUID() }],
    [peer, { ...last, subtype: 'compact_boundary' }], [peer, { ...last, timestamp: 'invalid' }],
    [peer, { ...last, message: { content: [{ ...use, input: {} }] } }],
    [peer, last, { ...last, uuid: randomUUID(), parentUuid: last.uuid, message: { content: [] } }]]) {
    assert.equal(match(binding(), rows), false)
  }

  assert.equal(match({ ...source, pid: 11 }, [peer]), false)
  assert.equal(match({ ...source, cwd: '/another' }, [peer]), false)
  assert.equal(match(source, [peer], { action: 'post' }), false)
  assert.equal(match(source, [peer]), true)
  assert.equal(match(source, [peer, last]), true)
  assert.equal(match(source, [peer]), false)
  assert.equal(match(source, [peer, { ...last, uuid: randomUUID() }]), false)
  assert.equal(match(binding({ promptId: undefined }), [peer, last]), true)
  controller.abort()
  assert.equal(match(source, [peer, last]), false)
  assert.equal(match(binding(), [peer]), false)
  assert.doesNotMatch(JSON.stringify(console.error.mock.calls), new RegExp(promptId + '|/demo/example'))
})

test('a delayed tool stays on ADV until handoff and a new prompt invalidates its Desktop form', async t => {
  const thread = randomUUID()
  const peer = { type: 'user', uuid: randomUUID(), origin: { kind: 'peer' }, promptId: randomUUID() }
  const matches = request => matchesTurn(JSON.stringify({ ...peer, sessionId: agent.sessionId }), peer.uuid, request)
  const notify = t.mock.fn((available, request, setRoute) => setRoute(matches(request), thread))
  const { queue, agents: [agent], signal } = setup(t, { notify, verifyOrigin: matches })
  const request = { ...agent, op: 'tool', promptId: peer.promptId, toolName: 'Read', input: { file_path: 'example' } }
  queue.summary(0x50000000, true, true, true, true)
  const job = queue.tool(permissionSource(agent.pid, request, signal), request, signal)
  await flush()
  const [{ id }] = queue.list(true)
  const { ticket } = await preview(queue, id)
  assert.deepEqual(queue.list(false, id, thread), [])
  assert.equal(notify.mock.callCount(), 0)
  queue.summary(0x50000000, true, true, true)
  await flush()
  assert.equal(await answer(queue, ticket, 'tool'), resultCodes.expired)
  assert.equal(queue.list(false, undefined, thread)[0].id, id)
  assert.equal(notify.mock.callCount(), 1)
  peer.promptId = randomUUID()
  assert.equal(await queue.review(id, assert.fail, signal, thread), 'stale')
  assert.equal((await job).reason, 'session_changed')
})

test('a contradictory tool record arriving during a private form invalidates the answer', async t => {
  const thread = randomUUID()
  const peer = { type: 'user', uuid: randomUUID(), origin: { kind: 'peer' }, promptId: randomUUID() }
  const rows = [peer]
  const matches = request => matchesTurn(rows.map(row =>
    JSON.stringify({ sessionId: agent.sessionId, ...row })).join('\n'), peer.uuid, request)
  const { queue, agents: [agent], signal } = setup(t, {
    notify: (available, request, setRoute) => setRoute(matches(request), thread), verifyOrigin: matches
  })
  const request = { ...agent, op: 'bash', promptId: peer.promptId, input: { command: 'printf original' } }
  const job = queue.bash(permissionSource(agent.pid, request, signal), request.input, signal)
  await flush()
  const [{ id }] = queue.list(false, undefined, thread)
  const status = await queue.review(id, async () => {
    rows.push({ type: 'assistant', uuid: randomUUID(), parentUuid: peer.uuid, timestamp: new Date().toISOString(),
      message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'printf changed' } }] } })

    return { action: 'accept', content: { confirmation: 'bash' } }
  }, signal, thread)
  assert.equal(status, 'stale')
  assert.equal((await job).reason, 'session_changed')
})

test('literal PR prose reaches the device unchanged and still needs a Bash decision', async t => {
  const { queue, agents: [agent], signal } = setup(t)
  queue.summary(0x50000000)
  const lines = [
    '- **Accounts**: each service uses its password and only its own data',
    '- **Passwords**: the files have a new owner. The setting \x60APP_PASSWORD_FILE\x60 gives the worker its password from a file',
    'There is no new password and no configuration change',
    '- Update permissions on the two password files',
    '- Tokens through \x60cli\x60 and support for new clients'
  ]
  const prefix = 'gh pr create --title "Demo" --body-file - '
  const wrap = body => prefix + "<<'BODY'\n" + body + '\nBODY\necho done'

  for (const line of lines) {
    assert.equal(bashInput({ command: wrap(line) }), true)
  }

  const command = wrap(lines.join('\n\n'))
  const call = request => queue.bash(agent, request.input, signal)
  const job = bashPermission(permission(agent, { command }), call, signal)
  await flush()
  const [item] = queue.list(true)
  assert.ok(item)
  const { ticket, body } = await preview(queue, item.id)
  assert.ok(body.split('\n').includes('command ' + JSON.stringify(command)))
  assert.equal(await answer(queue, ticket, 'decline'), resultCodes.declined)
  assert.equal((await job).hookSpecificOutput.decision.behavior, 'deny')
  assert.equal(queue.summary().count, 0)
})

test('private Bash parameters reach the exact Desktop form without returning them to the model', async t => {
  const thread = randomUUID()
  const { queue, agents: [agent], signal } = setup(t, {
    notify: (available, request, setRoute) => setRoute(true, thread),
    verifyOrigin: async () => true
  })
  const input = { command: 'printf "private-value 🐟 \u202e"\n' + 'x'.repeat(15000), description: 'token private-value' }
  const job = queue.bash(agent, input, signal)
  await flush()
  const [{ id }] = queue.list(false, undefined, thread)
  const [view] = queue.list(false, id, thread)
  assert.equal(pendingProposal(view).privatePreview, true)
  assert.doesNotMatch(JSON.stringify(pendingProposal(view)), /private-value|printf|token|xxxx/)
  assert.deepEqual(pendingProposal(merge), merge)
  let shown
  const status = await queue.review(id, async form => {
    shown = bashDetails(form)

    return { action: 'accept', content: { confirmation: 'bash' } }
  }, signal, thread)
  assert.equal(status, 'approved')
  assert.deepEqual(JSON.parse(shown[2]), input)
  assert.doesNotMatch(shown[2], /\u202e|\n/)
  assert.equal((await job).status, 'approved')
  assert.doesNotMatch(JSON.stringify(console.error.mock.calls), /private-value|printf|token/)
})

test('Bash follows only the exact active relay turn, including after a separate MCP decision', () => {
  const source = { sessionId: randomUUID() }
  const messageId = randomUUID()
  const input = { command: 'printf ok', description: 'Example' }
  const request = { source, proposal: { action: 'bash', input }, created: Date.now() }
  const peer = { type: 'user', uuid: messageId, origin: { kind: 'peer' } }
  const result = { type: 'user', uuid: randomUUID(), parentUuid: messageId,
    message: { content: [{ type: 'tool_result' }] } }
  const call = { type: 'tool_use', name: 'Bash', input }
  const last = { type: 'assistant', parentUuid: result.uuid, uuid: randomUUID(),
    timestamp: new Date(request.created).toISOString(), message: { content: [call] } }
  const matches = (...rows) => matchesTurn(rows.map(row => JSON.stringify({ ...source, ...row })).join('\n'),
    messageId, request)
  assert.equal(matches(peer, result, last), true)
  request.proposal.agentId = 'child'
  assert.equal(matches(peer, result, last), false)
  delete request.proposal.agentId
  assert.equal(matches({ ...peer, origin: undefined }, result, last), false)
  assert.equal(matches(peer, { ...result, message: { content: 'Another turn' } }, last), false)
  assert.equal(matches(peer, result, { ...last, isSidechain: true }), false)
  assert.equal(matches(peer, result, { ...last, timestamp: new Date(request.created - 31000).toISOString() }), false)

  for (const change of [{ name: 'mcp__agentdeck_approvals__request' }, { input: { command: 'printf ok' } },
    { input: { ...input, command: 'printf other' } }]) {
    assert.equal(matches(peer, result, { ...last, message: { content: [{ ...call, ...change }] } }), false)
  }
})

test('only the paired Desktop thread can see and decide a Bash request without ADV', async t => {
  const thread = randomUUID()
  const other = randomUUID()
  const notify = t.mock.fn((available, request, setRoute) => setRoute(true, thread))
  const verifyOrigin = t.mock.fn(async (request, id) => id === thread)
  const { queue, agents: [agent], signal } = setup(t, { notify, verifyOrigin })
  const input = { command: 'printf ok', timeout: 500, description: 'Check' }
  assert.equal(supportsReview({ threadId: thread }, 'bash'), false)
  assert.equal(supportsReview({ bashReview: true, threadId: thread }, 'bash'), false)
  assert.equal(supportsReview({ bashReview: 2 }, 'bash'), false)
  assert.equal(supportsReview({ bashReview: 2, threadId: thread }, 'bash'), true)
  const job = bashPermission(permission(agent, input), r => queue.bash(agent, r.input, signal), signal)
  await flush()
  const [{ id, expires }] = queue.list(false, undefined, thread)
  assert.equal(expires - Date.now(), 900_000)
  assert.deepEqual(queue.list(true), [])

  for (const caller of [undefined, other]) {
    assert.deepEqual(queue.list(false, undefined, caller), [])
    assert.deepEqual(queue.list(false, id, caller), [])
    assert.equal(await queue.review(id, assert.fail, signal, caller), 'unavailable')
  }

  assert.deepEqual(queue.list(false, id, thread)[0].input, input)
  assert.equal(await queue.review(id, async view => {
    assert.deepEqual(view.input, input)
    t.mock.timers.tick(899_999)

    return { action: 'accept', content: { confirmation: 'Bash' } }
  }, signal, thread), 'approved')
  assert.equal((await job).hookSpecificOutput.decision.behavior, 'allow')
  assert.equal(verifyOrigin.mock.callCount(), 2)
  assert.equal(notify.mock.callCount(), 1)
  assert.equal(await queue.review(id, assert.fail, signal, thread), 'unavailable')
})

test('a late native tool response cannot extend the Mac deadline or authorize a call', async t => {
  const thread = randomUUID()
  const { queue, agents: [agent], signal } = setup(t, {
    notify: (available, request, setRoute) => setRoute(true, thread),
    verifyOrigin: async () => true
  })
  const job = queue.tool(agent, { toolName: 'Read', input: { file_path: 'example' } }, signal)
  await flush()
  const [{ id, expires }] = queue.list(false, undefined, thread)
  assert.equal(expires - Date.now(), 900_000)
  t.mock.timers.tick(899_999)
  const reply = Promise.withResolvers()
  const review = queue.review(id, () => reply.promise, signal, thread)
  await flush()
  t.mock.timers.tick(1)
  reply.resolve({ action: 'accept', content: { confirmation: 'tool' } })
  assert.equal(await review, 'expired')
  assert.equal((await job).status, 'expired')
  assert.equal(await queue.review(id, assert.fail, signal, thread), 'unavailable')
})

test('losing ADV hands Bash to its origin once and invalidates the device ticket', async t => {
  const thread = randomUUID()
  const notify = t.mock.fn((available, request, setRoute) => setRoute(true, thread))
  const { queue, agents: [agent], signal } = setup(t, { notify, verifyOrigin: async () => true })
  queue.summary(0x50000000)
  const job = queue.bash(agent, { command: 'printf ok' }, signal)
  await flush()
  const [{ id }] = queue.list(true)
  const { ticket } = await preview(queue, id)
  assert.equal(notify.mock.callCount(), 0)
  assert.deepEqual(queue.list(false, id, thread), [])
  t.mock.timers.tick(10001)
  await flush()
  assert.equal(queue.summary(0x50000000).count, 0)
  assert.equal(await answer(queue, ticket, 'bash'), resultCodes.expired)
  assert.equal(notify.mock.callCount(), 1)
  assert.equal(queue.list(false, id, thread)[0].expires - Date.now(), 109999)
  assert.equal(await queue.review(id, async () => ({ action: 'decline' }), signal, thread), 'declined')
  assert.equal((await job).status, 'declined')
})

function relayCase(t, sessionId = randomUUID()) {
  const log = t.mock.method(console, 'error', () => {})
  const proposal = { action: 'push', target: 'origin' }
  const created = Date.now()
  const source = { sessionId }
  const mcp = 'mcp__agentdeck_approvals__request'
  const rows = []
  let promptId

  function append(type, fields) {
    const row = { type, sessionId, uuid: randomUUID(), parentUuid: rows.at(-1)?.uuid, ...fields }
    rows.push(row)

    return row
  }

  function prompt(origin, turnOrigin, fields) {
    promptId = randomUUID()

    return append('user', {
      origin, turnOrigin, promptId, turnPromptId: promptId, promptSource: 'system', ...fields
    })
  }

  const peer = prompt({ kind: 'peer', verifiedPeerPid: 12 }, 'peer', { isMeta: true })

  function tool(name, input, result, content = '', id = randomUUID()) {
    const call = { type: 'tool_use', name, input, id }
    const owner = append('assistant', { message: { content: [call] } })

    return append('user', {
      promptId, sourceToolAssistantUUID: owner.uuid, toolUseResult: result,
      message: { content: [{ type: 'tool_result', tool_use_id: id, content }] }
    })
  }

  function notify(task, toolId) {
    const origin = { kind: 'task-notification', producer: 'session-task' }
    let detail = ''

    if (toolId) {
      detail = '<tool-use-id>' + toolId + '</tool-use-id><output-file>example</output-file>'
    } else {
      origin.mcpTask = { description: 'agentdeck_approvals/request' }
    }

    const content = '<task-notification><task-id>' + task + '</task-id>' + detail +
      '<status>completed</status><result>private-value</result></task-notification>'

    return prompt(origin, 'task_notification', { rowSource: 'recorded', message: { content } })
  }

  function background() {
    const text = 'MCP tool "agentdeck_approvals/request" is still running after 120s. ' +
      'It was moved to the background as task example and keeps running. Use TaskStop with task_id "example"'
    const content = [{ type: 'text', text }]

    return tool(mcp, { action: 'commit', text: 'example' }, content, content)
  }

  function handback(task) {
    return prompt({
      kind: 'peer', handback: true, senderTaskId: task, from: task, handbackToolUseId: 'toolu_' + randomUUID()
    }, 'peer', { isMeta: true })
  }

  function compact() {
    const tailUuid = rows.at(-1).uuid
    const anchorUuid = randomUUID()
    const turnOrigin = rows.findLast(r => r.turnOrigin).turnOrigin
    const boundary = append('system', {
      subtype: 'compact_boundary', parentUuid: null, logicalParentUuid: tailUuid,
      compactMetadata: { trigger: 'auto', preservedSegment: { tailUuid, anchorUuid } }
    })
    append('attachment', {})
    const summary = append('user', {
      uuid: anchorUuid, promptId, turnPromptId: promptId, turnOrigin,
      isCompactSummary: true, isVisibleInTranscriptOnly: true
    })

    return { boundary, summary }
  }

  function check(input = proposal, request = proposal, name = mcp, extra = {}) {
    const call = { type: 'tool_use', input, name, id: randomUUID() }
    const last = {
      type: 'assistant', sessionId, uuid: randomUUID(), parentUuid: rows.at(-1).uuid,
      timestamp: new Date(created).toISOString(), message: { content: [call] }, ...extra
    }
    const data = [...rows, last].map(row => JSON.stringify(row)).join('\n')

    return matchesTurn(data, peer.uuid, { source, proposal: request, created })
  }

  return { rows, peer, check, tool, background, handback, notify, compact, log }
}

test('a background MCP completion routes a separate live Bash review to the original chat without ADV', async t => {
  const thread = randomUUID()
  const matches = request => matchesTurn(rows.map(row => JSON.stringify(row)).join('\n'), peer.uuid, request)
  const notify = t.mock.fn((available, request, setRoute) => setRoute(matches(request), thread))
  const verifyOrigin = t.mock.fn(async (request, id) => id === thread && matches(request))
  const { queue, agents: [agent], signal } = setup(t, { notify, verifyOrigin })
  const { peer, rows, background, notify: complete } = relayCase(t, agent.sessionId)
  background()
  const notice = complete('example')
  const input = { command: 'printf private-value' }
  const event = { ...permission(agent, input), prompt_id: notice.promptId }
  const job = bashPermission(event, request =>
    queue.bash(permissionSource(agent.pid, request, signal), request.input, signal), signal)
  await flush()
  const [item] = queue.list(false, undefined, thread)
  assert.equal(item?.action, 'bash')
  assert.deepEqual(queue.list(), [])
  assert.deepEqual(queue.list(false, item.id, randomUUID()), [])
  assert.equal(verifyOrigin.mock.callCount(), 0)
  rows.push({
    type: 'assistant', sessionId: agent.sessionId, uuid: randomUUID(), parentUuid: notice.uuid,
    timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_use', name: 'Bash', id: 'shell', input }] }
  })
  const ask = t.mock.fn(async view => {
    assert.deepEqual(view.input, input)

    return { action: 'accept', content: { confirmation: 'Bash' } }
  })
  assert.equal(await queue.review(item.id, ask, signal, thread), 'approved')
  assert.equal((await job).hookSpecificOutput.decision.behavior, 'allow')
  assert.equal(verifyOrigin.mock.callCount(), 2)
  assert.equal(notify.mock.callCount(), 1)
  assert.equal(ask.mock.callCount(), 1)
  assert.equal(await queue.review(item.id, assert.fail, signal, thread), 'unavailable')
  assert.doesNotMatch(JSON.stringify(console.error.mock.calls), /private-value/)
})

test('Bash after an MCP task needs the current hook, exact launch, prompt and invocation on every check', t => {
  const { peer, rows, background, notify } = relayCase(t)
  const result = background()
  const notice = notify('example')
  const { sessionId } = peer
  const input = { command: 'printf original' }
  const proposal = { action: 'bash', input }
  const controller = new AbortController()
  const source = (changes = {}) => permissionSource(10, {
    sessionId, op: 'bash', cwd: '/demo', input, promptId: notice.promptId, ...changes
  }, controller.signal)
  const created = Date.now()
  const call = { type: 'tool_use', name: 'Bash', id: 'shell', input }
  const last = { type: 'assistant', sessionId, uuid: randomUUID(), parentUuid: notice.uuid,
    timestamp: new Date(created).toISOString(), message: { content: [call] } }
  const check = (owner, extra = [last]) => matchesTurn([...rows, ...extra].map(row =>
    JSON.stringify(row)).join('\n'), peer.uuid, { source: owner, proposal, created })
  const live = source()
  assert.equal(check(live), true)
  assert.equal(check(live, []), false)
  assert.equal(check(live, [{ ...last, uuid: randomUUID() }]), false)

  for (const change of [{ promptId: undefined }, { promptId: peer.promptId }, { agentId: 'child' },
    { input: { ...input, timeout: 30 } }]) {
    assert.equal(check(source(change)), false)
  }

  assert.equal(check(source(), [{ ...last, parentUuid: peer.uuid }]), false)
  assert.equal(check(source(), [{ ...last, timestamp: new Date(created - 31000).toISOString() }]), false)
  assert.equal(check(source(), [{ ...last, message: { content: [{ ...call, input: {} }] } }]), false)
  result.sourceToolAssistantUUID = randomUUID()
  assert.equal(check(live), false)
  result.sourceToolAssistantUUID = result.parentUuid
  const oldUuid = notice.uuid
  notice.uuid = randomUUID()
  last.parentUuid = notice.uuid
  assert.equal(check(live), false)
  notice.uuid = oldUuid
  last.parentUuid = oldUuid
  assert.equal(check(live), true)
  controller.abort()
  assert.equal(check(live), false)
})

test('other continuations cannot route live Bash even if they can route an explicit proposal', t => {
  const input = { command: 'printf example' }

  for (const kind of ['shell', 'agent', 'compact']) {
    const { peer, tool, handback, compact, notify, check, rows } = relayCase(t)

    if (kind === 'shell') {
      tool('Bash', { run_in_background: true }, { backgroundTaskId: 'local', interrupted: false }, '', 'cmd')
      notify('local', 'cmd')
    } else if (kind === 'agent') {
      tool('Agent', {}, { status: 'async_launched', isAsync: true, agentId: 'child' })
      handback('child')
    } else {
      compact()
    }

    assert.equal(check(), true)
    const source = permissionSource(10, {
      sessionId: peer.sessionId, op: 'bash', cwd: '/demo', input, promptId: rows.at(-1).promptId
    }, new AbortController().signal)
    const data = rows.map(row => JSON.stringify(row)).join('\n')
    assert.equal(matchesTurn(data, peer.uuid, { source, proposal: { action: 'bash', input }, created: Date.now() }), false)
  }
})

test('a completed approval in the background preserves routing only for a fresh exact MCP call', t => {
  const { background, notify, check, log, peer } = relayCase(t)
  const result = background()
  const notice = notify('example')
  assert.equal(check(), true)
  assert.equal(check({ action: 'commit', text: 'example' }), false)
  assert.equal(check(undefined, undefined, undefined, { timestamp: 'invalid' }), false)

  for (const [name, action] of [['Bash', 'bash'], ['Read', 'tool']]) {
    const input = { value: 'private-value' }
    assert.equal(check(input, { action, toolName: name, input }, name), false)
  }

  const output = result.toolUseResult
  result.toolUseResult = []
  assert.equal(check(), false)
  result.toolUseResult = output
  notice.origin.mcpTask.description = 'other'
  assert.equal(check(), false)
  notice.origin.mcpTask.description = 'agentdeck_approvals/request'
  notice.origin.kind = 'human'
  assert.equal(check(), false)
  assert.doesNotMatch(JSON.stringify(log.mock.calls), new RegExp(peer.uuid + '|private-value|TaskStop'))
})

test('a task marker must match an unconsumed launch and cannot skip new input or a different branch', t => {
  const { rows, peer, check, background, notify } = relayCase(t)
  const result = background()
  const notice = notify('example')
  const original = structuredClone(notice)

  for (const change of [{ promptSource: 'human' }, { rowSource: 'other' }, { parentUuid: peer.uuid },
    { turnPromptId: randomUUID() }, { origin: { kind: 'peer' } },
    { message: { content: original.message.content.replace('completed', 'failed') } }]) {
    Object.assign(notice, original, change)
    assert.equal(check(), false)
  }

  Object.assign(notice, original)
  result.sourceToolAssistantUUID = randomUUID()
  assert.equal(check(), false)
  result.sourceToolAssistantUUID = result.parentUuid
  rows.splice(-1, 0, { ...peer, uuid: randomUUID(), origin: { kind: 'human' }, message: { content: 'new' } })
  assert.equal(check(), false)
  rows.splice(-2, 1)
  assert.equal(check(), true)
  notify('example')
  assert.equal(check(), false)
})

test('interleaved local tasks require exact IDs, results and parent calls', t => {
  const { tool, notify, check } = relayCase(t)
  const shell = tool('Bash', { run_in_background: true },
    { backgroundTaskId: 'one', interrupted: false }, '', 'cmd')
  tool('Workflow', {}, { taskId: 'two', taskType: 'local_workflow', status: 'async_launched' }, '', 'flow')
  notify('two', 'flow')
  const notice = notify('one', 'cmd')
  assert.equal(check(), true)
  shell.toolUseResult.interrupted = true
  assert.equal(check(), false)
  shell.toolUseResult.interrupted = false
  notice.message.content = notice.message.content.replace('cmd', 'flow')
  assert.equal(check(), false)
})

test('only a related agent can return once per launch or verified resumption', t => {
  const { check, tool, handback, compact } = relayCase(t)
  const result = tool('Agent', {}, { status: 'async_launched', isAsync: true, agentId: 'child' })
  const first = handback('child')
  assert.equal(check(), true)
  result.toolUseResult.agentId = 'other'
  assert.equal(check(), false)
  result.toolUseResult.agentId = 'child'
  compact()
  const input = { type: 'message', to: 'child', recipient: 'child' }
  const resumed = { success: true, resumedAgentId: 'child', revivedAgentId: 'child' }
  tool('SendMessage', input, resumed)
  tool('SendMessage', input, resumed)
  const second = handback('child')
  assert.equal(check(), true)
  second.origin.handbackToolUseId = first.origin.handbackToolUseId
  assert.equal(check(), false)
  second.origin.handbackToolUseId = 'toolu_other'
  second.origin.from = 'other'
  assert.equal(check(), false)
  second.origin.from = 'child'
  handback('child')
  assert.equal(check(), false)
})

test('auto compaction requires a matching logical tail, anchor and prompt', t => {
  const { compact, check, peer } = relayCase(t)
  const { boundary, summary } = compact()
  assert.equal(check(), true)
  const preserved = boundary.compactMetadata.preservedSegment
  const original = structuredClone(preserved)

  for (const key of ['anchorUuid', 'tailUuid']) {
    preserved[key] = randomUUID()
    assert.equal(check(), false)
    preserved[key] = original[key]
  }

  boundary.compactMetadata.trigger = 'manual'
  assert.equal(check(), false)
  boundary.compactMetadata.trigger = 'auto'
  summary.promptId = randomUUID()
  assert.equal(check(), false)
  summary.promptId = peer.promptId
  boundary.logicalParentUuid = summary.uuid
  assert.equal(check(), false)
})

test('a failed queue command cannot move a verified proposal into the shared list or retry it', async t => {
  const thread = randomUUID()
  const notify = t.mock.fn(async (available, request, setRoute) => {
    setRoute(true, thread, true)
    throw new Error('ambiguous delivery')
  })
  const { submit, agents: [agent], queue, signal } = setup(t, { notify, fitsDevice: () => false })
  const job = submit(agent, merge)
  await flush()
  const [{ id }] = queue.list(false, undefined, thread)
  assert.deepEqual(queue.list(), [])
  assert.deepEqual(queue.list(false, undefined, randomUUID()), [])
  assert.equal(notify.mock.callCount(), 1)
  assert.equal(await queue.review(id, async () => ({ action: 'decline' }), signal, thread), 'declined')
  assert.equal((await job).status, 'declined')
  assert.equal(queue.noticeState(id, thread), 'already_closed')
  assert.equal(notify.mock.callCount(), 1)
})

test('a relay receipt covers long MCP turns without extending the native permission limit', async t => {
  const { background, notify, rows, peer, log } = relayCase(t)
  const { sessionId } = peer
  const threadId = randomUUID()
  const temp = await mkdtempDisposable(join(tmpdir(), 'agentdeck-route-'))
  const previous = process.env.CLAUDE_CONFIG_DIR
  t.after(async () => {
    if (previous === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR
    } else {
      process.env.CLAUDE_CONFIG_DIR = previous
    }

    await temp.remove()
  })
  process.env.CLAUDE_CONFIG_DIR = temp.path
  const folder = join(temp.path, 'projects', '-demo')
  const file = join(folder, sessionId + '.jsonl')
  const source = { sessionId, cwd: '/demo' }
  const proposal = { action: 'test' }
  const created = Date.now()
  const request = { source, proposal, created }
  await mkdir(folder, { recursive: true })
  await writeFile(join(temp.path, 'origin-' + sessionId + '.json'),
    JSON.stringify({ threadId, messageId: peer.uuid, offset: 0 }), { mode: 0o600 })
  background()
  const notice = notify('example')
  rows.push({
    sessionId, type: 'assistant', uuid: randomUUID(), parentUuid: notice.uuid,
    timestamp: new Date(created).toISOString(),
    message: { content: [{ type: 'tool_use', name: 'mcp__agentdeck_approvals__request', input: proposal }] }
  })
  const prefix = JSON.stringify({ padding: 'x'.repeat(8 * 1024 * 1024) }) + '\n'
  await writeFile(file, prefix + rows.map(row => JSON.stringify(row)).join('\n') + '\n')
  assert.equal(await approvalOrigin(temp.path, request), threadId)
  assert.equal(await approvalOrigin(temp.path, { ...request, proposal: { action: 'bash' } }), null)
  assert.equal(log.mock.calls.at(-1).arguments[4], 'transcript_limit')
  await truncate(file, 16 * 1024 * 1024 + 1)
  assert.equal(await approvalOrigin(temp.path, request), null)
  assert.equal(log.mock.calls.at(-1).arguments[4], 'transcript_limit')
})

test('a verified continuation never inherits a second relay, a sidechain or an ambiguous launch', t => {
  const { rows, peer, background, notify, check } = relayCase(t)
  const result = background()
  background()
  const notice = notify('example')
  assert.equal(check(), false)
  rows.splice(3, 2)
  notice.parentUuid = result.uuid
  assert.equal(check(), true)
  result.isSidechain = true
  assert.equal(check(), false)
  result.isSidechain = false
  delete peer.origin.verifiedPeerPid
  assert.equal(check(), false)
  peer.origin.verifiedPeerPid = 12
  rows.push({ ...peer, uuid: randomUUID(), parentUuid: rows.at(-1).uuid })
  assert.equal(check(), false)
})

test('missing and ambiguous sessions stay out of both inboxes with distinct private diagnostics', async t => {
  const { queue, agents, notify, submit } = setup(t)
  const [agent] = agents
  const log = console.error.mock
  const check = async (reason, status = 'session_missing') => {
    assert.deepEqual(await submit(agent, merge), { status })
    assert.equal(log.calls.findLast(call => call.arguments[3] === 'session_detail').arguments[4], reason)
    assert.deepEqual(queue.list(true), [])
    assert.deepEqual(queue.list(), [])
    assert.equal(notify.mock.callCount(), 0)
  }

  agents.push({ ...agent })
  await check('ambiguous_session', 'session_changed')
  agents.pop()
  agents.shift()
  await check('process_missing')
  agents[0].pid = agent.pid
  await check('different_session')
  agents.pop()
  await check('empty_list')
  assert.doesNotMatch(JSON.stringify(log.calls), new RegExp(agent.sessionId + '|/demo|Merge topic'))
})

test('delivery logs follow the original calls across interleaved previews, forms and expiry', async t => {
  const thread = randomUUID()
  const notices = []
  const { agents, queue, signal } = setup(t, {
    notify: (available, request, setRoute, notice) => {
      setRoute(true, thread)
      notices.push(notice)
    },
    verifyOrigin: async () => true
  })
  const first = traceApproval('bridge', () => queue.bash(agents[0], { command: 'echo private-value' }, signal))
  const second = traceApproval('bridge', () =>
    queue.tool(agents[1], { toolName: 'Read', input: { file_path: 'private-path' } }, signal))
  await flush()
  const list = queue.list(false, undefined, thread)
  const a = list.find(item => item.action === 'bash').id
  const b = list.find(item => item.action === 'tool').id
  const log = () => console.error.mock.calls.map(call => call.arguments)
  const trace = action => log().find(row => row[3] === 'delivery_start' && row[4] === action)[2]
  const stages = id => log().filter(row => row[2] === id).map(row => row[3] + '=' + row[4])
  const origin = trace('bash')
  const other = trace('tool')
  assert.notEqual(origin, other)
  t.mock.timers.tick(200)
  traceApproval('bridge', () => queue.opened(a, thread))
  await traceApproval('bridge', () => queue.review(a, async (view, written) => {
    written()
    t.mock.timers.tick(400)

    return { action: 'decline' }
  }, signal, thread))
  assert.equal((await first).status, 'declined')
  assert.deepEqual(stages(origin).filter(s => s.startsWith('delivery=')), [
    'delivery=mac_lookup', 'delivery=direct', 'delivery=preview_sent', 'delivery=review_started',
    'delivery=form_sent', 'delivery=reply_received'
  ])
  assert.ok(stages(origin).includes('delivery_end=declined'))
  assert.equal(log().find(row => row[2] === origin && row[4] === 'form_sent')[5], 200)
  assert.ok(!stages(other).includes('delivery=reply_received'))
  queue.opened(b, thread, new Error('private failure'))
  assert.ok(stages(other).includes('delivery=preview_failed'))
  t.mock.timers.tick(900000)
  assert.equal((await second).status, 'expired')
  assert.ok(stages(other).includes('expired_at=preview_failed'))
  assert.ok(stages(other).includes('delivery_end=expired'))
  assert.equal(notices.length, 2)

  for (const privateValue of [a, b, thread, agents[0].sessionId, agents[1].sessionId, 'private-', 'private failure', '/demo']) {
    assert.ok(!JSON.stringify(log()).includes(privateValue))
  }
})

test('a claimed preview, failed recheck and disconnected form have distinct outcomes', async t => {
  const thread = randomUUID()
  let notice
  const { queue, agents, submit } = setup(t, {
    fitsDevice: () => false,
    notify: (available, request, setRoute, report) => {
      setRoute(true, thread)
      notice = report
    }
  })
  const events = () => console.error.mock.calls.map(({ arguments: row }) => row[3] + '=' + row[4])
  const first = submit(agents[0], merge)
  await flush()
  const [{ id }] = queue.list(false, undefined, thread)
  queue.opened(id, thread)
  notice('skipped')
  const closed = notice
  const client = new AbortController()
  const pending = queue.review(id, (view, written) => {
    written()
    client.abort()

    return new Promise(() => {})
  }, client.signal, thread)
  assert.equal(await pending, 'unavailable')
  assert.ok(events().includes('notice=claimed'))
  assert.ok(events().includes('delivery=form_disconnected'))
  assert.equal(queue.summary().count, 1)
  const next = submit(agents[1], merge)
  await flush()
  notice('recheck_failed')
  assert.ok(events().includes('notice=recheck_failed'))
  t.mock.timers.tick(900000)
  assert.equal((await first).status, 'expired')
  assert.equal((await next).status, 'expired')
  closed('skipped')
  assert.ok(events().includes('expired_at=form_disconnected'))
  assert.ok(events().includes('notice=closed'))
  assert.ok(!events().includes('delivery_end=declined'))
})

test('an origin identified before a skipped notice never becomes a shared request', async t => {
  const thread = randomUUID()
  const notify = t.mock.fn(async (available, request, setRoute) => setRoute(true, thread, true))
  const { submit, agents: [agent], queue } = setup(t, { notify, fitsDevice: () => false })
  const job = submit(agent, merge)
  await flush()
  assert.deepEqual(queue.list(), [])
  const [{ id }] = queue.list(false, undefined, thread)
  t.mock.timers.tick(900_001)
  assert.equal((await job).status, 'expired')
  assert.equal(queue.noticeState(id, thread), 'already_closed')
  assert.equal(notify.mock.callCount(), 1)
})

test('a busy origin can claim Bash before notification completes without opening another prompt', async t => {
  const thread = randomUUID()
  const delayed = Promise.withResolvers()
  let stillAvailable
  const { queue, agents: [agent], signal } = setup(t, {
    notify: async (available, request, setRoute) => {
      setRoute(true, thread, true)
      await delayed.promise
      stillAvailable = available()
    },
    verifyOrigin: async () => true
  })
  const job = queue.bash(agent, { command: 'printf ok' }, signal)
  await flush()
  const [{ id }] = queue.list(false, undefined, thread)
  queue.opened(id, thread)
  delayed.resolve()
  await flush()
  assert.equal(stillAvailable, false)
  assert.deepEqual(queue.list(), [])
  assert.equal(await queue.review(id, async () => ({ action: 'decline' }), signal, thread), 'declined')
  assert.equal((await job).status, 'declined')
})

test('an undelivered Bash notification cannot leave a shared or reusable request', async t => {
  const thread = randomUUID()
  let id
  const { queue, agents: [agent], signal } = setup(t, {
    notify: async (available, request, setRoute) => {
      id = request.id
      setRoute(true, thread, true)
      throw new Error('Desktop unavailable')
    },
    verifyOrigin: async () => true
  })
  assert.equal((await queue.bash(agent, { command: 'printf ok' }, signal)).status, 'fallback')
  assert.ok(id)
  assert.deepEqual(queue.list(), [])
  assert.deepEqual(queue.list(false, id, thread), [])
  assert.equal(await queue.review(id, assert.fail, signal, thread), 'unavailable')
  assert.equal(queue.noticeState(id, thread), 'already_closed')
})

test('a different Claude turn before the final Bash decision invalidates the form', async t => {
  const thread = randomUUID()
  let paired = true
  const { queue, agents: [agent], signal } = setup(t, {
    notify: (available, request, setRoute) => setRoute(true, thread),
    verifyOrigin: async () => paired
  })
  const job = queue.bash(agent, { command: 'printf ok' }, signal)
  await flush()
  const [{ id }] = queue.list(false, undefined, thread)
  assert.equal(await queue.review(id, async () => {
    paired = false

    return { action: 'accept', content: { confirmation: 'bash' } }
  }, signal, thread), 'stale')
  assert.equal((await job).status, 'stale')
})

test('unpaired Bash returns to Claude on a missing or disconnected ADV and never enters the shared inbox', async t => {
  const { queue, agents: [agent], signal } = setup(t)
  const event = permission(agent, { command: jsonCommand })
  const call = request => queue.bash(agent, request.input, signal)
  assert.equal(await bashPermission(event, call, signal), undefined)
  assert.deepEqual(queue.list(), [])
  queue.summary(0x80000000)
  const job = bashPermission(event, call, signal)
  await flush()
  const [{ id }] = queue.list(true)
  const { ticket } = await preview(queue, id)
  t.mock.timers.tick(10_001)
  assert.equal(await job, undefined)
  assert.deepEqual(queue.list(), [])
  assert.equal(await answer(queue, ticket, 'bash'), resultCodes.expired)
  assert.equal(queue.summary().count, 0)
  const logs = JSON.stringify(console.error.mock.calls.map(call => call.arguments))
  assert.match(logs, /bash_route.*adv_unavailable/)
  assert.match(logs, /route.*adv_lost/)
  assert.doesNotMatch(logs, /glab|example.json/)
})

test('a merge above 8000 characters reaches ADV intact and a changed digest invalidates it', async t => {
  const { agents, checkout, queue, notify, submit } = setup(t)
  assert.ok(JSON.stringify(checkout).length > 8000)
  const job = submit(agents[0], merge)
  await flush()
  const [item] = queue.list(true)
  const { body, ticket } = await preview(queue, item.id)

  for (const field of ['files', 'stat', 'digest']) {
    assert.ok(body.split('\n').includes(field + ' ' + JSON.stringify(checkout[field])))
  }

  assert.ok(body.endsWith('text ' + JSON.stringify(merge.text)))
  checkout.digest = 'c'.repeat(64)
  assert.equal(await answer(queue, ticket, 'merge'), resultCodes.stale)
  assert.deepEqual(await job, { id: item.id, action: 'merge', status: 'stale', reason: 'scope_changed' })
  assert.equal(notify.mock.callCount(), 0)
})

test('approve full keeps 55 long paths and rejects a changed diff after the ADV preview', async t => {
  const { agents: [agent], checkout, queue, notify, submit } = setup(t)
  checkout.task = 'DEMO-1'
  checkout.base = 'd'.repeat(40)
  checkout.runs = 1
  checkout.files = Array.from({ length: 55 }, (_, i) => 'src/features/reviews/components/long-example-' + i + '.js')
  checkout.stat = checkout.files.map(file => file + ' | 50 ' + '+'.repeat(50)).join('\n')
  assert.ok(JSON.stringify(checkout).length > 8000)
  const job = submit(agent, full)
  await flush()
  const [item] = queue.list(true)
  assert.ok(item)
  const { action, body, ticket } = await preview(queue, item.id)
  assert.equal(action, 7)

  for (const [field, value] of Object.entries({ ...full, ...checkout })) {
    assert.ok(body.split('\n').includes(field + ' ' + JSON.stringify(value)))
  }

  checkout.digest = 'c'.repeat(64)
  assert.equal(await answer(queue, ticket, 'full'), resultCodes.stale)
  assert.deepEqual(await job, { id: item.id, action: full.action, status: 'stale', reason: 'scope_changed' })
  assert.equal(notify.mock.callCount(), 0)
})

test('ADV takes exactly 12032 bytes and routes one extra byte to Mac without truncation', async t => {
  const { agents: [agent], checkout, queue, notify, submit } = setup(t)
  const probe = submit(agent, merge)
  await flush()
  const sample = await preview(queue, queue.list(true)[0].id)
  await answer(queue, sample.ticket, 'decline')
  assert.equal((await probe).status, 'declined')

  checkout.stat += '+'.repeat(12032 - sample.body.length)
  const exact = submit(agent, merge)
  await flush()
  const { body, ticket } = await preview(queue, queue.list(true)[0].id)
  assert.equal(body.length, 12032)
  assert.ok(body.includes('stat ' + JSON.stringify(checkout.stat)))
  await answer(queue, ticket, 'merge')
  assert.equal((await exact).status, 'approved')
  assert.equal(notify.mock.callCount(), 0)

  checkout.stat += '+'
  const oversized = submit(agent, merge)
  await flush()
  assert.deepEqual(queue.list(true), [])
  const [{ id }] = queue.list()
  assert.deepEqual(queue.list(false, id)[0].checkout, checkout)
  t.mock.timers.tick(900_000)
  assert.equal(queue.summary().count, 0)
  assert.equal((await oversized).status, 'expired')
  assert.equal(notify.mock.callCount(), 1)
})

async function checkLargePreview(t, proposal) {
  const { agents: [agent], checkout, queue, notify, submit, signal } = setup(t)
  const { name: session, sessionId, cwd } = agent
  const view = { ...proposal, session, sessionId, cwd, checkout }
  const room = 65536 - Buffer.byteLength(JSON.stringify(view))
  checkout.stat += 'я'.repeat(Math.floor(room / 2)) + ' '.repeat(room % 2)
  assert.equal(Buffer.byteLength(JSON.stringify(view)), 65536)
  const job = submit(agent, proposal)
  await flush()
  assert.deepEqual(queue.list(true), [])
  const [{ id }] = queue.list()
  assert.deepEqual(queue.list(false, id)[0].checkout, checkout)
  assert.equal(await queue.review(id, async form => {
    assert.equal(form.action, proposal.action)
    assert.equal(form.target, proposal.target)
    assert.equal(form.text, proposal.text)
    assert.deepEqual(form.checkout, checkout)

    return { action: 'decline' }
  }, signal), 'declined')
  assert.equal((await job).status, 'declined')

  checkout.stat += 'x'
  const rejected = submit(agent, proposal)
  await flush()
  assert.equal(queue.summary().count, 0)
  assert.deepEqual(await rejected, { status: 'preview_too_large' })
  assert.equal(notify.mock.callCount(), 1)
}

for (const proposal of [merge, full, focused]) {
  test(proposal.action + ' reaches Mac intact up to the 64 KiB UTF-8 limit', t => checkLargePreview(t, proposal))
}

test('only Desktop forms that understand focused scope can offer it', () => {
  assert.equal(supportsReview({}, focused.action), false)
  assert.equal(supportsReview({ actionsVersion: 2 }, focused.action), false)
  assert.equal(supportsReview({ actionsVersion: 2 }, full.action), true)
  assert.equal(supportsReview({ actionsVersion: 2, focusedReview: true }, focused.action), true)
})

test('focused checks use their own ADV action and ticket, never a full decision', async t => {
  const { queue, submit, agents: [agent], checkout } = setup(t)
  queue.summary(0x50000000, true)
  const paths = [checkout.files[0]]
  const proposal = { ...focused, target: 'origin/main', paths }

  for (const word of ['full', 'focused']) {
    const job = submit(agent, proposal)
    await flush()
    const [item] = queue.list(true)
    assert.ok(item)
    assert.equal((await deviceApproval(queue, Buffer.from([20, 4])))[3], 0)
    assert.equal((await deviceApproval(queue, Buffer.from([20, 5])))[20], 10)
    const { action, body, ticket } = await preview(queue, item.id)
    assert.equal(action, 10)
    assert.ok(body.includes('paths ' + JSON.stringify(paths)))
    assert.equal(await answer(queue, ticket, word), word === 'focused' ? 1 : 6)
    assert.equal((await job).status, word === 'focused' ? 'approved' : 'cancelled')
    assert.equal(await answer(queue, ticket, 'focused'), resultCodes.expired)
  }
})

test('focused checks become stale when the selected changes differ before the answer', async t => {
  const { queue, submit, agents: [agent], checkout } = setup(t)
  queue.summary(0x50000000, true)
  const job = submit(agent, focused)
  await flush()
  const { ticket } = await preview(queue, queue.list(true)[0].id)
  checkout.digest = 'e'.repeat(64)
  assert.equal(await answer(queue, ticket, 'focused'), resultCodes.stale)
  assert.equal((await job).reason, 'scope_changed')
})

test('legacy and downgraded ADV hand focused checks to Mac without broadening scope', async t => {
  const { queue, submit, agents: [agent], notify, signal } = setup(t)

  for (const downgrade of [false, true]) {
    queue.summary(0x50000000, downgrade)
    const job = submit(agent, focused)
    await flush()

    if (downgrade) {
      const { ticket } = await preview(queue, queue.list(true)[0].id)
      queue.summary(0x50000000)
      await flush()
      assert.equal(await answer(queue, ticket, 'focused'), resultCodes.expired)
    }

    assert.deepEqual(queue.list(true), [])
    const [{ id }] = queue.list()
    const reply = confirmation => async () => ({ action: 'accept', content: { confirmation } })
    assert.equal(await queue.review(id, reply('approve full'), signal), 'invalid_reply')
    assert.equal(await queue.review(id, reply('Approve Focused'), signal), 'approved')
    assert.equal((await job).status, 'approved')
  }

  assert.equal(notify.mock.callCount(), 2)
})

test('focused checks reject ambiguous bases and unsafe or empty file lists before Git', async t => {
  const { submit, agents: [agent], queue } = setup(t, { git: assert.fail })

  for (const invalid of [{ ...full, paths: ['demo'] }, { ...focused, target: 'origin/main' },
    { ...focused, target: 'HEAD~1' }, { ...focused, target: 'abcd' },
    ...[[], ['a', 'a'], ['.'], ['../a'], ['/a'], ['a//b'], ['a/'], ['*.js'], [':!a'], ['a\nb'], [5]]
      .map(paths => ({ ...focused, paths }))]) {
    assert.equal((await submit(agent, invalid)).status, 'invalid')
  }

  assert.equal(queue.summary().count, 0)
})

function advance(t, queue, ms) {
  while (ms > 0) {
    const step = Math.min(ms, 5000)
    t.mock.timers.tick(step)
    queue.summary(0)
    ms -= step
  }
}

test('Mac approvals keep the original Claude stream alive until a single late decision', async t => {
  const { agents, queue, notify, signal } = setup(t)
  t.mock.timers.tick(10_001)
  const writes = []
  const socket = { write: data => writes.push(data) }
  const job = waitForClaudeApproval(socket, queue, agents[0], merge, signal)
  await flush()
  const [{ id, expires }] = queue.list()
  assert.equal(expires - Date.now(), 900_000)

  for (let i = 1; i <= 7; i++) {
    t.mock.timers.tick(120_000)
    assert.equal(writes.length, i)
    assert.equal(writes.at(-1), ' ')
    assert.equal(queue.list()[0].expires, expires)
  }

  t.mock.timers.tick(59_999)
  const accept = async () => ({ action: 'accept', content: { confirmation: 'merge' } })
  assert.equal(await queue.review(id, accept, signal), 'approved')
  assert.deepEqual(await job, { id, action: 'merge', status: 'approved' })
  t.mock.timers.tick(120_000)
  assert.equal(writes.length, 7)
  assert.equal(notify.mock.callCount(), 1)
})

test('Claude receives a single keepalive at 120 s and the original decision after 200 s on ADV', async t => {
  const { agents, queue, notify, signal } = setup(t)
  const writes = []
  const socket = { write: data => writes.push(data) }
  const job = waitForClaudeApproval(socket, queue, agents[0], merge, signal)
  await flush()
  const [item] = queue.list(true)
  advance(t, queue, 119999)
  assert.deepEqual(writes, [])
  advance(t, queue, 1)
  assert.deepEqual(writes, [' '])
  advance(t, queue, 90000)
  assert.deepEqual(queue.list(true), [item])
  assert.deepEqual(queue.list(), [])
  const { ticket, seconds } = await preview(queue, item.id)
  assert.equal(seconds, 30)
  assert.equal(await answer(queue, ticket, 'merge'), resultCodes.approved)
  assert.deepEqual(await job, { id: item.id, action: 'merge', status: 'approved' })
  assert.equal(notify.mock.callCount(), 0)
  assert.deepEqual(writes, [' '])
})

test('finishing early cancels the keepalive on the original channel', async t => {
  const { agents, queue, signal } = setup(t)
  const socket = { write: t.mock.fn() }
  const job = waitForClaudeApproval(socket, queue, agents[0], merge, signal)
  await flush()
  const { ticket } = await preview(queue, queue.list(true)[0].id)
  await answer(queue, ticket, 'decline')
  assert.equal((await job).status, 'declined')
  t.mock.timers.tick(120001)
  assert.equal(socket.write.mock.callCount(), 0)
})

test('heartbeats do not extend the four-minute deadline or revive a ticket', async t => {
  const { agents, queue, submit } = setup(t)
  const job = submit(agents[0], merge)
  await flush()
  const [{ id }] = queue.list(true)
  const { ticket } = await preview(queue, id)
  advance(t, queue, 239999)
  assert.equal(queue.summary().count, 1)
  advance(t, queue, 1)
  assert.equal(queue.summary().count, 0)
  assert.deepEqual(await job, { id, action: 'merge', status: 'expired' })
  assert.equal(await answer(queue, ticket, 'merge'), resultCodes.expired)
})

test('concurrent sessions in one checkout resolve out of order without duplicate decisions', async t => {
  const { agents: [a, b], checkout, queue, submit, notify } = setup(t)
  checkout.files = checkout.files.slice(0, 58)
  checkout.stat = checkout.stat.slice(0, 4100)
  const first = submit(a, merge)
  const second = submit(b, full)
  await flush()
  assert.deepEqual(await submit(a, merge), { status: 'already_pending' })
  assert.equal(queue.summary(0).count, 2)
  assert.deepEqual(queue.list(), [])
  const items = queue.list(true)
  const alpha = items.find(item => item.sessionId === a.sessionId)
  const beta = items.find(item => item.sessionId === b.sessionId)
  assert.notEqual(alpha.id, beta.id)
  const left = await preview(queue, alpha.id)
  const right = await preview(queue, beta.id)
  assert.equal(left.action, 3)
  assert.equal(right.action, 7)
  assert.notDeepEqual(left.ticket, right.ticket)
  assert.ok(right.body.includes('text ' + JSON.stringify(full.text)))

  const accepted = answer(queue, right.ticket, 'full')
  assert.equal(await answer(queue, right.ticket, 'decline'), resultCodes.expired)
  assert.equal(await accepted, resultCodes.approved)
  assert.deepEqual(await second, { id: beta.id, action: 'approve full', status: 'approved' })
  assert.deepEqual(queue.list(true), [alpha])
  assert.equal(await answer(queue, right.ticket, 'full'), resultCodes.expired)
  assert.equal(await answer(queue, left.ticket, 'decline'), resultCodes.declined)
  assert.deepEqual(await first, { id: alpha.id, action: 'merge', status: 'declined' })
  assert.deepEqual(queue.reports().map(r => [r.session, r.action, r.status]), [
    ['Alpha', 'merge', 'declined'], ['Beta', 'approve full', 'approved']
  ])
  assert.equal(queue.summary().count, 0)
  assert.equal(notify.mock.callCount(), 0)
})

function reports(queue, ticket) {
  return deviceApproval(queue, ticket ? Buffer.concat([Buffer.from([31]), ticket]) : Buffer.from([31, 1]))
}

test('reports separate alert, preview, answer receipt and final scope check without exposing payloads', async t => {
  const { queue, agents: [agent], submit, checkout } = setup(t)
  const job = submit(agent, merge)
  await flush()
  const [{ id }] = queue.list(true)
  const { alert } = queue.summary(0)
  queue.summary(alert | 0x20000000)
  const { ticket } = await preview(queue, id)
  const waiting = await reports(queue, ticket)
  assert.deepEqual([...waiting.subarray(4, 8)], [3, 7, 0, 3])
  advance(t, queue, 3000)
  checkout.head = 'f'.repeat(40)
  const result = answer(queue, ticket, 'merge')
  const checking = await reports(queue, ticket)
  assert.deepEqual([...checking.subarray(4, 8)], [3, 8, 0, 7])
  assert.equal(await result, resultCodes.stale)
  assert.equal((await job).reason, 'scope_changed')
  const frame = await reports(queue)
  assert.deepEqual([...frame.subarray(0, 8)], [31, 58, 0, 1, 3, 5, 7, 7])
  assert.equal(frame.subarray(8, 12).toString('hex'), id.slice(0, 8))
  assert.equal(frame.readUInt32LE(12), 1)
  assert.equal(frame.readUInt32LE(16), 4)
  assert.equal(frame.readUInt32LE(20), 4)
  assert.equal(frame.toString('ascii', 26, 31), agent.name)

  for (const value of [ticket, agent.sessionId, agent.cwd, merge.text, merge.target, checkout.head]) {
    assert.equal(frame.includes(value), false)
  }

  assert.deepEqual(await reports(queue, ticket), frame)
  assert.equal(await answer(queue, ticket, 'merge'), resultCodes.expired)
  assert.deepEqual(await reports(queue), frame)
  t.mock.timers.tick(300001)
  assert.equal((await reports(queue, ticket))[3], 0)
  assert.deepEqual(await reports(queue), frame)
})

test('history ends at handoff and cannot reveal a later Mac decision', async t => {
  const { queue, agents: [agent], submit, signal } = setup(t)
  const job = submit(agent, merge)
  await flush()
  const [{ id }] = queue.list(true)
  const { ticket } = await preview(queue, id)
  t.mock.timers.tick(10001)
  await flush()
  const frame = await reports(queue)
  assert.deepEqual([...frame.subarray(4, 8)], [3, 9, 1, 2])
  assert.equal((await deviceApproval(queue, Buffer.concat([Buffer.from([27]), ticket])))[3], 5)
  assert.equal(await answer(queue, ticket, 'merge'), resultCodes.expired)
  assert.equal(await queue.review(id, async () => ({ action: 'decline' }), signal), 'declined')
  assert.equal((await job).status, 'declined')
  assert.deepEqual(await reports(queue), frame)
  const mac = submit(agent, merge)
  await flush()
  t.mock.timers.tick(900_001)
  assert.equal((await mac).status, 'expired')
  assert.deepEqual(await reports(queue), frame)
})

test('receipt of an answer during a Git outage never grants a new preview', async t => {
  let unavailable = false
  const { queue, agents: [agent], submit } = setup(t, {
    git: async () => {
      if (unavailable) {
        throw new Error('offline')
      }

      return { head: 'a'.repeat(40) }
    }
  })
  const job = submit(agent, merge)
  await flush()
  const [{ id }] = queue.list(true)
  const { ticket } = await preview(queue, id)
  unavailable = true
  assert.equal(await answer(queue, ticket, 'merge'), 7)
  assert.deepEqual([...(await reports(queue, ticket)).subarray(4, 8)], [3, 7, 4, 6])
  unavailable = false
  const next = await preview(queue, id)
  assert.equal(await answer(queue, ticket, 'merge'), resultCodes.expired)
  assert.deepEqual([...(await reports(queue, ticket)).subarray(4, 8)], [3, 5, 4, 6])
  assert.deepEqual([...(await reports(queue, next.ticket)).subarray(4, 8)], [3, 7, 0, 2])
  assert.equal(await answer(queue, next.ticket, 'decline'), resultCodes.declined)
  assert.equal((await job).status, 'declined')
})

test('history is bounded, newest first and read-only even for unanswered alerts', async t => {
  const { queue, agents: [agent], submit } = setup(t, { lifetime: 100 })
  await assert.rejects(reports(queue, Buffer.alloc(8)))
  await assert.rejects(deviceApproval(queue, Buffer.from([31, 4])))

  for (let i = 0; i < 33; ++i) {
    agent.name = 'Session ' + i
    const job = submit(agent, { action: 'test' })
    await flush()
    const { alert } = queue.summary(0)
    queue.summary(alert | 0x20000000)
    t.mock.timers.tick(101)
    assert.equal((await job).status, 'expired')
  }

  const rows = queue.reports()
  assert.equal(rows.length, 32)
  assert.equal(rows[0].session, 'Session 32')
  assert.equal(rows.at(-1).session, 'Session 1')
  rows[0].status = 'approved'
  const frame = await reports(queue)
  assert.equal(frame.length, 4 + 32 * 54)
  assert.equal(frame.readUInt16LE(1), frame.length)
  assert.deepEqual([...frame.subarray(3, 8)], [32, 5, 4, 0, 1])
})

test('a lost reply can be checked by ticket without repeating the approval', async t => {
  const { queue, agents: [agent], submit } = setup(t)
  const job = submit(agent, merge)
  await flush()
  const { ticket } = await preview(queue, queue.list(true)[0].id)
  await answer(queue, ticket, 'merge')
  assert.equal((await job).status, 'approved')
  t.mock.timers.tick(20000)
  queue.summary(0)
  assert.deepEqual([...(await reports(queue, ticket)).subarray(4, 8)], [3, 1, 0, 6])
  assert.equal((await reports(queue, Buffer.alloc(16)))[3], 0)
  assert.equal((await deviceApproval(queue, Buffer.concat([Buffer.from([27]), ticket])))[3], 1)
  assert.equal(queue.summary().count, 0)
  assert.equal(queue.reports().length, 1)
})

test('expiry during the final Git check records receipt but never approval', async t => {
  const gate = Promise.withResolvers()
  let blocked = false
  const { queue, agents: [agent], submit } = setup(t, {
    lifetime: 3000, git: async () => blocked ? gate.promise : {}
  })
  const job = submit(agent, merge)
  await flush()
  const { ticket } = await preview(queue, queue.list(true)[0].id)
  blocked = true
  const reply = answer(queue, ticket, 'merge')
  await flush()
  t.mock.timers.tick(3001)
  assert.equal((await job).status, 'expired')
  gate.resolve({})
  assert.equal(await reply, resultCodes.expired)
  assert.deepEqual([...(await reports(queue, ticket)).subarray(4, 8)], [3, 4, 0, 6])
  assert.equal(queue.reports().length, 1)
})
