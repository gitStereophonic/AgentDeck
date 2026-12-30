"""Identify the peer on an inherited macOS Unix socket without trusting request fields"""

import ctypes
import ipaddress
import json
import os
import socket
import subprocess
from pathlib import Path


folder = Path(__file__).resolve().parent
proc = ctypes.CDLL('/usr/lib/libproc.dylib')


def executable(pid):
  buf = ctypes.create_string_buffer(4096)

  if proc.proc_pidpath(pid, buf, len(buf)) <= 0:
    raise ValueError('No executable')

  return Path(os.fsdecode(buf.value))


def query(*args):
  try:
    return subprocess.check_output(args, text=True, timeout=2).strip()
  except subprocess.TimeoutExpired:
    raise SystemExit(124)


def parent(pid):
  return int(query('/bin/ps', '-p', str(pid), '-o', 'ppid='))


def desktop(pid):
  binary = executable(pid)

  for app in ('ChatGPT', 'Codex'):
    bundle = Path('/Applications') / (app + '.app') / 'Contents'

    if binary not in (bundle / 'Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
                      bundle / 'Resources/codex'):
      continue

    host = parent(pid)

    for _ in range(3):
      path = executable(host)

      if path == bundle / 'MacOS' / app:
        return True

      if bundle / 'Frameworks' not in path.parents:
        return False

      host = parent(host)

  return False


def identify(pid):
  node = executable(pid)

  if node.name != 'node':
    return None

  args = query('/bin/ps', '-ww', '-p', str(pid), '-o', 'args=')
  launcher = parent(pid)

  if args == f'{node} {folder}/approval-mcp.mjs codex' and desktop(launcher):
    return {'role': 'codex'}

  if args == f'{node} {folder}/approval-mcp.mjs claude':
    return {'role': 'claude', 'pid': launcher}

  if args == f'{node} {folder}/question-hook.mjs':
    return {'role': 'question-hook', 'pid': launcher}

  if args == f'{node} {folder}/bash-hook.mjs':
    return {'role': 'bash-hook', 'pid': launcher}

  if args == f'{node} {folder}/notice-hook.mjs':
    return {'role': 'notice-hook', 'pid': launcher}

  if args == f'{node} bridge/server.mjs':
    cwd = query('/usr/sbin/lsof', '-a', '-p', str(pid), '-d', 'cwd', '-Fn')

    if 'n' + str(folder.parent) in cwd.splitlines():
      return {'role': 'bridge', 'pid': pid}

  if args == f'{node} {folder}/server.mjs':
    return {'role': 'bridge', 'pid': pid}

  command, _, address = args.rpartition(' ')

  if command in ('node bridge/cardputer.mjs', f'{node} bridge/cardputer.mjs', f'{node} {folder}/cardputer.mjs'):
    ipaddress.IPv4Address(address)
    cwd = query('/usr/sbin/lsof', '-a', '-p', str(pid), '-d', 'cwd', '-Fn')

    if 'n' + str(folder.parent) in cwd.splitlines():
      return {'role': 'cardputer', 'pid': pid}

  return None


with socket.socket(fileno=3) as client:
  # SOL_LOCAL, LOCAL_PEERPID from sys/un.h
  print(json.dumps(identify(client.getsockopt(0, 2))))
