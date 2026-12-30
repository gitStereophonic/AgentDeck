import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { claudeQuestion, questionQueue, validQuestions } from './questions.mjs'

function fixture(t) {
  t.mock.method(console, 'error', () => {})
  const controller = new AbortController()
  const { signal } = controller
  t.after(() => controller.abort())
  const owner = { session: 'Example', id: randomUUID(), cwd: '/demo', pid: 17, startedAt: 88,
    key: '0123456789abcdef' }
  const source = { agent: 0, cwd: owner.cwd, id: owner.id, pid: owner.pid }
  const queue = questionQueue(async item => {
    assert.equal(item.pid, owner.pid)
    assert.equal(item.id, owner.id)
    assert.equal(item.cwd, owner.cwd)

    return { ...owner }
  })
  const question = { header: 'Pick', question: 'Which?', multiSelect: false, options: [
    { label: 'First', description: 'Example', preview: '<b>private-example</b>\n\t🐟\u0000' },
    { label: 'Second', preview: null }
  ] }
  const event = { hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', session_id: owner.id,
    cwd: owner.cwd, tool_input: { questions: [question], metadata: { source: 'demo' } } }
  const skip = t.mock.fn(() => undefined)
  const call = (request, signal) => {
    assert.equal(request.op, event.agent_id ? 'ask_agent' : 'ask')
    assert.equal(request.agentId, event.agent_id)

    return queue.ask({ ...source, agentId: request.agentId }, request.questions, signal)
  }
  const run = () => claudeQuestion(event, call, signal, skip)
  const open = async () => {
    await flush()
    assert.deepEqual(queue.poll(() => true), [owner.key])
    const frame = await queue.device(Buffer.concat([Buffer.from([23, 0]), Buffer.from(owner.key, 'hex')]))
    assert.equal(frame[3], event.tool_input.questions.length)
    assert.equal(frame.readUInt16LE(1), frame.length)
    const ticket = frame.subarray(4, 20)
    const answer = (...masks) => queue.device(Buffer.concat([Buffer.from([24]), ticket, Buffer.from(masks)]))

    return { body: frame.subarray(21).toString('latin1'), ticket, answer }
  }

  return { queue, owner, question, event, run, open, source, skip, signal, controller }
}

test('Fn+Q shows the exact preview as inert text and returns only the chosen annotation', async t => {
  const { event, question, run, open } = fixture(t)
  assert.equal(validQuestions([question]), false)
  const original = structuredClone(event.tool_input)
  const job = run()
  question.options[0].preview = 'changed'
  const { body, answer } = await open()
  assert.ok(body.includes('First\0Example\n[Preview]\n<b>private-example</b>\n\\u0009\\ud83d\\udc1f\\u0000\0Second\0\0'))
  assert.equal((await answer(3, 0, 0, 0))[3], 0)
  assert.equal((await answer(1, 0, 0, 0))[3], 1)
  assert.equal((await answer(1, 0, 0, 0))[3], 0)
  const { hookSpecificOutput } = await job
  assert.deepEqual(hookSpecificOutput, {
    hookEventName: 'PreToolUse', permissionDecision: 'allow',
    updatedInput: { ...original, answers: { 'Which?': 'First' },
      annotations: { 'Which?': { preview: original.questions[0].options[0].preview } } }
  })
  assert.doesNotMatch(JSON.stringify(console.error.mock.calls), /private-example|Which\?|First/)
})

test('long Claude prompts and control characters round-trip without changing the Codex schema', async t => {
  const { run, open, question } = fixture(t)
  question.question = 'Long '.repeat(300) + '\r\nWhat?'
  question.options = [{ label: 'A\nB', description: 'x'.repeat(800) + '\u202e\t' }, { label: 'Other' }]
  assert.equal(validQuestions([question]), false)
  const job = run()
  const { body, answer } = await open()
  assert.ok(body.includes('\\u000d\nWhat?\0A\nB\0'))
  assert.ok(body.includes('x'.repeat(800) + '\\u202e\\u0009\0'))
  assert.equal((await answer(1, 0, 0, 0))[3], 1)
  assert.deepEqual((await job).hookSpecificOutput.updatedInput.answers, { [question.question]: 'A\nB' })
})

test('multi-select labels with commas round-trip when the combined answers are unique', async t => {
  const { run, open, event } = fixture(t)
  event.tool_input.questions.push({ question: 'Where?', multiSelect: true, options: [
    { label: 'City, region' }, { label: 'Other' }
  ] })
  const job = run()
  const { answer } = await open()
  assert.equal((await answer(2, 0, 0, 0))[3], 0)
  assert.equal((await answer(2, 3, 0, 0))[3], 1)
  const { updatedInput } = (await job).hookSpecificOutput
  assert.deepEqual(updatedInput.answers, { 'Which?': 'Second', 'Where?': 'City, region, Other' })
  assert.equal(updatedInput.annotations, undefined)
})

test('unrepresentable and already answered forms stay in Claude without opening a queue entry', async t => {
  const { event, signal, question } = fixture(t)
  const ask = () => claudeQuestion(event, assert.fail, signal, reason => reason)
  question.multiSelect = true
  question.options.push({ label: 'First,Second' })
  assert.equal(await ask(), 'ambiguous_options')
  question.options.pop()
  event.agent_id = 'invalid\nidentity'
  assert.equal(await ask(), 'invalid_form')
  delete event.agent_id
  event.tool_input.answers = { 'Which?': 'Second' }
  assert.equal(await ask(), 'existing_answers')
  delete event.tool_input.answers
  event.tool_input.annotations = { 'Which?': { notes: 'Already reviewed' } }
  assert.equal(await ask(), 'existing_answers')
  event.tool_name = 'Bash'
  assert.equal(await ask(), 'unexpected_event')
})

test('subagent identity is visible before choosing and checking, and the exact session is rechecked', async t => {
  const { run, open, event, owner, skip, queue, source, signal } = fixture(t)
  event.agent_id = 'child-123'
  const job = run()
  const { body, answer } = await open()
  assert.ok(body.startsWith('[sub] Example\0/demo\0' + owner.id + '\nSubagent child-123\0'))
  assert.ok(body.includes('Subagent child-123\nPick\0Which?\0'))
  assert.equal((await queue.ask(source, event.tool_input.questions, signal)).reason, 'already_pending')
  owner.startedAt++
  assert.equal((await answer(2, 0, 0, 0))[3], 0)
  assert.equal(await job, undefined)
  assert.equal(skip.mock.calls[0].arguments[0], 'bridge_fallback')
  assert.deepEqual(queue.poll(() => true), [])
})

test('oversize previews and Mac handoff never return a choice', async t => {
  const { queue, question, source, signal, run, open } = fixture(t)
  const item = structuredClone(question)
  item.options[0].preview = '🐟'.repeat(1200)
  assert.equal((await queue.ask(source, [item], signal)).reason, 'form_too_large')
  assert.equal((await queue.ask({ ...source, agent: 1 }, [question], signal)).reason, 'invalid_form')
  const job = run()
  const { ticket, answer } = await open()
  assert.equal((await queue.device(Buffer.concat([Buffer.from([25]), ticket])))[3], 2)
  assert.equal((await answer(1, 0, 0, 0))[3], 0)
  assert.equal(await job, undefined)
})

test('the hook never fills a mismatched, duplicated or cancelled reply', async t => {
  const { question, event, signal, controller } = fixture(t)
  const result = (selected, text = question.question) =>
    ({ status: 'answered', answers: [{ question: text, selected }] })
  const ask = reply => claudeQuestion(event, async () => reply, signal, reason => reason)

  for (const reply of [result([]), result(['First'], 'Other?'), result(['Other']), result(['First', 'Second'])]) {
    assert.equal(await ask(reply), 'invalid_reply')
  }

  question.multiSelect = true
  assert.equal(await ask(result(['First', 'First'])), 'invalid_reply')
  controller.abort()
  assert.equal(await ask(result(['Second'])), 'cancelled')
})
