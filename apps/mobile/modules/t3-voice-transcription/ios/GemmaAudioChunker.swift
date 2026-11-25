import Foundation

/// Buffers 16 kHz mono Int16 PCM samples and slices speech on natural pauses (<= 24 s max)
/// so Gemma 4 can process finished chunks in parallel while the user keeps speaking.
final class GemmaAudioChunker {
  static let sampleRate = 16_000
  static let speechThresholdDbfs: Float = -42.0
  static let minSpeechSamples = 2_400 // 0.15 s
  static let minChunkBeforePauseSamples = 48_000 // 3.0 s
  static let pauseSplitSilenceSamples = 17_600 // 1.1 s
  static let maxChunkSamples = 384_000 // 24.0 s (below Gemma 4's 30 s limit)
  static let preRollCapacity = 4_000 // 0.25 s

  private var preRoll: [Int16] = []
  private var activeBuffer: [Int16] = []
  private var hasSpeech = false
  private var speechSamples = 0
  private var trailingSilenceSamples = 0

  func reset() {
    preRoll.removeAll(keepingCapacity: true)
    activeBuffer.removeAll(keepingCapacity: true)
    hasSpeech = false
    speechSamples = 0
    trailingSilenceSamples = 0
  }

  func append(samples: [Int16]) -> (dbfs: Float, completedWav: Data?) {
    guard !samples.isEmpty else {
      return (-160.0, nil)
    }

    let dbfs = Self.computeDbfs(samples: samples)
    let isSpeech = dbfs > Self.speechThresholdDbfs

    if !hasSpeech {
      if isSpeech {
        hasSpeech = true
        if !preRoll.isEmpty {
          activeBuffer.append(contentsOf: preRoll)
          preRoll.removeAll(keepingCapacity: true)
        }
        activeBuffer.append(contentsOf: samples)
        speechSamples += samples.count
        trailingSilenceSamples = 0
      } else {
        appendPreRoll(samples)
      }
    } else {
      activeBuffer.append(contentsOf: samples)
      if isSpeech {
        speechSamples += samples.count
        trailingSilenceSamples = 0
      } else {
        trailingSilenceSamples += samples.count
      }
    }

    let pauseReady =
      hasSpeech &&
      speechSamples >= Self.minChunkBeforePauseSamples &&
      trailingSilenceSamples >= Self.pauseSplitSilenceSamples
    let maxReached = hasSpeech && activeBuffer.count >= Self.maxChunkSamples

    if pauseReady || maxReached {
      let wav = Self.encodeWav(pcm16: activeBuffer, sampleRate: Self.sampleRate)
      reset()
      return (dbfs, wav)
    }

    return (dbfs, nil)
  }

  func finish() -> Data? {
    defer { reset() }
    guard hasSpeech, speechSamples >= Self.minSpeechSamples, !activeBuffer.isEmpty else {
      return nil
    }
    return Self.encodeWav(pcm16: activeBuffer, sampleRate: Self.sampleRate)
  }

  private func appendPreRoll(_ samples: [Int16]) {
    preRoll.append(contentsOf: samples)
    let excess = preRoll.count - Self.preRollCapacity
    if excess > 0 {
      preRoll.removeFirst(excess)
    }
  }

  static func computeDbfs(samples: [Int16]) -> Float {
    guard !samples.isEmpty else { return -160.0 }
    var sumSquares: Double = 0.0
    for sample in samples {
      let normalized = Double(sample) / 32768.0
      sumSquares += normalized * normalized
    }
    let rms = sqrt(sumSquares / Double(samples.count))
    guard rms > 1e-8 else { return -160.0 }
    return Float(max(-160.0, min(0.0, 20.0 * log10(rms))))
  }

  static func encodeWav(pcm16: [Int16], sampleRate: Int = 16_000) -> Data {
    let dataSize = UInt32(pcm16.count * MemoryLayout<Int16>.size)
    let chunkSize = UInt32(36) + dataSize
    let channels: UInt16 = 1
    let bitsPerSample: UInt16 = 16
    let sampleRate32 = UInt32(sampleRate)
    let byteRate = sampleRate32 * UInt32(channels) * UInt32(bitsPerSample / 8)
    let blockAlign = channels * (bitsPerSample / 8)

    var data = Data(capacity: 44 + Int(dataSize))
    data.append(contentsOf: Array("RIFF".utf8))
    appendLittleEndian(&data, chunkSize)
    data.append(contentsOf: Array("WAVE".utf8))
    data.append(contentsOf: Array("fmt ".utf8))
    appendLittleEndian(&data, UInt32(16))
    appendLittleEndian(&data, UInt16(1))
    appendLittleEndian(&data, channels)
    appendLittleEndian(&data, sampleRate32)
    appendLittleEndian(&data, byteRate)
    appendLittleEndian(&data, blockAlign)
    appendLittleEndian(&data, bitsPerSample)
    data.append(contentsOf: Array("data".utf8))
    appendLittleEndian(&data, dataSize)

    pcm16.withUnsafeBytes { rawBuffer in
      if let baseAddress = rawBuffer.baseAddress {
        data.append(baseAddress.assumingMemoryBound(to: UInt8.self), count: rawBuffer.count)
      }
    }
    return data
  }

  private static func appendLittleEndian<T: FixedWidthInteger>(_ data: inout Data, _ value: T) {
    var little = value.littleEndian
    withUnsafeBytes(of: &little) { bytes in
      if let baseAddress = bytes.baseAddress {
        data.append(baseAddress.assumingMemoryBound(to: UInt8.self), count: bytes.count)
      }
    }
  }
}
