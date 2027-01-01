import { callApprovals } from './approval-channel.mjs'
import { approvalLifetime } from './approvals.mjs'
import { bashNotice, diagnostic, record } from './approval-diagnostics.mjs'
import { bashPermission } from './bash-permission.mjs'
import { toolPermission } from './tool-permission.mjs'

async function report(reason) {
  const notice = bashNotice(reason)

  if (notice) {
    await callApprovals(notice, AbortSignal.timeout(1000)).catch(() => record('bash_notice', 'unavailable'))
  }
}

async function run() {
  let data = ''

  for await (const chunk of process.stdin.setEncoding('utf8')) {
    data += chunk

    if (data.length > 128 * 1024) {
      record('bash_hook', 'input_too_large')

      return report('input_too_large')
    }
  }

  const event = JSON.parse(data)
  const permission = event?.tool_name === 'Bash' ? bashPermission : toolPermission
  const output = await permission(event, callApprovals, AbortSignal.timeout(approvalLifetime + 30_000), report)

  if (output) {
    process.stdout.write(JSON.stringify(output) + '\n')
  }
}

run().catch(error => record('bash_hook', diagnostic(error).reason))
