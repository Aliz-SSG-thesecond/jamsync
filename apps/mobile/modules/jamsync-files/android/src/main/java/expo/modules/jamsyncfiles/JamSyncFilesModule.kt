package expo.modules.jamsyncfiles

import android.content.Context
import android.net.Uri
import android.os.SystemClock
import android.provider.OpenableColumns
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.InputStream
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean

private const val BUFFER_BYTES = 256 * 1024
private const val DEFAULT_PROGRESS_INTERVAL_MS = 100L
private const val MIN_PROGRESS_INTERVAL_MS = 50L

internal class ImportCancelledException :
  CodedException("ERR_IMPORT_CANCELLED", "Import cancelled", null)

internal class ImportUnsupportedSourceException(uri: String) :
  CodedException(
    "ERR_IMPORT_UNSUPPORTED_SOURCE",
    "Unsupported import source URI: $uri",
    null
  )

internal class ImportSourceException(reason: String, cause: Throwable? = null) :
  CodedException("ERR_IMPORT_SOURCE", "Unable to read import source: $reason", cause)

internal class ImportDestinationException(reason: String, cause: Throwable? = null) :
  CodedException("ERR_IMPORT_DESTINATION", "Unable to write import destination: $reason", cause)

/**
 * Copies a picked file into an app-private staging destination while computing
 * its SHA-256 in a single native pass. Audio bytes never cross the React Native
 * bridge: JavaScript only receives throttled progress events and final
 * `{sha256, sizeBytes}` metadata.
 */
class JamSyncFilesModule : Module() {
  private val cancellationFlags = ConcurrentHashMap<String, AtomicBoolean>()

  private fun cancellationFlag(operationId: String): AtomicBoolean =
    cancellationFlags.computeIfAbsent(operationId) { AtomicBoolean(false) }

  private fun openSource(context: Context, uriString: String): InputStream {
    val uri = Uri.parse(uriString)
    return when (uri.scheme?.lowercase()) {
      "content" -> {
        try {
          context.contentResolver.openInputStream(uri)
            ?: throw ImportSourceException("Provider returned no stream for $uriString")
        } catch (error: ImportSourceException) {
          throw error
        } catch (error: SecurityException) {
          throw ImportSourceException("Permission denied for $uriString", error)
        } catch (error: Exception) {
          throw ImportSourceException(
            "Failed to open $uriString: ${error.localizedMessage ?: error.javaClass.simpleName}",
            error
          )
        }
      }

      "file", null -> {
        val path = if (uri.scheme == null) uriString else uri.path
        if (path.isNullOrEmpty()) {
          throw ImportSourceException("Invalid file URI: $uriString")
        }
        val file = File(path)
        if (!file.exists() || !file.isFile) {
          throw ImportSourceException("File not found: $uriString")
        }
        try {
          FileInputStream(file)
        } catch (error: Exception) {
          throw ImportSourceException(
            "Failed to open $uriString: ${error.localizedMessage ?: error.javaClass.simpleName}",
            error
          )
        }
      }

      else -> throw ImportUnsupportedSourceException(uriString)
    }
  }

  /**
   * Queries the provider's advertised size only as a progress hint. The copy
   * loop always streams to EOF and reports the actual copied byte count, so an
   * unknown, stale or zero provider size can never truncate an import.
   */
  private fun sizeHint(context: Context, uriString: String): Long {
    val uri = Uri.parse(uriString)
    return when (uri.scheme?.lowercase()) {
      "content" -> {
        try {
          context.contentResolver.query(
            uri,
            arrayOf(OpenableColumns.SIZE),
            null,
            null,
            null
          )?.use { cursor ->
            if (cursor.moveToFirst()) {
              val index = cursor.getColumnIndex(OpenableColumns.SIZE)
              if (index >= 0 && !cursor.isNull(index)) {
                val size = cursor.getLong(index)
                if (size > 0) return size
              }
            }
          }
        } catch (_: Exception) {
          // Size is only a progress hint; stream until EOF if unavailable.
        }
        -1L
      }

      "file", null -> {
        val path = if (uri.scheme == null) uriString else uri.path
        if (path.isNullOrEmpty()) return -1L
        val file = File(path)
        if (file.exists() && file.isFile) file.length() else -1L
      }

      else -> -1L
    }
  }

  private fun destinationFile(uriString: String): File {
    val uri = Uri.parse(uriString)
    val path = when (uri.scheme?.lowercase()) {
      "file" -> uri.path
      null -> uriString
      else -> throw ImportDestinationException("Unsupported destination URI: $uriString")
    }
    if (path.isNullOrEmpty()) {
      throw ImportDestinationException("Invalid destination URI: $uriString")
    }
    return File(path)
  }

  override fun definition() = ModuleDefinition {
    Name("JamSyncFiles")

    Events("importProgress")

    AsyncFunction("copyAndHashAsync") Coroutine {
        sourceUri: String,
        destinationUri: String,
        operationId: String,
        progressIntervalMs: Int ->
      withContext(Dispatchers.IO) {
        val context = appContext.reactContext
          ?: throw ImportSourceException("Application context is unavailable")
        val flag = cancellationFlag(operationId)
        val interval = (
          if (progressIntervalMs > 0) progressIntervalMs.toLong()
          else DEFAULT_PROGRESS_INTERVAL_MS
          ).coerceAtLeast(MIN_PROGRESS_INTERVAL_MS)
        val destination = destinationFile(destinationUri)
        var input: InputStream? = null
        var output: FileOutputStream? = null
        var createdDestination = false

        try {
          if (flag.get()) throw ImportCancelledException()
          val totalBytes = sizeHint(context, sourceUri)

          val inputStream = openSource(context, sourceUri)
          input = inputStream
          if (flag.get()) throw ImportCancelledException()

          val parent = destination.parentFile
          if (parent != null && !parent.exists() && !parent.mkdirs() && !parent.exists()) {
            throw ImportDestinationException("Could not create directory ${parent.absolutePath}")
          }
          val outputStream = try {
            FileOutputStream(destination, false)
          } catch (error: Exception) {
            throw ImportDestinationException(
              "Failed to create $destinationUri: ${error.localizedMessage ?: error.javaClass.simpleName}",
              error
            )
          }
          output = outputStream
          createdDestination = true

          val digest = MessageDigest.getInstance("SHA-256")
          val buffer = ByteArray(BUFFER_BYTES)
          var copied = 0L
          var lastProgressAt = 0L
          var lastReportedBytes = -1L

          while (true) {
            if (flag.get()) throw ImportCancelledException()
            val read = try {
              inputStream.read(buffer)
            } catch (error: Exception) {
              throw ImportSourceException(
                "Failed while reading $sourceUri: ${error.localizedMessage ?: error.javaClass.simpleName}",
                error
              )
            }
            if (read < 0) break
            if (read == 0) continue
            if (flag.get()) throw ImportCancelledException()

            try {
              outputStream.write(buffer, 0, read)
            } catch (error: Exception) {
              throw ImportDestinationException(
                "Failed while writing $destinationUri: ${error.localizedMessage ?: error.javaClass.simpleName}",
                error
              )
            }
            digest.update(buffer, 0, read)
            copied += read

            val now = SystemClock.elapsedRealtime()
            if (lastProgressAt == 0L) lastProgressAt = now
            if (now - lastProgressAt >= interval && copied != lastReportedBytes) {
              lastProgressAt = now
              lastReportedBytes = copied
              sendEvent(
                "importProgress",
                mapOf(
                  "operationId" to operationId,
                  "bytesCopied" to copied,
                  "totalBytes" to totalBytes
                )
              )
            }
          }

          if (flag.get()) throw ImportCancelledException()
          try {
            outputStream.flush()
            outputStream.close()
          } catch (error: Exception) {
            throw ImportDestinationException(
              "Failed to finalize $destinationUri: ${error.localizedMessage ?: error.javaClass.simpleName}",
              error
            )
          }
          output = null
          try {
            inputStream.close()
          } catch (_: Exception) {
            // Read side is already complete.
          }
          input = null
          createdDestination = false

          val hashHex = digest.digest().joinToString("") { byte ->
            "%02x".format(byte.toInt() and 0xff)
          }
          mapOf<String, Any>(
            "sha256" to hashHex,
            "sizeBytes" to copied
          )
        } catch (error: Exception) {
          try {
            output?.close()
          } catch (_: Exception) {
            // Already failed or closed.
          }
          output = null
          try {
            input?.close()
          } catch (_: Exception) {
            // Already failed or closed.
          }
          input = null
          if (createdDestination) {
            try {
              destination.delete()
            } catch (_: Exception) {
              // JS also removes the staging path on failure.
            }
          }
          throw error
        } finally {
          try {
            input?.close()
          } catch (_: Exception) {
            // Best-effort cleanup.
          }
          try {
            output?.close()
          } catch (_: Exception) {
            // Best-effort cleanup.
          }
          cancellationFlags.remove(operationId)
        }
      }
    }

    AsyncFunction("cancelAsync") { operationId: String ->
      cancellationFlag(operationId).set(true)
    }
  }
}
