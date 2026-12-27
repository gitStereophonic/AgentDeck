import json
import sys
from pathlib import Path

import mlx.core as mx
import numpy as np
from mlx_whisper.transcribe import ModelHolder, transcribe


model = str(Path(sys.argv[1]).resolve(strict=True))
terms = Path(__file__).with_name("whisper-terms.txt").read_text(encoding="utf-8")
prompt = ", ".join(line.strip() for line in terms.splitlines() if line.strip())
# Keep model weights resident without retaining all temporary GPU buffers
mx.set_cache_limit(256 * 1024 * 1024)
ModelHolder.get_model(model, mx.float16)


def recognize(pcm):
  samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
  result = transcribe(
    samples,
    path_or_hf_repo=model,
    language="ru",
    initial_prompt=prompt + "." if prompt else None,
    temperature=0.0,
    condition_on_previous_text=False,
    verbose=None,
  )

  # A confident text prediction can still come from non-speech audio
  if all(segment["no_speech_prob"] >= 0.5 for segment in result["segments"]):
    return ""

  return result["text"].strip()


def serve():
  stream = sys.stdin.buffer

  while header := stream.read(4):
    length = int.from_bytes(header, "little")

    if len(header) != 4 or not 3200 <= length <= 960000 or length % 2:
      raise ValueError("Invalid PCM length")

    pcm = stream.read(length)

    if len(pcm) != length:
      return

    print(json.dumps(recognize(pcm)), flush=True)
    del pcm


serve()
