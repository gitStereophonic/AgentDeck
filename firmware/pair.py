import json
import os
import re
import secrets
import ssl
import subprocess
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
funnel = folder / "funnel"
host = ""
roots = ""
ota = {"version": 0, "tag": "AgentDeck-ADV/local", "publicKey": ""}

if funnel.exists():
  import certifi

  host = funnel.read_text().strip().lower().rstrip(".")

  if not re.fullmatch(r"[a-z0-9-]{1,63}\.[a-z0-9-]{1,63}\.ts\.net", host):
    raise ValueError("Expected a Tailscale Funnel DNS name without scheme or port")

  context = ssl.create_default_context(cafile=certifi.where())

  for cert, der in zip(context.get_ca_certs(), context.get_ca_certs(binary_form=True)):
    subject = dict(item for row in cert["subject"] for item in row)

    if subject.get("commonName") in {"ISRG Root X1", "ISRG Root X2"}:
      roots += ssl.DER_cert_to_PEM_cert(der)

  if not roots:
    raise ValueError("No Let's Encrypt trust roots in the PlatformIO CA bundle")

  release = folder.parent / "release.mjs"
  ota = json.loads(subprocess.check_output(["node", str(release), "prepare"]))

source += f'static const char funnelHost[] = "{host}";\n'
source += f'static const char funnelRoots[] = R"PEM({roots})PEM";\n'
source += f'static constexpr unsigned int otaVersion = {ota["version"]};\n'
series = ota.get("series", {"major": 0, "first": 0})
source += f'static constexpr unsigned int otaMajor = {series["major"]};\n'
source += f'static constexpr unsigned int otaFirstBuild = {series["first"]};\n'
source += f'static const char otaTag[] = "{ota["tag"]}";\n'
source += f'static const char otaPublicKey[] = R"PEM({ota["publicKey"]})PEM";\n'

if not header.exists() or header.read_text() != source:
  header.write_text(source)

env.Append(CPPPATH=[str(folder)])
