import json
from pathlib import Path

Import("env")

source = Path(env.subst("$PROJECT_DIR")).parent / "simulator" / "shortcuts.js"
profiles = json.loads(source.read_text(encoding="utf-8").split("=", 1)[1])


def encode_caption(value, limit):
  if not 0 < len(value) <= limit:
    raise ValueError(f"Invalid shortcut width: {value}")

  encoded = []

  for char in value:
    if "А" <= char <= "я":
      encoded.append(ord(char) - ord("А") + 128)
    elif " " <= char <= "~":
      encoded.append(ord(char))
    else:
      raise ValueError(f"Unsupported shortcut character: {char}")

  return '"' + "".join(f"\\{code:03o}" for code in encoded) + '"'


keys = "ygdcpbtmansx34567890"
rows = [f'static const char macroKeys[] = "{keys}";', "static const char* const shortcuts[2][20] = {"]

for name in ("Claude", "Codex"):
  profile = profiles[name]
  expected = keys if name == "Claude" else keys[:12]

  if set(profile) != set(expected):
    raise ValueError(f"Invalid shortcut keys for {name}")

  rows.append("  {")

  for key in expected:
    rows.append("    " + encode_caption(profile[key], 36) + ",")

  rows.append("  },")

rows.append("};")
folder = Path(env.subst("$BUILD_DIR")) / "generated"
folder.mkdir(parents=True, exist_ok=True)
header = folder / "shortcuts.h"
content = "\n".join(rows) + "\n"

if not header.exists() or header.read_text() != content:
  header.write_text(content)

env.Append(CPPPATH=[str(folder)])
