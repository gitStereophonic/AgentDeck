"""Prepare a partition table from a verified M5Launcher layout, without accessing the device"""

import argparse
import hashlib
import struct
from pathlib import Path

entry = struct.Struct("<HBBII16sI")
marker = b"\xeb\xeb" + b"\xff" * 14


def partition(kind, subtype, offset, size, name):
  return entry.pack(0x50aa, kind, subtype, offset, size, name, 0)


def table(entries):
  checksum = hashlib.md5(entries).digest()

  return (entries + marker + checksum).ljust(4096, b"\xff")


def prepare(current):
  existing = b"".join([
    partition(1, 2, 0x9000, 0x5000, b"nvs"),
    partition(1, 0, 0xe000, 0x2000, b"otadata"),
    partition(0, 0x20, 0x10000, 0x150000, b"app0"),
    partition(1, 3, 0x160000, 0x10000, b"coredump"),
    partition(1, 0x82, 0x170000, 0x70000, b"spiffs"),
    partition(0, 0x10, 0x270000, 0x180000, b"AgentDeck"),
    partition(0, 0x11, 0x3f0000, 0x140000, b"Smart Home"),
  ])

  if current != table(existing):
    raise ValueError("Unexpected layout or checksum, refusing to prepare OTA partition")

  return table(existing + partition(0, 0x12, 0x530000, 0x180000, b"AgentDeck B"))


if __name__ == "__main__":
  parser = argparse.ArgumentParser(description=__doc__)
  parser.add_argument("current", type=Path, help="4096-byte partition table from flash offset 0x8000")
  parser.add_argument("candidate", type=Path, help="New output file to inspect before USB installation")
  args = parser.parse_args()
  candidate = prepare(args.current.read_bytes())

  with args.candidate.open("xb") as output:
    output.write(candidate)
