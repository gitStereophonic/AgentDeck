import { callApprovals } from './approval-channel.mjs'
import { validQuestions } from './questions.mjs'

// A silent exit leaves the interactive Claude prompt in charge
async function run() {
  let input = ''

  for await (const chunk of process.stdin.setEncoding('utf8')) {
    input += chunk

    if (input.length > 128 * 1024) {
      return
    }
  }

  const event = JSON.parse(input)
  const form = event.tool_input

  if (event.hook_event_name !== 'PreToolUse' || event.tool_name !== 'AskUserQuestion' ||
      event.agent_id || !form || Object.hasOwn(form, 'answers') || !validQuestions(form.questions) ||
      form.questions.some(q => q.multiSelect && q.options.some(o => o.label.includes(',')))) {
    return
  }

  const result = await callApprovals({
    op: 'ask', sessionId: event.session_id, cwd: event.cwd, questions: form.questions
  }, AbortSignal.timeout(195_000))

  if (result.status !== 'answered' || result.answers.length !== form.questions.length) {
    return
  }

  const answers = Object.fromEntries(result.answers.map(({ question, selected }) => [question, selected.join(', ')]))
  process.stdout.write(JSON.stringify({ hookSpecificOutput: {
    hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { ...form, answers }
  } }) + '\n')
}

run().catch(() => {})
