class MonoRecorder extends AudioWorkletProcessor {
  samples = new Int16Array(1600)
  length = 0

  process(inputs) {
    const input = inputs[0][0]

    if (input) {
      for (const value of input) {
        this.samples[this.length++] = Math.round(Math.min(1, Math.max(-1, value)) * 32767)

        if (this.length === this.samples.length) {
          this.port.postMessage(this.samples)
          this.length = 0
        }
      }
    }

    return true
  }
}

registerProcessor('mono-recorder', MonoRecorder)
