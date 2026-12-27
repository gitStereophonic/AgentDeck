import Foundation
import AVFAudio
import Speech

func transcribe() async throws -> String {
  let data = FileHandle.standardInput.readDataToEndOfFile()
  let frames = data.count / 2
  let locale = Locale(identifier: "ru_RU")

  guard await DictationTranscriber.installedLocales.contains(where: { $0.identifier == locale.identifier }),
        frames > 0, frames <= 480000, data.count % 2 == 0,
        let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: false),
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frames)),
        let samples = buffer.int16ChannelData?[0] else {
    exit(2)
  }

  buffer.frameLength = buffer.frameCapacity
  data.copyBytes(to: UnsafeMutableRawBufferPointer(start: samples, count: data.count))
  let module = DictationTranscriber(locale: locale, preset: .longDictation)
  let analyzer = SpeechAnalyzer(modules: [module])
  let input = AsyncStream<AnalyzerInput>.makeStream()
  let collector = Task {
    var text = ""

    for try await result in module.results {
      if result.isFinal {
        text += String(result.text.characters)
      }
    }

    return text.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  input.continuation.yield(AnalyzerInput(buffer: buffer))
  input.continuation.finish()
  _ = try await analyzer.analyzeSequence(input.stream)
  try await analyzer.finalizeAndFinishThroughEndOfInput()

  return try await collector.value
}

do {
  print(try await transcribe())
} catch {
  exit(1)
}
