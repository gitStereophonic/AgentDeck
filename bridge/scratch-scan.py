"""Read one registered scratch tree using directory descriptors, never following links"""

import hashlib
import json
import os
import stat
import subprocess
import sys
from contextlib import contextmanager

DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
LIMIT = 500_000
MAX_PATH_BYTES = 32 * 1024 * 1024


class Rejected(Exception):
  pass


def require(condition, reason='scratch_changed'):
  if not condition:
    raise Rejected(reason)


@contextmanager
def opened(name, flags, parent=None):
  fd = os.open(name, flags, dir_fd=parent)

  try:
    yield fd
  finally:
    os.close(fd)


def check_mounts(root):
  if sys.platform == 'darwin':
    output = subprocess.check_output(['/sbin/mount'], timeout=3)
    mounted = [line.split(b' on ', 1)[1].rsplit(b' (', 1)[0] for line in output.splitlines()]
  else:
    with open('/proc/self/mountinfo', 'rb') as source:
      mounted = [line.split()[4] for line in source]

  path = os.fsencode(root)
  require(mounted and not any(name == path or name.startswith(path + b'/') for name in mounted),
          'scratch_mount')


def check_activity(device, inodes):
  # Do not collect process names, arguments or file paths
  tool = '/usr/sbin/lsof' if sys.platform == 'darwin' else '/usr/bin/lsof'
  probe = subprocess.run([tool, '-nP', '-u', str(os.getuid()), '-F0pfitD'],
                         capture_output=True, timeout=5)
  require(not probe.returncode and not probe.stderr, 'scratch_activity_unknown')
  seen = False

  for line in probe.stdout.splitlines():
    if not line.startswith(b'f'):
      continue

    fields = {item[:1]: item[1:] for item in line.split(b'\0') if item}

    if fields.get(b't') not in (b'REG', b'DIR'):
      continue

    seen = True
    require(b'D' in fields and b'i' in fields, 'scratch_activity_unknown')
    require(int(fields[b'D'], 16) != device or int(fields[b'i']) not in inodes, 'scratch_busy')

  require(seen, 'scratch_activity_unknown')


def git(project, *args, data=None):
  command = ['/usr/bin/git', '--no-replace-objects', '-c', 'core.fsmonitor=false',
             '-c', 'core.hooksPath=/dev/null', *args]
  result = subprocess.run(command, cwd=project, capture_output=True, input=data, timeout=6,
                          env={'PATH': '/usr/bin:/bin', 'GIT_CONFIG_NOSYSTEM': '1',
                               'GIT_ALLOW_PROTOCOL': '', 'GIT_NO_LAZY_FETCH': '1',
                               'GIT_OPTIONAL_LOCKS': '0', 'GIT_TERMINAL_PROMPT': '0'})
  require(result.returncode == 0 or (args[0] == 'check-ignore' and result.returncode == 1),
          'scratch_source_unavailable')

  return result.stdout


def source_tree(project):
  try:
    marker = os.lstat(os.path.join(project, '.git'))
  except FileNotFoundError:
    return None, {}

  require(stat.S_ISDIR(marker.st_mode) or stat.S_ISREG(marker.st_mode), 'scratch_source_unavailable')
  head = git(project, 'rev-parse', '--verify', 'HEAD^{commit}').strip().decode('ascii')
  rows = git(project, 'ls-tree', '-rz', '--full-tree', head)
  require(len(rows) <= MAX_PATH_BYTES and rows.count(b'\0') <= LIMIT, 'scratch_limit')
  tracked = {}

  for row in rows.split(b'\0')[:-1]:
    meta, name = row.split(b'\t', 1)
    mode, _, oid = meta.split()
    tracked[name] = (mode, oid)

  return head, tracked


def metadata(info):
  return (info.st_dev, info.st_ino, info.st_uid, info.st_mode, info.st_nlink,
          info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def inventory(root, device, inode, tracked, head, content):
  digest = hashlib.sha256()
  shape = hashlib.sha256()
  inodes = set()
  candidates = []
  totals = dict(files=0, directories=0, links=0, bytes=0, dependencies=0, artifacts=0)
  path_bytes = 0

  def visit(parent, name, path, depth, group):
    nonlocal path_bytes
    path_bytes += len(path)
    require(depth <= 128 and len(inodes) < LIMIT and path_bytes <= MAX_PATH_BYTES, 'scratch_limit')
    info = os.stat(name, dir_fd=parent, follow_symlinks=False)
    require(info.st_dev == device and info.st_uid == os.getuid() and info.st_ino not in inodes,
            'scratch_unsafe_object')
    inodes.add(info.st_ino)
    before = metadata(info)
    shape.update(json.dumps([path.decode('utf-8'), before]).encode() + b'\n')

    if not depth:
      require(info.st_ino == inode and stat.S_ISDIR(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o700)

    if stat.S_ISDIR(info.st_mode):
      totals['directories'] += 1

      with opened(name, DIRECTORY, parent) as fd:
        require(before == metadata(os.fstat(fd)))
        names = []

        with os.scandir(fd) as entries:
          for entry in entries:
            require(len(names) + len(inodes) < LIMIT, 'scratch_limit')
            names.append(os.fsencode(entry.name))

        require(not {b'HEAD', b'objects', b'refs'}.issubset(names), 'scratch_repository')

        for child in sorted(names):
          lower = child.lower()
          require(lower not in (b'.git', b'.hg', b'.svn', b'.bzr'), 'scratch_repository')
          require(lower not in (b'.pnpm-store', b'.npm', b'.yarn-cache', b'.git-objects'),
                  'scratch_shared_store')
          child_path = path + b'/' + child if path else child
          category = group

          if not category and lower in (b'node_modules', b'.next'):
            category = 'dependencies' if lower == b'node_modules' else 'artifacts'

          visit(fd, child, child_path, depth + 1, category)

        require(before == metadata(os.fstat(fd)))
    else:
      require(info.st_nlink == 1 and (stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode)),
              'scratch_unsafe_object')
      link = stat.S_ISLNK(info.st_mode)
      totals['links' if link else 'files'] += 1

      if group:
        totals[group] += 1

      if not link:
        totals['bytes'] += info.st_size

      if content:
        baseline = tracked.get(path)
        blob = hashlib.new('sha256' if head and len(head) == 64 else 'sha1') if baseline else None
        fingerprint = hashlib.sha256()
        size = 0

        if blob:
          blob.update(b'blob %d\0' % info.st_size)

        if link:
          target = os.readlink(name, dir_fd=parent)
          fingerprint.update(target)

          if blob:
            blob.update(target)

          mode = b'120000'
        else:
          mode = b'100755' if info.st_mode & stat.S_IXUSR else b'100644'

          with opened(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, parent) as fd:
            require(before == metadata(os.fstat(fd)))

            while True:
              chunk = os.read(fd, 256 * 1024)

              if not chunk:
                break

              size += len(chunk)
              fingerprint.update(chunk)

              if blob:
                blob.update(chunk)

            require(size == info.st_size and before == metadata(os.fstat(fd)))

        digest.update(fingerprint.digest())

        if baseline and baseline != (mode, blob.hexdigest().encode()):
          candidates.append((path, 'modified'))
        elif not baseline and not group:
          candidates.append((path, 'untracked' if head else 'unverified'))

        require(len(candidates) <= 128, 'scratch_preview_too_large')

    require(before == metadata(os.stat(name, dir_fd=parent, follow_symlinks=False)))

  with opened('/', DIRECTORY) as base:
    def descend(fd, parts):
      if len(parts) == 1:
        visit(fd, parts[0], b'', 0, None)

        return

      with opened(parts[0], DIRECTORY, fd) as child:
        descend(child, parts[1:])

    descend(base, os.fsencode(root).split(b'/')[1:])

  digest.update(shape.digest())

  return shape.digest(), digest.hexdigest(), totals, candidates, inodes


def scan(root, project, dev, ino):
  check_mounts(root)
  head, tracked = source_tree(project)
  args = (root, int(dev), int(ino), tracked, head)
  shape, digest, totals, candidates, inodes = inventory(*args, True)
  ignored = set()
  untracked = [path for path, kind in candidates if kind == 'untracked']

  if untracked:
    # check-ignore rejects --literal-pathspecs, so anchor names beginning with a colon
    data = b''.join(b'./' + path + b'\0' for path in untracked)
    matches = git(project, 'check-ignore', '--no-index', '-z', '--stdin', data=data)
    ignored = {path.removeprefix(b'./') for path in matches.split(b'\0')}

  changes = [{'path': path.decode(), 'kind': 'ignored' if path in ignored else kind}
             for path, kind in candidates]
  require(len(json.dumps(changes)) <= 8192, 'scratch_preview_too_large')
  require(shape == inventory(*args, False)[0])
  check_mounts(root)
  check_activity(int(dev), inodes)

  if head:
    require(head == git(project, 'rev-parse', '--verify', 'HEAD^{commit}').strip().decode('ascii'))
  else:
    require(not os.path.lexists(os.path.join(project, '.git')))

  return dict(digest=digest, head=head, changes=changes, **totals)


try:
  print(json.dumps(scan(*sys.argv[1:])))
except Rejected as error:
  print(json.dumps({'error': str(error)}))
except (OSError, ValueError, IndexError, subprocess.SubprocessError):
  print(json.dumps({'error': 'scratch_incomplete'}))
