import { callApprovals } from './approval-channel.mjs'
import { diagnostic, record } from './approval-diagnostics.mjs'
import { validQuestions } from './questions.mjs'

// Only a completed form writes to stdout, so Claude keeps its native fallback
function skip(reason) {
  record('question_hook', reason)
}

async function run() {
  let input = ''

  for await (const chunk of process.stdin.setEncoding('utf8')) {
    input += chunk

    if (input.length > 128 * 1024) {
      return skip('input_too_large')
    }
  }

  const event = JSON.parse(input)
  const form = event.tool_input

  if (event.hook_event_name !== 'PreToolUse' || event.tool_name !== 'AskUserQuestion') {
    return skip('unexpected_event')
  }

  if (event.agent_id || (form && Object.hasOwn(form, 'answers'))) {
    return skip(event.agent_id ? 'subagent' : 'existing_answers')
  }

  if (!validQuestions(form?.questions)) {
    return skip('invalid_form')
  }

  if (form.questions.some(q => q.multiSelect && q.options.some(o => o.label.includes(',')))) {
    return skip('ambiguous_options')
  }

  const result = await callApprovals({
    op: 'ask', sessionId: event.session_id, cwd: event.cwd, questions: form.questions
  }, AbortSignal.timeout(195_000))

  if (result?.status !== 'answered') {
    return skip('bridge_fallback')
  }

  if (!Array.isArray(result.answers) || result.answers.length !== form.questions.length) {
    return skip('invalid_reply')
  }

  const answers = Object.fromEntries(result.answers.map(({ question, selected }) => [question, selected.join(', ')]))
  process.stdout.write(JSON.stringify({ hookSpecificOutput: {
    hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { ...form, answers }
  } }) + '\n')
}

run().catch(error => skip(diagnostic(error).reason))
