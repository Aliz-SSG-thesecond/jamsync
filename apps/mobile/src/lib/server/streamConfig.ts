/** Shared host stream tuning constants (pure, safe to import from Node bench). */
export const TRACK_STREAM_CHUNK_BYTES = 512 * 1024;

/**
 * At most two native socket writes are allowed in flight per response. This
 * overlaps the next host file read with the previous socket write while
 * bounding retained JS/native payload copies. react-native-tcp-socket encodes
 * each write to Base64 internally, so a larger chunk reduces bridge calls; the
 * window keeps memory bounded if the guest stops reading.
 */
export const TRACK_STREAM_WRITE_WINDOW = 2;
