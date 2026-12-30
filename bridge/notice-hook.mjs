import { callApprovals } from './approval-channel.mjs'
import { diagnostic, record } from './approval-diagnostics.mjs'
import { noticeRequest } from './local-prompts.mjs'

// Notification is informational only, including when the Bridge is offline
async function run() {
  let input = ''

  for await (const chunk of process.stdin.setEncoding('utf8')) {
    input += chunk

    if (input.length > 128 * 1024) {
      return record('notice_hook', 'input_too_large')
    }
  }

  const request = noticeRequest(JSON.parse(input))

  if (request) {
    await callApprovals(request, AbortSignal.timeout(4500))
  }
}

run().catch(error => record('notice_hook', diagnostic(error).reason))
