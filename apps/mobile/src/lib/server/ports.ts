/** First port the host tries; discovery probes this same range too. */
export const JAMSYNC_BASE_PORT = 8765;

/** Number of consecutive ports the host tries when neighbours are busy. */
export const JAMSYNC_PORT_ATTEMPTS = 12;

/** Every port a host may bind, in the order it tries them. */
export const JAMSYNC_PORTS: readonly number[] = Array.from(
  { length: JAMSYNC_PORT_ATTEMPTS },
  (_, offset) => JAMSYNC_BASE_PORT + offset,
);
