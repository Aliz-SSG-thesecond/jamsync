import CryptoKit
import ExpoModulesCore
import Foundation

private let bufferSize = 256 * 1024
private let defaultProgressIntervalMs = 100
private let minProgressIntervalMs = 50

internal final class ImportCancelledException: Exception {
  override var reason: String {
    "Import cancelled"
  }

  override var code: String {
    "ERR_IMPORT_CANCELLED"
  }
}

internal final class ImportUnsupportedSourceException: GenericException<String> {
  override var reason: String {
    "Unsupported import source URI: \(param)"
  }

  override var code: String {
    "ERR_IMPORT_UNSUPPORTED_SOURCE"
  }
}

internal final class ImportSourceException: GenericException<String> {
  override var reason: String {
    "Unable to read import source: \(param)"
  }

  override var code: String {
    "ERR_IMPORT_SOURCE"
  }
}

internal final class ImportDestinationException: GenericException<String> {
  override var reason: String {
    "Unable to write import destination: \(param)"
  }

  override var code: String {
    "ERR_IMPORT_DESTINATION"
  }
}

private struct ImportCopyResult {
  let sha256: String
  let sizeBytes: Int64
}

/**
 * Copies a picked file into an app-private staging destination while computing
 * its SHA-256 in a single native pass. Audio bytes never cross the React Native
 * bridge: JavaScript only receives throttled progress events and final
 * `{sha256, sizeBytes}` metadata.
 */
public final class JamSyncFilesModule: Module {
  private let stateLock = NSLock()
  private var cancellationFlags: [String: Bool] = [:]

  public func definition() -> ModuleDefinition {
    Name("JamSyncFiles")

    Events("importProgress")

    AsyncFunction("copyAndHashAsync") {
      (sourceUri: String, destinationUri: String, operationId: String, progressIntervalMs: Int, promise: Promise) in
      let interval = max(
        minProgressIntervalMs,
        progressIntervalMs > 0 ? progressIntervalMs : defaultProgressIntervalMs
      )
      DispatchQueue.global(qos: .userInitiated).async { [weak self] in
        guard let self else {
          promise.reject(Exceptions.AppContextLost())
          return
        }
        do {
          let result = try self.copyAndHashSync(
            sourceUri: sourceUri,
            destinationUri: destinationUri,
            operationId: operationId,
            progressIntervalMs: interval,
            onProgress: { [weak self] bytesCopied, totalBytes in
              self?.sendEvent(
                "importProgress",
                [
                  "operationId": operationId,
                  "bytesCopied": bytesCopied,
                  "totalBytes": totalBytes
                ]
              )
            }
          )
          promise.resolve([
            "sha256": result.sha256,
            "sizeBytes": result.sizeBytes
          ])
        } catch let error as Exception {
          promise.reject(error)
        } catch {
          promise.reject(ImportSourceException("Failed while importing \(sourceUri): \(error.localizedDescription)"))
        }
      }
    }

    AsyncFunction("cancelAsync") { (operationId: String) in
      self.markCancelled(operationId)
    }
  }

  private func markCancelled(_ operationId: String) {
    stateLock.lock()
    cancellationFlags[operationId] = true
    stateLock.unlock()
  }

  private func isCancelled(_ operationId: String) -> Bool {
    stateLock.lock()
    defer { stateLock.unlock() }
    return cancellationFlags[operationId] ?? false
  }

  private func clearCancellation(_ operationId: String) {
    stateLock.lock()
    cancellationFlags.removeValue(forKey: operationId)
    stateLock.unlock()
  }

  private func sourceURL(from uriString: String) throws -> URL {
    if let url = URL(string: uriString), let scheme = url.scheme?.lowercased() {
      if scheme == "file" {
        return url
      }
      throw ImportUnsupportedSourceException(uriString)
    }
    if uriString.hasPrefix("/") {
      return URL(fileURLWithPath: uriString)
    }
    throw ImportUnsupportedSourceException(uriString)
  }

  private func destinationURL(from uriString: String) throws -> URL {
    if let url = URL(string: uriString), let scheme = url.scheme?.lowercased() {
      guard scheme == "file" else {
        throw ImportDestinationException("Unsupported destination URI: \(uriString)")
      }
      return url
    }
    if uriString.hasPrefix("/") {
      return URL(fileURLWithPath: uriString)
    }
    throw ImportDestinationException("Invalid destination URI: \(uriString)")
  }

  private func sizeHint(for url: URL) -> Int64 {
    guard let values = try? url.resourceValues(forKeys: [.fileSizeKey]),
          let size = values.fileSize else {
      return -1
    }
    return Int64(size)
  }

  private func copyAndHashSync(
    sourceUri: String,
    destinationUri: String,
    operationId: String,
    progressIntervalMs: Int,
    onProgress: (Int64, Int64) -> Void
  ) throws -> ImportCopyResult {
    defer {
      clearCancellation(operationId)
    }

    if isCancelled(operationId) {
      throw ImportCancelledException()
    }

    let source = try sourceURL(from: sourceUri)
    let destination = try destinationURL(from: destinationUri)
    let didStartSecurityScope = source.startAccessingSecurityScopedResource()
    defer {
      if didStartSecurityScope {
        source.stopAccessingSecurityScopedResource()
      }
    }

    let totalBytes = sizeHint(for: source)

    let input: FileHandle
    do {
      input = try FileHandle(forReadingFrom: source)
    } catch {
      throw ImportSourceException("Failed to open \(sourceUri): \(error.localizedDescription)")
    }
    defer {
      try? input.close()
    }

    let parent = destination.deletingLastPathComponent()
    do {
      try FileManager.default.createDirectory(at: parent, withIntermediateDirectories: true)
    } catch {
      throw ImportDestinationException("Failed to create directory for \(destinationUri): \(error.localizedDescription)")
    }

    var touchedDestination = false
    let output: FileHandle
    do {
      if FileManager.default.fileExists(atPath: destination.path) {
        try FileManager.default.removeItem(at: destination)
      }
      guard FileManager.default.createFile(atPath: destination.path, contents: nil) else {
        throw ImportDestinationException("Failed to create \(destinationUri)")
      }
      touchedDestination = true
      output = try FileHandle(forWritingTo: destination)
    } catch let error as Exception {
      throw error
    } catch {
      if touchedDestination {
        try? FileManager.default.removeItem(at: destination)
      }
      throw ImportDestinationException("Failed to create \(destinationUri): \(error.localizedDescription)")
    }

    var completed = false
    var outputClosed = false
    defer {
      if !outputClosed {
        try? output.close()
      }
      if !completed && touchedDestination {
        try? FileManager.default.removeItem(at: destination)
      }
    }

    var hasher = SHA256()
    var copied: Int64 = 0
    var lastProgressAt: UInt64 = 0
    let intervalNs = UInt64(progressIntervalMs) * 1_000_000
    var lastReportedBytes: Int64 = -1

    while true {
      if isCancelled(operationId) {
        throw ImportCancelledException()
      }

      let chunk: Data?
      do {
        chunk = try input.read(upToCount: bufferSize)
      } catch {
        throw ImportSourceException("Failed while reading \(sourceUri): \(error.localizedDescription)")
      }
      guard let data = chunk, !data.isEmpty else {
        break
      }
      if isCancelled(operationId) {
        throw ImportCancelledException()
      }

      do {
        try output.write(contentsOf: data)
      } catch {
        throw ImportDestinationException("Failed while writing \(destinationUri): \(error.localizedDescription)")
      }
      hasher.update(data: data)
      copied += Int64(data.count)

      let now = DispatchTime.now().uptimeNanoseconds
      if lastProgressAt == 0 {
        lastProgressAt = now
      }
      if now - lastProgressAt >= intervalNs && copied != lastReportedBytes {
        lastProgressAt = now
        lastReportedBytes = copied
        onProgress(copied, totalBytes)
      }
    }

    if isCancelled(operationId) {
      throw ImportCancelledException()
    }

    do {
      try output.synchronize()
      try output.close()
      outputClosed = true
    } catch {
      throw ImportDestinationException("Failed to finalize \(destinationUri): \(error.localizedDescription)")
    }

    completed = true
    let digest = hasher.finalize()
    let hashHex = digest.map { String(format: "%02x", $0) }.joined()
    return ImportCopyResult(sha256: hashHex, sizeBytes: copied)
  }
}
