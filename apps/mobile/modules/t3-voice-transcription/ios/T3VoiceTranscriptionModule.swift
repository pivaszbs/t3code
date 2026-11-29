import AudioToolbox
import ExpoModulesCore
import Foundation

private enum GemmaModuleError: LocalizedError {
  case recorderUnavailable
  case unsupportedMode(String)

  var errorDescription: String? {
    switch self {
    case .recorderUnavailable:
      return "The live voice recorder is no longer available."
    case .unsupportedMode(let mode):
      return "Unsupported Gemma voice mode: \(mode)."
    }
  }
}

public class T3VoiceTranscriptionModule: Module {
  private let lock = NSLock()
  private var recorders: [String: GemmaLiveVoiceRecorder] = [:]
  private var operations: [Int: Task<Void, Never>] = [:]

  public func definition() -> ModuleDefinition {
    Name("T3VoiceTranscription")

    Function("isAppleSpeechAvailable") {
      if #available(iOS 26, *) { return AppleSpeechEngine.isAvailable }
      return false
    }

    AsyncFunction("prepareAppleSpeech") { (locale: String) async throws -> String? in
      guard #available(iOS 26, *) else { throw CocoaError(.featureUnsupported) }
      do {
        return try await AppleSpeechEngine.prepare(locale)
      } catch AppleSpeechEngine.Failure.unsupportedLocale {
        return nil
      }
    }

    AsyncFunction("transcribeWithAppleSpeech") { (uri: URL, locale: String) async throws -> String in
      guard #available(iOS 26, *) else { throw CocoaError(.featureUnsupported) }
      return try await AppleSpeechEngine.transcribe(locale, file: uri)
    }

    AsyncFunction("decodeRecording") { (uri: URL) throws -> Data in
      guard uri.isFileURL else { throw CocoaError(.fileReadUnsupportedScheme) }
      var opened: ExtAudioFileRef?
      try check(ExtAudioFileOpenURL(uri as CFURL, &opened))
      guard let file = opened else { throw CocoaError(.fileReadCorruptFile) }
      defer { ExtAudioFileDispose(file) }
      var format = AudioStreamBasicDescription(
        mSampleRate: 16_000,
        mFormatID: kAudioFormatLinearPCM,
        mFormatFlags: kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked,
        mBytesPerPacket: 2,
        mFramesPerPacket: 1,
        mBytesPerFrame: 2,
        mChannelsPerFrame: 1,
        mBitsPerChannel: 16,
        mReserved: 0
      )
      let formatSize = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
      try check(
        ExtAudioFileSetProperty(file, kExtAudioFileProperty_ClientDataFormat, formatSize, &format)
      )
      var pcm = Data()
      var chunk = [Int16](repeating: 0, count: 8192)
      try chunk.withUnsafeMutableBytes { bytes in
        while true {
          var frames = UInt32(bytes.count / 2)
          var buffers = AudioBufferList(
            mNumberBuffers: 1,
            mBuffers: AudioBuffer(
              mNumberChannels: 1,
              mDataByteSize: UInt32(bytes.count),
              mData: bytes.baseAddress
            )
          )
          try check(ExtAudioFileRead(file, &frames, &buffers))
          if frames == 0 { break }
          let count = Int(frames) * 2
          guard pcm.count + count <= 16_000 * 2 * 301 else { throw CocoaError(.fileReadTooLarge) }
          pcm.append(contentsOf: bytes.prefix(count))
        }
      }
      guard !pcm.isEmpty else { throw CocoaError(.fileReadCorruptFile) }
      return pcm
    }

    Function("isGemmaSupported") {
      GemmaVoiceEngine.isSupported
    }

    Function("getGemmaModels") {
      GemmaModelStore.shared.listModels()
    }

    AsyncFunction("downloadGemmaModel") { (modelId: String) throws in
      try GemmaModelStore.shared.startDownload(modelId: modelId)
    }

    AsyncFunction("cancelGemmaModelDownload") { (modelId: String) in
      GemmaModelStore.shared.cancelDownload(modelId: modelId)
    }

    AsyncFunction("deleteGemmaModel") { (modelId: String) async throws in
      await GemmaVoiceEngine.shared.unload()
      try GemmaModelStore.shared.deleteModel(modelId: modelId)
    }

    AsyncFunction("unloadGemmaEngine") { () async in
      await GemmaVoiceEngine.shared.unload()
    }

    AsyncFunction("prepareGemma") { (id: Int, modelId: String, promise: Promise) in
      self.runCancellable(id: id, promise: promise) {
        guard GemmaVoiceEngine.isSupported else {
          throw GemmaVoiceEngineError.unsupportedPlatform
        }
        guard let modelPath = GemmaModelStore.shared.installedPath(for: modelId) else {
          throw GemmaVoiceEngineError.modelNotInstalled(modelId)
        }
        try await GemmaVoiceEngine.shared.ensureLoaded(modelId: modelId, modelPath: modelPath)
        return nil
      }
    }

    AsyncFunction("startGemmaLive") {
      (id: Int, uri: String, modelId: String, modeRaw: String, promise: Promise) in
      self.runCancellable(id: id, promise: promise) {
        guard GemmaVoiceEngine.isSupported else {
          throw GemmaVoiceEngineError.unsupportedPlatform
        }
        guard let mode = GemmaVoiceMode(rawValue: modeRaw) else {
          throw GemmaModuleError.unsupportedMode(modeRaw)
        }
        guard let modelPath = GemmaModelStore.shared.installedPath(for: modelId) else {
          throw GemmaVoiceEngineError.modelNotInstalled(modelId)
        }
        guard let recorder = self.recorder(for: uri), let stream = recorder.takeChunkStream()
        else {
          throw GemmaModuleError.recorderUnavailable
        }

        try await GemmaVoiceEngine.shared.ensureLoaded(modelId: modelId, modelPath: modelPath)

        var runningDraft = ""
        try await withTaskCancellationHandler {
          for await wavData in stream {
            try Task.checkCancellation()
            let updated = try await GemmaVoiceEngine.shared.processChunk(
              wavData: wavData,
              mode: mode,
              runningDraft: runningDraft.isEmpty ? nil : runningDraft
            )
            if !updated.isEmpty {
              runningDraft = updated
            }
          }
        } onCancel: {
          recorder.abortStream()
        }
        try Task.checkCancellation()
        return runningDraft
      }
    }

    AsyncFunction("cancelGemma") { (id: Int) async in
      let task = self.withLock { self.operations.removeValue(forKey: id) }
      task?.cancel()
      await GemmaVoiceEngine.shared.cancelCurrent()
    }

    Class("LiveVoiceRecorder", GemmaLiveVoiceRecorder.self) {
      Constructor { () -> GemmaLiveVoiceRecorder in
        let recorder = GemmaLiveVoiceRecorder()
        self.registerRecorder(recorder)
        return recorder
      }

      Property("uri") { (recorder: GemmaLiveVoiceRecorder) in
        recorder.uri
      }

      AsyncFunction("prepareToRecordAsync") { (recorder: GemmaLiveVoiceRecorder) throws in
        try recorder.prepareToRecordAsync()
      }

      Function("record") { (recorder: GemmaLiveVoiceRecorder, options: [String: Double]?) throws in
        try recorder.record(forDuration: options?["forDuration"])
      }

      AsyncFunction("stop") { (recorder: GemmaLiveVoiceRecorder) in
        recorder.stop()
      }

      Function("getStatus") { (recorder: GemmaLiveVoiceRecorder) -> [String: Any] in
        recorder.getStatus()
      }

      Function("getAvailableInputs") { (recorder: GemmaLiveVoiceRecorder) -> [[String: Any]] in
        recorder.getAvailableInputs()
      }

      AsyncFunction("setInput") { (recorder: GemmaLiveVoiceRecorder, uid: String) throws in
        try recorder.setInput(uid: uid)
      }

      Function("cancelInputSelection") { (recorder: GemmaLiveVoiceRecorder) in
        recorder.cancelInputSelection()
      }
    }

    OnDestroy {
      let activeTasks = self.withLock { () -> [Task<Void, Never>] in
        let values = Array(self.operations.values)
        self.operations.removeAll()
        self.recorders.removeAll()
        return values
      }
      for task in activeTasks {
        task.cancel()
      }
      Task {
        await GemmaVoiceEngine.shared.unload()
      }
    }
  }

  private func runCancellable(
    id: Int,
    promise: Promise,
    work: @escaping @Sendable () async throws -> String?
  ) {
    let task = Task {
      do {
        let result = try await work()
        self.clearOperation(id: id)
        promise.resolve(result)
      } catch is CancellationError {
        self.clearOperation(id: id)
        promise.reject("cancelled", "Voice processing was cancelled.")
      } catch let error as GemmaVoiceEngineError {
        self.clearOperation(id: id)
        switch error {
        case .unsupportedPlatform:
          promise.reject("unavailable", error.localizedDescription)
        case .modelNotInstalled:
          promise.reject("unavailable", error.localizedDescription)
        case .cancelled:
          promise.reject("cancelled", error.localizedDescription)
        case .engineNotLoaded:
          promise.reject("preparation-failed", error.localizedDescription)
        }
      } catch {
        self.clearOperation(id: id)
        promise.reject("transcription-failed", error.localizedDescription)
      }
    }
    withLock {
      operations[id] = task
    }
  }

  private func clearOperation(id: Int) {
    withLock {
      operations.removeValue(forKey: id)
    }
  }

  private func registerRecorder(_ recorder: GemmaLiveVoiceRecorder) {
    recorder.onRelease = { [weak self] recorderId in
      guard let self else { return }
      self.withLock {
        self.recorders.removeValue(forKey: recorderId)
      }
    }
    withLock {
      recorders[recorder.id] = recorder
    }
  }

  private func recorder(for uri: String) -> GemmaLiveVoiceRecorder? {
    withLock {
      recorders.values.first { $0.uri == uri }
    }
  }

  private func withLock<T>(_ body: () -> T) -> T {
    lock.lock()
    defer { lock.unlock() }
    return body()
  }
}

private func check(_ status: OSStatus) throws {
  guard status == noErr else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(status)) }
}
