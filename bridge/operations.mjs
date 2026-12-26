const tools = new Map([
  ['create_commit', 'commit'], ['push_files', 'push'],
  ['create_pull_request', 'pr'], ['create_merge_request', 'pr'],
  ['create_issue', 'post'], ['add_issue_comment', 'post'], ['create_issue_comment', 'post'],
  ['add_pull_request_review_comment', 'post'], ['submit_pull_request_review', 'post'],
  ['create_merge_request_note', 'post'], ['add_comment', 'post'], ['post_comment', 'post'],
  ['add_comment_to_issue', 'post'], ['add_review_to_pr', 'post'], ['reply_to_review_comment', 'post'],
  ['update_issue_comment', 'post'], ['update_review_comment', 'post'], ['add_list_comment', 'post'],
  ['send_message', 'send'], ['send_email', 'send'], ['send_mail', 'send'],
  ['send_draft', 'send'], ['post_message', 'send'], ['chat_postMessage', 'send'],
  ['create_deployment', 'deploy'], ['deploy_to_production', 'deploy']
])

export function toolOperation(name) {
  if (typeof name !== 'string' || name.includes('send_message_to_user') || name === 'send_message') {
    return
  }

  const tool = name.split('__').pop().replace(/^(?:(?:slack|github|gitlab|gmail|jira)_)+/, '')

  return tools.get(tool)
}

function classify(args) {
  let i = 0

  while (/^[A-Za-z_]\w*=/.test(args[i]) || args[i] === 'env') {
    i++
  }

  const executable = args[i++]?.split('/').pop()
  const options = args.slice(i)

  if (options.includes('--help') || options.includes('--dry-run') ||
      options.some(arg => arg.startsWith('--dry-run='))) {
    return
  }

  if (executable === 'git') {
    while (['-C', '-c', '--git-dir', '--work-tree'].includes(args[i])) {
      i += 2
    }

    if (args[i] === 'commit') {
      return 'commit'
    }

    if (args[i] === 'push' && !options.includes('-n')) {
      return 'push'
    }
  }

  const group = args[i]
  const action = args[i + 1]

  if (executable === 'gh' || executable === 'glab') {
    if (['pr', 'mr'].includes(group) && action === 'create') {
      return 'pr'
    }

    if (['pr', 'mr', 'issue'].includes(group) &&
        ['comment', 'note', 'review', 'approve', 'create'].includes(action)) {
      return 'post'
    }

    if (group === 'release' && action === 'create') {
      return 'deploy'
    }
  }

  if ((['npm', 'pnpm', 'yarn'].includes(executable) && group === 'publish') ||
      (['vercel', 'wrangler', 'fly', 'flyctl', 'firebase', 'netlify'].includes(executable) && group === 'deploy') ||
      (executable === 'docker' && group === 'push')) {
    return 'deploy'
  }
}

// Split simple shell commands without evaluating quotes, substitutions or scripts
function commands(source) {
  const result = []
  let args = []
  let word = ''
  let quote = ''

  for (let i = 0; i <= source.length; i++) {
    const ch = source[i] ?? '\n'

    if (ch === '\\' && quote !== "'") {
      const next = source[++i]

      if (next !== '\n') {
        word += next || ''
      }
    } else if (quote) {
      if (quote === ch) {
        quote = ''
      } else {
        word += ch
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if ((ch === '#' && !word) || (ch === '<' && source[i + 1] === '<') ||
               ch.charCodeAt(0) === 96 || (ch === '$' && source[i + 1] === '(')) {
      result.push([...args, word])

      break
    } else if (/[\s;&|]/.test(ch)) {
      if (word) {
        args.push(word)
        word = ''
      }

      if (args.length && /[\n;&|]/.test(ch)) {
        result.push(args)
        args = []
      }
    } else {
      word += ch
    }
  }

  return result
}

export function commandOperation(command) {
  if (Array.isArray(command)) {
    if (!command.every(arg => typeof arg === 'string')) {
      return
    }

    if (!/^(bash|sh|zsh)$/.test(command[0]?.split('/').pop()) || !['-lc', '-c'].includes(command[1])) {
      return classify(command)
    }

    command = command[2]
  }

  if (typeof command !== 'string' || command.length > 65536) {
    return
  }

  const actions = commands(command).map(classify).filter(Boolean)

  return actions.includes('commit') && actions.includes('push') ? 'commitPush' : actions.at(-1)
}

export function callOperation(event) {
  if (event.name !== 'exec_command' && event.name !== 'shell') {
    return toolOperation(event.name)
  }

  try {
    const args = typeof event.arguments === 'string' ? JSON.parse(event.arguments) : event.arguments

    return commandOperation(args?.cmd ?? args?.command)
  } catch {
    return
  }
}
