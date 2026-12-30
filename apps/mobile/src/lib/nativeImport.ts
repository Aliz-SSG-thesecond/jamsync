import { requireOptionalNativeModule } from 'expo';

/**
 * JS side of the local `JamSyncFiles` Expo module.
 *
 * Import audio never crosses the React Native bridge: the native module opens
 * the picked `file://` or `content://`/SAF URI, copies it to the app-private
 * staging path while hashing incrementally, and returns only `{sha256,
 * sizeBytes}`. Progress arrives as throttled `importProgress` events.
 */

export const IMPORT_PROGRESS_INTERVAL_MS = 100;

export interface NativeImportResult {
  sha256: string;
  sizeBytes: number;
}

interface NativeImportProgressEvent {
  operationId: string;
  bytesCopied: number;
  totalBytes: number;
}

interface NativeEventSubscription {
  remove(): void;
}

interface JamSyncFilesNativeModule {
  copyAndHashAsync(
    sourceUri: string,
    destinationUri: string,
    operationId: string,
    progressIntervalMs: number,
  ): Promise<NativeImportResult>;
  cancelAsync(operationId: string): Promise<void>;
  addListener(
    eventName: 'importProgress',
    listener: (event: NativeImportProgressEvent) => void,
  ): NativeEventSubscription;
}

export type NativeImportProgress = (bytesCopied: number, totalBytes: number) => void;

export interface CopyAndHashNativeOptions {
  signal?: AbortSignal;
  onProgress?: NativeImportProgress;
}

interface CodedNativeError extends Error {
  code?: string;
}

let operationSequence = 0;

function nextOperationId(): string {
  operationSequence += 1;
  return `import-${Date.now().toString(36)}-${operationSequence}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
}

function abortError(message = 'Import cancelled'): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function nativeErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && code.length > 0 ? code : undefined;
}

function cleanNativeMessage(error: unknown): string | undefined {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'object' &&
          error !== null &&
          typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message
        : typeof error === 'string'
          ? error
          : '';
  if (!raw.trim()) return undefined;
  let message = raw.trim();
  // Android wraps thrown CodedExceptions in a DecoratedException whose
  // localized message contains the real reason after this marker.
  const causedBy = message.lastIndexOf('→ Caused by:');
  if (causedBy >= 0) {
    message = message.slice(causedBy + '→ Caused by:'.length).trim();
  }
  // iOS/Android may prefix with "Call to function '...' has been rejected."
  const rejected = /^Call to function '[^']+' has been rejected\.?\s*(?:\n|$)/.exec(message);
  if (rejected) {
    message = message.slice(rejected[0].length).trim();
  }
  const nestedCausedBy = message.lastIndexOf('→ Caused by:');
  if (nestedCausedBy >= 0) {
    message = message.slice(nestedCausedBy + '→ Caused by:'.length).trim();
  }
  return message || undefined;
}

function codedError(message: string, code?: string): CodedNativeError {
  const error: CodedNativeError = new Error(message);
  if (code) error.code = code;
  return error;
}

function nativeModule(): JamSyncFilesNativeModule | null {
  try {
    const module = requireOptionalNativeModule<JamSyncFilesNativeModule>('JamSyncFiles');
    if (
      module &&
      typeof module.copyAndHashAsync === 'function' &&
      typeof module.cancelAsync === 'function' &&
      typeof module.addListener === 'function'
    ) {
      return module;
    }
    return null;
  } catch {
    return null;
  }
}

function mapNativeImportError(error: unknown, signal?: AbortSignal): CodedNativeError {
  if (signal?.aborted || isAbortError(error)) return abortError() as CodedNativeError;
  const code = nativeErrorCode(error);
  if (code === 'ERR_IMPORT_CANCELLED') return abortError() as CodedNativeError;
  const detail = cleanNativeMessage(error);
  switch (code) {
    case 'ERR_IMPORT_UNSUPPORTED_SOURCE':
      return codedError(
        detail ?? 'This file provider is not supported for import.',
        code,
      );
    case 'ERR_IMPORT_SOURCE':
      return codedError(detail ?? 'Could not read the selected audio file.', code);
    case 'ERR_IMPORT_DESTINATION':
      return codedError(detail ?? 'Could not write the imported audio file.', code);
    default:
      return codedError(detail ?? 'Native audio import failed.', code);
  }
}

/**
 * Copy `sourceUri` to the app-private `destinationUri` and compute SHA-256 in
 * one streaming native pass. Only metadata and throttled progress events cross
 * the bridge; on cancellation or failure the native side removes its partial
 * destination and this wrapper rejects with an `AbortError`/meaningful Error.
 */
export async function copyAndHashNative(
  sourceUri: string,
  destinationUri: string,
  options: CopyAndHashNativeOptions = {},
): Promise<NativeImportResult> {
  const { signal, onProgress } = options;
  if (signal?.aborted) throw abortError();

  const native = nativeModule();
  if (!native) {
    throw codedError(
      'Native audio import is unavailable in this build. Rebuild the app with the JamSyncFiles module to import files.',
      'ERR_IMPORT_MODULE_UNAVAILABLE',
    );
  }

  const operationId = nextOperationId();
  let settled = false;
  let subscription: NativeEventSubscription | null = null;

  const onAbort = () => {
    if (settled) return;
    try {
      const pending = native.cancelAsync(operationId);
      void Promise.resolve(pending).catch(() => undefined);
    } catch {
      // The copy promise will reject if the native side observed the cancel.
    }
  };

  try {
    subscription = native.addListener('importProgress', (event) => {
      if (settled || !event || event.operationId !== operationId) return;
      if (typeof event.bytesCopied !== 'number' || !Number.isFinite(event.bytesCopied)) return;
      if (typeof event.totalBytes !== 'number' || !Number.isFinite(event.totalBytes)) return;
      onProgress?.(Math.max(0, event.bytesCopied), event.totalBytes);
    });
  } catch {
    // Progress events are best-effort; the copy result is still authoritative.
    subscription = null;
  }

  if (signal) {
    if (signal.aborted) {
      settled = true;
      subscription?.remove();
      throw abortError();
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    const result = await native.copyAndHashAsync(
      sourceUri,
      destinationUri,
      operationId,
      IMPORT_PROGRESS_INTERVAL_MS,
    );
    settled = true;
    if (signal?.aborted) throw abortError();
    const sha256 = typeof result?.sha256 === 'string' ? result.sha256.toLowerCase() : '';
    const sizeBytes = result?.sizeBytes;
    if (!/^[a-f0-9]{64}$/.test(sha256) || typeof sizeBytes !== 'number' || !Number.isFinite(sizeBytes) || sizeBytes < 0) {
      throw codedError('Native audio import returned invalid metadata.', 'ERR_IMPORT_INVALID_RESULT');
    }
    return { sha256, sizeBytes };
  } catch (error) {
    settled = true;
    throw mapNativeImportError(error, signal);
  } finally {
    settled = true;
    subscription?.remove();
    signal?.removeEventListener('abort', onAbort);
  }
}
