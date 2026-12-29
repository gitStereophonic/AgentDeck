import { callApprovals } from './approval-channel.mjs'
import { diagnostic, record } from './approval-diagnostics.mjs'
import { bashPermission } from './bash-permission.mjs'

async function run() {
  let data = ''

  for await (const chunk of process.stdin.setEncoding('utf8')) {
    data += chunk

    if (data.length > 128 * 1024) {
      return record('bash_hook', 'input_too_large')
    }
  }

  const output = await bashPermission(JSON.parse(data), callApprovals, AbortSignal.timeout(135_000))

  if (output) {
    process.stdout.write(JSON.stringify(output) + '\n')
  }
}

run().catch(error => record('bash_hook', diagnostic(error).reason))
