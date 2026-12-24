/**
 * Small diagnostics helpers for join, control-channel and download failures.
 * They log through console.warn so the detail also lands in `adb logcat`
 * (tagged ReactNativeJS) when someone is debugging on a phone.
 */

export function describeError(error: unknown): string {
  if (error instanceof Error) {
    const name = error.name && error.name !== 'Error' ? `${error.name}: ` : '';
    return `${name}${error.message || 'Unknown error'}`;
  }
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

export function logDiagnostic(area: string, message: string, detail?: unknown): void {
  let suffix = '';
  if (detail !== undefined) {
    const text =
      typeof detail === 'string'
        ? detail
        : detail instanceof Error
          ? describeError(detail)
          : (() => {
              try {
                return JSON.stringify(detail);
              } catch {
                return String(detail);
              }
            })();
    suffix = ` — ${text}`;
  }
  console.warn(`[JamSync:${area}] ${message}${suffix}`);
}
