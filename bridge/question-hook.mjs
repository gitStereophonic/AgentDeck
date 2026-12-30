import { callApprovals } from './approval-channel.mjs'
import { diagnostic, record } from './approval-diagnostics.mjs'
import { claudeQuestion } from './questions.mjs'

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

  const output = await claudeQuestion(JSON.parse(input), callApprovals, AbortSignal.timeout(195_000), skip)

  if (output) {
    process.stdout.write(JSON.stringify(output) + '\n')
  }
}

run().catch(error => skip(diagnostic(error).reason))
