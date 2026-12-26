import os
import secrets
from pathlib import Path

Import("env")
folder = Path(env["PROJECT_DIR"]) / ".agentdeck"
folder.mkdir(mode=0o700, exist_ok=True)
key = folder / "key"

if not key.exists():
  with key.open("xb") as f:
    os.fchmod(f.fileno(), 0o600)
    f.write(secrets.token_bytes(32))

data = key.read_bytes()

if len(data) != 32:
  raise ValueError("Invalid AgentDeck pairing key")

header = folder / "pair.h"
source = "static const unsigned char pairKey[32] = {" + ",".join(map(str, data)) + "};\n"

if not header.exists() or header.read_text() != source:
  header.write_text(source)

env.Append(CPPPATH=[str(folder)])
