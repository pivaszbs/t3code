import Foundation

struct GemmaModelSpec {
  let id: String
  let name: String
  let description: String
  let downloadUrl: URL
  let expectedBytes: Int64
  let filename: String
}

private struct GemmaDownloadProgress {
  var task: URLSessionDownloadTask
  var downloadedBytes: Int64
  var totalBytes: Int64
}

enum GemmaModelStoreError: LocalizedError {
  case unknownModel(String)
  case invalidDownload(String)
  case storageUnavailable

  var errorDescription: String? {
    switch self {
    case .unknownModel(let id):
      return "Unknown on-device model: \(id)."
    case .invalidDownload(let reason):
      return reason
    case .storageUnavailable:
      return "Could not access device storage for on-device models."
    }
  }
}

final class GemmaModelStore: NSObject, URLSessionDownloadDelegate, @unchecked Sendable {
  static let shared = GemmaModelStore()

  static let catalog: [GemmaModelSpec] = {
    let e4bUrl = URL(
      string:
        "https://huggingface.co/litert-community/gemma-4-E4B-it-litert-lm/resolve/main/gemma-4-E4B-it.litertlm"
    )
    let e2bUrl = URL(
      string:
        "https://huggingface.co/litert-community/gemma-4-E2B-it-litert-lm/resolve/main/gemma-4-E2B-it.litertlm"
    )
    var specs: [GemmaModelSpec] = []
    if let e4bUrl {
      specs.append(
        GemmaModelSpec(
          id: "gemma-4-e4b",
          name: "Gemma 4 E4B",
          description: "Best Russian & English code-switching and intonation",
          downloadUrl: e4bUrl,
          expectedBytes: 3_654_000_000,
          filename: "gemma-4-e4b-it.litertlm"
        )
      )
    }
    if let e2bUrl {
      specs.append(
        GemmaModelSpec(
          id: "gemma-4-e2b",
          name: "Gemma 4 E2B",
          description: "Faster and lighter bilingual audio model",
          downloadUrl: e2bUrl,
          expectedBytes: 2_585_000_000,
          filename: "gemma-4-e2b-it.litertlm"
        )
      )
    }
    return specs
  }()

  private static let minimumValidModelBytes: Int64 = 100_000_000

  private let lock = NSLock()
  private var downloads: [String: GemmaDownloadProgress] = [:]
  private var errors: [String: String] = [:]
  private var session: URLSession?

  override private init() {
    super.init()
  }

  func listModels() -> [[String: Any]] {
    let directory = try? modelsDirectory()
    return Self.catalog.map { spec in
      let installedBytes = installedFileSize(for: spec, in: directory)
      let progress = withLock { downloads[spec.id] }
      let error = withLock { errors[spec.id] }
      let state: String
      let downloadedBytes: Int64
      let totalBytes: Int64

      if let progress {
        state = "downloading"
        downloadedBytes = progress.downloadedBytes
        totalBytes = progress.totalBytes
      } else if let installedBytes {
        state = "installed"
        downloadedBytes = installedBytes
        totalBytes = installedBytes
      } else {
        state = "not-installed"
        downloadedBytes = 0
        totalBytes = spec.expectedBytes
      }

      var entry: [String: Any] = [
        "id": spec.id,
        "name": spec.name,
        "description": spec.description,
        "sizeBytes": totalBytes,
        "state": state,
        "downloadedBytes": downloadedBytes,
        "totalBytes": totalBytes,
      ]
      if let error {
        entry["error"] = error
      }
      return entry
    }
  }

  func installedPath(for modelId: String) -> String? {
    guard let spec = spec(for: modelId), let directory = try? modelsDirectory() else {
      return nil
    }
    let url = directory.appendingPathComponent(spec.filename, isDirectory: false)
    guard installedFileSize(for: spec, in: directory) != nil else {
      return nil
    }
    return url.path
  }

  func startDownload(modelId: String) throws {
    guard let spec = spec(for: modelId) else {
      throw GemmaModelStoreError.unknownModel(modelId)
    }
    let directory = try ensureModelsDirectory()
    if installedFileSize(for: spec, in: directory) != nil {
      withLock {
        errors.removeValue(forKey: modelId)
      }
      return
    }

    withLock {
      if downloads[modelId] != nil {
        return
      }
      errors.removeValue(forKey: modelId)
      let urlSession = getOrCreateSessionLocked()
      let task = urlSession.downloadTask(with: spec.downloadUrl)
      task.taskDescription = modelId
      downloads[modelId] = GemmaDownloadProgress(
        task: task,
        downloadedBytes: 0,
        totalBytes: spec.expectedBytes
      )
      task.resume()
    }
  }

  func cancelDownload(modelId: String) {
    let task = withLock { () -> URLSessionDownloadTask? in
      errors.removeValue(forKey: modelId)
      return downloads.removeValue(forKey: modelId)?.task
    }
    task?.cancel()
  }

  func deleteModel(modelId: String) throws {
    cancelDownload(modelId: modelId)
    guard let spec = spec(for: modelId) else {
      throw GemmaModelStoreError.unknownModel(modelId)
    }
    let directory = try modelsDirectory()
    let fileUrl = directory.appendingPathComponent(spec.filename, isDirectory: false)
    if FileManager.default.fileExists(atPath: fileUrl.path) {
      try FileManager.default.removeItem(at: fileUrl)
    }
    withLock {
      errors.removeValue(forKey: modelId)
    }
  }

  func urlSession(
    _ session: URLSession,
    downloadTask: URLSessionDownloadTask,
    didWriteData bytesWritten: Int64,
    totalBytesWritten: Int64,
    totalBytesExpectedToWrite: Int64
  ) {
    guard let modelId = downloadTask.taskDescription, let spec = spec(for: modelId) else {
      return
    }
    withLock {
      guard var entry = downloads[modelId] else { return }
      entry.downloadedBytes = totalBytesWritten
      if totalBytesExpectedToWrite > 0 {
        entry.totalBytes = totalBytesExpectedToWrite
      } else {
        entry.totalBytes = max(entry.totalBytes, spec.expectedBytes)
      }
      downloads[modelId] = entry
    }
  }

  func urlSession(
    _ session: URLSession,
    downloadTask: URLSessionDownloadTask,
    didFinishDownloadingTo location: URL
  ) {
    guard let modelId = downloadTask.taskDescription, let spec = spec(for: modelId) else {
      return
    }

    do {
      if let httpResponse = downloadTask.response as? HTTPURLResponse,
        !(200..<300).contains(httpResponse.statusCode)
      {
        throw GemmaModelStoreError.invalidDownload(
          "Download failed with HTTP \(httpResponse.statusCode)."
        )
      }
      let attrs = try FileManager.default.attributesOfItem(atPath: location.path)
      let fileSize = (attrs[.size] as? NSNumber)?.int64Value ?? 0
      guard fileSize >= Self.minimumValidModelBytes else {
        throw GemmaModelStoreError.invalidDownload(
          "Downloaded file was incomplete or invalid."
        )
      }

      let directory = try ensureModelsDirectory()
      let destination = directory.appendingPathComponent(spec.filename, isDirectory: false)
      let staging = directory.appendingPathComponent("\(spec.filename).part", isDirectory: false)
      if FileManager.default.fileExists(atPath: staging.path) {
        try? FileManager.default.removeItem(at: staging)
      }
      try FileManager.default.moveItem(at: location, to: staging)
      if FileManager.default.fileExists(atPath: destination.path) {
        try FileManager.default.removeItem(at: destination)
      }
      try FileManager.default.moveItem(at: staging, to: destination)

      var resourceValues = URLResourceValues()
      resourceValues.isExcludedFromBackup = true
      var mutableDestination = destination
      try? mutableDestination.setResourceValues(resourceValues)

      withLock {
        downloads.removeValue(forKey: modelId)
        errors.removeValue(forKey: modelId)
      }
    } catch {
      withLock {
        downloads.removeValue(forKey: modelId)
        errors[modelId] = error.localizedDescription
      }
    }
  }

  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    didCompleteWithError error: Error?
  ) {
    guard let modelId = task.taskDescription else { return }
    guard let error else { return }
    let nsError = error as NSError
    if nsError.domain == NSURLErrorDomain, nsError.code == NSURLErrorCancelled {
      withLock {
        downloads.removeValue(forKey: modelId)
      }
      return
    }
    withLock {
      downloads.removeValue(forKey: modelId)
      errors[modelId] = error.localizedDescription
    }
  }

  private func spec(for modelId: String) -> GemmaModelSpec? {
    Self.catalog.first { $0.id == modelId }
  }

  private func modelsDirectory() throws -> URL {
    guard
      let appSupport = FileManager.default.urls(
        for: .applicationSupportDirectory,
        in: .userDomainMask
      ).first
    else {
      throw GemmaModelStoreError.storageUnavailable
    }
    return appSupport.appendingPathComponent("T3Code/GemmaModels", isDirectory: true)
  }

  private func ensureModelsDirectory() throws -> URL {
    let directory = try modelsDirectory()
    if !FileManager.default.fileExists(atPath: directory.path) {
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    var mutableDir = directory
    try? mutableDir.setResourceValues(values)
    return directory
  }

  private func installedFileSize(for spec: GemmaModelSpec, in directory: URL?) -> Int64? {
    guard let directory else { return nil }
    let url = directory.appendingPathComponent(spec.filename, isDirectory: false)
    guard FileManager.default.fileExists(atPath: url.path) else {
      return nil
    }
    let attrs = try? FileManager.default.attributesOfItem(atPath: url.path)
    let size = (attrs?[.size] as? NSNumber)?.int64Value ?? 0
    return size >= Self.minimumValidModelBytes ? size : nil
  }

  private func getOrCreateSessionLocked() -> URLSession {
    if let session {
      return session
    }
    let configuration = URLSessionConfiguration.default
    configuration.waitsForConnectivity = true
    configuration.timeoutIntervalForResource = 60 * 60 * 6
    let created = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
    session = created
    return created
  }

  private func withLock<T>(_ body: () -> T) -> T {
    lock.lock()
    defer { lock.unlock() }
    return body()
  }
}
