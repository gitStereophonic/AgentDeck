import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const python = ['/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3'].find(existsSync)

// Read only an explicit project decision. Never infer trust from the presence
// of a local config, an ancestor directory or the caller's message
export async function projectTrust(cwd) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) {
    return 'invalid_directory'
  }

  if (!python) {
    return 'python_unavailable'
  }

  const root = process.env.CODEX_HOME || join(homedir(), '.codex')

  try {
    const { stdout } = await run(python, ['-I', '-S', '-c', `
import sys
from pathlib import Path

try:
  import tomllib
except ImportError:
  print('python_unavailable')
  sys.exit()

config, cwd = sys.argv[1:]

try:
  with open(config, 'rb') as source:
    projects = tomllib.load(source).get('projects', {})
except (OSError, ValueError):
  print('config_unavailable')
  sys.exit()

path = Path(cwd)

if not path.is_dir():
  print('directory_missing')
elif str(path.resolve(strict=True)) != cwd:
  print('noncanonical')
elif cwd not in projects:
  print('not_listed')
elif projects[cwd].get('trust_level') != 'trusted':
  print('not_trusted')
else:
  print('trusted')
`, join(root, 'config.toml'), cwd], { timeout: 2000 })

    return stdout.trim()
  } catch (error) {
    return error.killed ? 'trust_timeout' : 'check_failed'
  }
}
