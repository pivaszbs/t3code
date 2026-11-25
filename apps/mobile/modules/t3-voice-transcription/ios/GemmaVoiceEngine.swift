import Foundation
import UIKit

#if canImport(LiteRTLM)
import LiteRTLM
#endif

enum GemmaVoiceMode: String {
  case intent
  case transcript
}

enum GemmaVoiceEngineError: LocalizedError {
  case unsupportedPlatform
  case modelNotInstalled(String)
  case engineNotLoaded
  case cancelled

  var errorDescription: String? {
    switch self {
    case .unsupportedPlatform:
      return "Gemma 4 on-device voice requires a physical iPhone with LiteRTLM support."
    case .modelNotInstalled(let modelId):
      return "Download \(modelId) in Settings → Voice before dictating with Gemma 4."
    case .engineNotLoaded:
      return "The Gemma 4 engine is not initialized."
    case .cancelled:
      return "Voice processing was cancelled."
    }
  }
}

private final class ActiveConversationHolder: @unchecked Sendable {
  private let lock = NSLock()
  #if canImport(LiteRTLM)
  private var conversation: Conversation?
  #endif

  #if canImport(LiteRTLM)
  func set(_ conversation: Conversation?) {
    lock.lock()
    self.conversation = conversation
    lock.unlock()
  }

  func cancel() {
    lock.lock()
    let current = conversation
    lock.unlock()
    try? current?.cancel()
  }
  #else
  func cancel() {}
  #endif
}

private final class LifecycleObserverBox: @unchecked Sendable {
  private var tokens: [NSObjectProtocol] = []

  func observe(onUnload: @escaping @Sendable () -> Void) {
    let center = NotificationCenter.default
    let backgroundToken = center.addObserver(
      forName: UIApplication.didEnterBackgroundNotification,
      object: nil,
      queue: nil
    ) { _ in
      onUnload()
    }
    let memoryToken = center.addObserver(
      forName: UIApplication.didReceiveMemoryWarningNotification,
      object: nil,
      queue: nil
    ) { _ in
      onUnload()
    }
    tokens = [backgroundToken, memoryToken]
  }

  deinit {
    let center = NotificationCenter.default
    for token in tokens {
      center.removeObserver(token)
    }
  }
}

actor GemmaVoiceEngine {
  static let shared = GemmaVoiceEngine()

  static var isSupported: Bool {
    #if canImport(LiteRTLM)
    return true
    #else
    return false
    #endif
  }

  private let conversationHolder = ActiveConversationHolder()
  private let lifecycleObserver = LifecycleObserverBox()

  #if canImport(LiteRTLM)
  private var engine: Engine?
  private var loadedModelId: String?
  #endif

  private init() {
    lifecycleObserver.observe {
      Task {
        await GemmaVoiceEngine.shared.unload()
      }
    }
  }

  func ensureLoaded(modelId: String, modelPath: String) async throws {
    #if canImport(LiteRTLM)
    if loadedModelId == modelId, let existing = engine, await existing.isInitialized() {
      return
    }
    unload()

    let cacheUrl = try cacheDirectory()
    do {
      let gpuEngine = try makeEngine(modelPath: modelPath, audioBackend: .gpu, cacheUrl: cacheUrl)
      try await Task.detached(priority: .userInitiated) {
        try await gpuEngine.initialize()
      }.value
      engine = gpuEngine
      loadedModelId = modelId
    } catch {
      let fallbackEngine = try makeEngine(
        modelPath: modelPath,
        audioBackend: .cpu(),
        cacheUrl: cacheUrl
      )
      try await Task.detached(priority: .userInitiated) {
        try await fallbackEngine.initialize()
      }.value
      engine = fallbackEngine
      loadedModelId = modelId
    }
    #else
    throw GemmaVoiceEngineError.unsupportedPlatform
    #endif
  }

  func processChunk(
    wavData: Data,
    mode: GemmaVoiceMode,
    runningDraft: String?
  ) async throws -> String {
    #if canImport(LiteRTLM)
    guard let engine, await engine.isInitialized() else {
      throw GemmaVoiceEngineError.engineNotLoaded
    }
    try Task.checkCancellation()

    let samplerConfig = try SamplerConfig(topK: 40, topP: 0.95, temperature: 0.2)
    let conversationConfig = ConversationConfig(
      systemMessage: Message(Self.systemPrompt(for: mode), role: .system),
      samplerConfig: samplerConfig,
      thinkingConfig: ThinkingConfig(enableThinking: false)
    )
    let conversation = try await engine.createConversation(with: conversationConfig)
    conversationHolder.set(conversation)
    defer { conversationHolder.set(nil) }

    let prompt = Self.chunkUserPrompt(mode: mode, runningDraft: runningDraft)

    let text = try await Task.detached(priority: .userInitiated) {
      let message = Message(contents: [.audioData(wavData), .text(prompt)], role: .user)
      let response = try await conversation.sendMessage(
        message,
        maxOutputTokens: 512,
        thinkingConfig: ThinkingConfig(enableThinking: false)
      )
      return response.toString.trimmingCharacters(in: .whitespacesAndNewlines)
    }.value

    try Task.checkCancellation()
    return text
    #else
    throw GemmaVoiceEngineError.unsupportedPlatform
    #endif
  }

  func cancelCurrent() {
    conversationHolder.cancel()
  }

  func unload() {
    conversationHolder.cancel()
    conversationHolder.set(nil)
    #if canImport(LiteRTLM)
    engine = nil
    loadedModelId = nil
    #endif
  }

  #if canImport(LiteRTLM)
  private func makeEngine(
    modelPath: String,
    audioBackend: Backend,
    cacheUrl: URL
  ) throws -> Engine {
    let config = try EngineConfig(
      modelPath: modelPath,
      backend: .gpu,
      visionBackend: nil,
      audioBackend: audioBackend,
      maxNumTokens: 3072,
      cacheDir: cacheUrl.path
    )
    return Engine(engineConfig: config)
  }
  #endif

  private func cacheDirectory() throws -> URL {
    guard
      let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
    else {
      throw GemmaModelStoreError.storageUnavailable
    }
    let dir = caches.appendingPathComponent("T3GemmaCache", isDirectory: true)
    if !FileManager.default.fileExists(atPath: dir.path) {
      try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    }
    return dir
  }

  private static func systemPrompt(for mode: GemmaVoiceMode) -> String {
    switch mode {
    case .intent:
      return """
        You convert spoken user audio into a clean, ready-to-send prompt for a coding assistant. \
        The speaker naturally mixes Russian and English (code-switching) and may use technical terms, \
        file names, commands, or loanwords. Preserve the original language(s) and keep English technical \
        words, identifiers, and phrases in Latin script (never transliterate English into Cyrillic). \
        Listen closely to vocal intonation, pauses, hesitation, emphasis, and self-corrections: drop \
        filler words and aborted false starts, keep only the final intended request, and reflect meaningful \
        vocal nuance in the phrasing. Only if vocal tone carries non-obvious signal (such as frustration, \
        uncertainty, or urgency), append a brief final line `[Tone: ...]`. Output ONLY the resulting prompt text.
        """
    case .transcript:
      return """
        You transcribe bilingual spoken audio accurately and detect vocal tone and intent. \
        The speaker may switch freely between Russian and English mid-sentence. Transcribe Russian in \
        Cyrillic and English words, code identifiers, or technical terms in Latin script without \
        translating. Preserve the speaker's meaning across self-corrections. After the transcript, \
        add one concise final line `[Tone & Intent: ...]` summarizing vocal intonation, hesitation, \
        urgency, or certainty. Output ONLY the transcript and that final line.
        """
    }
  }

  private static func chunkUserPrompt(mode: GemmaVoiceMode, runningDraft: String?) -> String {
    guard let runningDraft, !runningDraft.isEmpty else {
      switch mode {
      case .intent:
        return "Convert this audio clip into a clean prompt reflecting the speaker's intent and tone."
      case .transcript:
        return "Transcribe this audio clip accurately with a final `[Tone & Intent: ...]` line."
      }
    }

    switch mode {
    case .intent:
      return """
        Previous understood prompt so far:
        \"\"\"
        \(runningDraft)
        \"\"\"

        Listen to this next audio continuation. Update and merge it with the previous draft, \
        applying any self-corrections, reversals, or tone shifts from the new audio. \
        Output ONLY the single updated ready-to-send prompt.
        """
    case .transcript:
      return """
        Previous transcript so far:
        \"\"\"
        \(runningDraft)
        \"\"\"

        Listen to this next audio continuation. Merge the new spoken words smoothly onto the \
        transcript and update the single final `[Tone & Intent: ...]` line for the whole message. \
        Output ONLY the combined transcript and that final line.
        """
    }
  }
}
