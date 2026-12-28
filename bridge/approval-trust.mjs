import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const python = ['/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3'].find(existsSync)

// Read only an explicit project decision. Never infer trust from the presence
// of a local config, an ancestor directory or the caller's message
export async function trustedProject(cwd) {
  if (!python || !isAbsolute(cwd)) {
    return false
  }

  const root = process.env.CODEX_HOME || join(homedir(), '.codex')

  try {
    await run(python, ['-I', '-S', '-c', `
import sys, tomllib
from pathlib import Path

config, cwd = sys.argv[1:]
with open(config, 'rb') as source:
  project = tomllib.load(source).get('projects', {}).get(cwd, {})

if project.get('trust_level') != 'trusted' or str(Path(cwd).resolve(strict=True)) != cwd:
  sys.exit(1)
`, join(root, 'config.toml'), cwd], { timeout: 2000 })

    return true
  } catch {
    return false
  }
}
