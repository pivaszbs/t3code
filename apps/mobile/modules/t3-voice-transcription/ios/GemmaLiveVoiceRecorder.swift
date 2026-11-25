import AVFoundation
import ExpoModulesCore
import Foundation

private let recordingStatusEvent = "recordingStatusUpdate"

final class GemmaLiveVoiceRecorder: SharedObject, @unchecked Sendable {
  let id = UUID().uuidString
  var onRelease: ((String) -> Void)?

  private let audioQueue = DispatchQueue(label: "com.t3tools.gemma.audio", qos: .userInitiated)
  private let chunker = GemmaAudioChunker()

  private var audioEngine: AVAudioEngine?
  private var converter: AVAudioConverter?
  private var targetFormat: AVAudioFormat?
  private var streamContinuation: AsyncStream<Data>.Continuation?
  private var activeStream: AsyncStream<Data>?
  private var durationWorkItem: DispatchWorkItem?
  private var notificationTokens: [NSObjectProtocol] = []

  private var isPrepared = false
  private var isRecording = false
  private var currentUri: String?
  private var startedAtUptime: TimeInterval = 0
  private var latestMetering: Float = -160.0

  var uri: String? {
    audioQueue.sync { currentUri }
  }

  func prepareToRecordAsync() throws {
    try audioQueue.sync {
      if isRecording {
        stopLocked(emitFinished: false, errorMessage: nil, mediaServicesDidReset: false)
      }
      chunker.reset()
      var capturedContinuation: AsyncStream<Data>.Continuation?
      let stream = AsyncStream<Data> { continuation in
        capturedContinuation = continuation
      }
      streamContinuation = capturedContinuation
      activeStream = stream
      currentUri = "gemma-live://\(UUID().uuidString)"
      startedAtUptime = 0
      latestMetering = -160.0
      isPrepared = true
    }
  }

  func record(forDuration seconds: Double?) throws {
    try audioQueue.sync {
      guard isPrepared, !isRecording else {
        throw NSError(
          domain: "T3VoiceTranscription",
          code: 1,
          userInfo: [NSLocalizedDescriptionKey: "The voice recorder is not prepared."]
        )
      }

      let engine = AVAudioEngine()
      let inputNode = engine.inputNode
      let hardwareFormat = inputNode.outputFormat(forBus: 0)
      guard hardwareFormat.sampleRate > 0, hardwareFormat.channelCount > 0 else {
        throw NSError(
          domain: "T3VoiceTranscription",
          code: 2,
          userInfo: [NSLocalizedDescriptionKey: "No active microphone input format is available."]
        )
      }

      guard let pcm16Format = AVAudioFormat(
        commonFormat: .pcmFormatInt16,
        sampleRate: Double(GemmaAudioChunker.sampleRate),
        channels: 1,
        interleaved: true
      ) else {
        throw NSError(
          domain: "T3VoiceTranscription",
          code: 3,
          userInfo: [NSLocalizedDescriptionKey: "Could not initialize 16 kHz audio format."]
        )
      }

      let needsConversion =
        hardwareFormat.sampleRate != pcm16Format.sampleRate ||
        hardwareFormat.channelCount != pcm16Format.channelCount ||
        hardwareFormat.commonFormat != pcm16Format.commonFormat

      let audioConverter: AVAudioConverter?
      if needsConversion {
        guard let created = AVAudioConverter(from: hardwareFormat, to: pcm16Format) else {
          throw NSError(
            domain: "T3VoiceTranscription",
            code: 4,
            userInfo: [NSLocalizedDescriptionKey: "Could not configure audio resampler."]
          )
        }
        audioConverter = created
      } else {
        audioConverter = nil
      }

      converter = audioConverter
      targetFormat = pcm16Format
      audioEngine = engine

      let bufferSize = AVAudioFrameCount(max(1024, hardwareFormat.sampleRate * 0.08))
      inputNode.installTap(onBus: 0, bufferSize: bufferSize, format: hardwareFormat) {
        [weak self] buffer, _ in
        guard let self else { return }
        guard let copied = Self.copyBuffer(buffer) else { return }
        self.audioQueue.async {
          self.handleAudioBufferLocked(copied)
        }
      }

      registerSessionObserversLocked()
      engine.prepare()
      try engine.start()

      startedAtUptime = ProcessInfo.processInfo.systemUptime
      isRecording = true

      if let seconds, seconds > 0 {
        let workItem = DispatchWorkItem { [weak self] in
          guard let self else { return }
          self.audioQueue.async {
            guard self.isRecording else { return }
            self.stopLocked(emitFinished: true, errorMessage: nil, mediaServicesDidReset: false)
          }
        }
        durationWorkItem = workItem
        audioQueue.asyncAfter(deadline: .now() + seconds, execute: workItem)
      }
    }
  }

  func stop() {
    audioQueue.sync {
      stopLocked(emitFinished: false, errorMessage: nil, mediaServicesDidReset: false)
    }
  }

  func abortStream() {
    audioQueue.async {
      self.stopLocked(emitFinished: false, errorMessage: nil, mediaServicesDidReset: false)
    }
  }

  func takeChunkStream() -> AsyncStream<Data>? {
    audioQueue.sync {
      let stream = activeStream
      activeStream = nil
      return stream
    }
  }

  func getStatus() -> [String: Any] {
    audioQueue.sync {
      let durationMillis: Int
      if isRecording, startedAtUptime > 0 {
        durationMillis = max(0, Int((ProcessInfo.processInfo.systemUptime - startedAtUptime) * 1000))
      } else {
        durationMillis = 0
      }
      return [
        "isRecording": isRecording,
        "durationMillis": durationMillis,
        "metering": Double(latestMetering),
        "url": currentUri ?? NSNull(),
      ]
    }
  }

  func getAvailableInputs() -> [[String: Any]] {
    let inputs = AVAudioSession.sharedInstance().availableInputs ?? []
    return inputs.map { port in
      [
        "uid": port.uid,
        "name": port.portName,
        "type": port.portType.rawValue,
      ]
    }
  }

  func setInput(uid: String) throws {
    let session = AVAudioSession.sharedInstance()
    guard let match = (session.availableInputs ?? []).first(where: { $0.uid == uid }) else {
      throw NSError(
        domain: "T3VoiceTranscription",
        code: 5,
        userInfo: [NSLocalizedDescriptionKey: "Preferred microphone is unavailable."]
      )
    }
    try session.setPreferredInput(match)
  }

  func cancelInputSelection() {}

  override func sharedObjectWillRelease() {
    onRelease?(id)
    audioQueue.sync {
      stopLocked(emitFinished: false, errorMessage: nil, mediaServicesDidReset: false)
    }
    super.sharedObjectWillRelease()
  }

  private func handleAudioBufferLocked(_ inputBuffer: AVAudioPCMBuffer) {
    guard isRecording else { return }
    let samples = convertToInt16SamplesLocked(inputBuffer)
    guard !samples.isEmpty else { return }
    let result = chunker.append(samples: samples)
    latestMetering = result.dbfs
    if let wav = result.completedWav {
      streamContinuation?.yield(wav)
    }
  }

  private func convertToInt16SamplesLocked(_ inputBuffer: AVAudioPCMBuffer) -> [Int16] {
    guard let targetFormat else { return [] }
    guard let converter else {
      return Self.extractInt16Samples(from: inputBuffer)
    }

    let ratio = targetFormat.sampleRate / inputBuffer.format.sampleRate
    let capacity = max(1, AVAudioFrameCount(Double(inputBuffer.frameLength) * ratio + 32.0))
    guard let outputBuffer = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: capacity)
    else {
      return []
    }

    var consumed = false
    var conversionError: NSError?
    let status = converter.convert(to: outputBuffer, error: &conversionError) { _, outStatus in
      if consumed {
        outStatus.pointee = .noDataNow
        return nil
      }
      consumed = true
      outStatus.pointee = .haveData
      return inputBuffer
    }
    guard conversionError == nil, status != .error else {
      return []
    }
    return Self.extractInt16Samples(from: outputBuffer)
  }

  private func stopLocked(
    emitFinished: Bool,
    errorMessage: String?,
    mediaServicesDidReset: Bool
  ) {
    durationWorkItem?.cancel()
    durationWorkItem = nil
    unregisterSessionObserversLocked()

    if let audioEngine {
      audioEngine.inputNode.removeTap(onBus: 0)
      if audioEngine.isRunning {
        audioEngine.stop()
      }
    }
    audioEngine = nil
    converter = nil
    targetFormat = nil

    let wasActive = isRecording || isPrepared
    isRecording = false
    isPrepared = false

    if errorMessage == nil, let finalWav = chunker.finish() {
      streamContinuation?.yield(finalWav)
    } else {
      chunker.reset()
    }
    streamContinuation?.finish()
    streamContinuation = nil
    activeStream = nil

    if emitFinished, wasActive {
      var payload: [String: Any] = [
        "id": id,
        "isFinished": true,
        "hasError": errorMessage != nil,
        "url": currentUri ?? NSNull(),
      ]
      if let errorMessage {
        payload["error"] = errorMessage
      }
      if mediaServicesDidReset {
        payload["mediaServicesDidReset"] = true
      }
      emit(event: recordingStatusEvent, payload: payload)
    }
  }

  private func registerSessionObserversLocked() {
    unregisterSessionObserversLocked()
    let center = NotificationCenter.default
    let interruption = center.addObserver(
      forName: AVAudioSession.interruptionNotification,
      object: AVAudioSession.sharedInstance(),
      queue: nil
    ) { [weak self] notification in
      guard let self else { return }
      let rawType = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
      guard rawType == AVAudioSession.InterruptionType.began.rawValue else { return }
      self.audioQueue.async {
        guard self.isRecording else { return }
        self.stopLocked(
          emitFinished: true,
          errorMessage: "Voice recording was interrupted.",
          mediaServicesDidReset: false
        )
      }
    }
    let reset = center.addObserver(
      forName: AVAudioSession.mediaServicesWereResetNotification,
      object: AVAudioSession.sharedInstance(),
      queue: nil
    ) { [weak self] _ in
      guard let self else { return }
      self.audioQueue.async {
        guard self.isRecording || self.isPrepared else { return }
        self.stopLocked(
          emitFinished: true,
          errorMessage: "Audio services were reset by the system.",
          mediaServicesDidReset: true
        )
      }
    }
    notificationTokens = [interruption, reset]
  }

  private func unregisterSessionObserversLocked() {
    let center = NotificationCenter.default
    for token in notificationTokens {
      center.removeObserver(token)
    }
    notificationTokens.removeAll()
  }

  private static func extractInt16Samples(from buffer: AVAudioPCMBuffer) -> [Int16] {
    let count = Int(buffer.frameLength)
    guard count > 0, let channelData = buffer.int16ChannelData?[0] else {
      return []
    }
    return Array(UnsafeBufferPointer(start: channelData, count: count))
  }

  private static func copyBuffer(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
    guard
      let copy = AVAudioPCMBuffer(pcmFormat: buffer.format, frameCapacity: buffer.frameLength)
    else {
      return nil
    }
    copy.frameLength = buffer.frameLength
    let channels = Int(buffer.format.channelCount)
    let frames = Int(buffer.frameLength)
    if let src = buffer.floatChannelData, let dst = copy.floatChannelData {
      for channel in 0..<channels {
        dst[channel].update(from: src[channel], count: frames)
      }
      return copy
    }
    if let src = buffer.int16ChannelData, let dst = copy.int16ChannelData {
      for channel in 0..<channels {
        dst[channel].update(from: src[channel], count: frames)
      }
      return copy
    }
    return nil
  }
}
