/**
 * JamSync Node benchmark harness.
 *
 * Scope (honest): this runs on Node.js/Linux against real temporary files and
 * a real local HTTP server that implements Range requests. It exercises the
 * production pure modules (`runImportBatch`, `downloadWithResume`,
 * `planLibraryTransfer`) and mirrors the mobile hash/copy/download strategy in
 * Node so that read/write/hash counts and extra verification passes are
 * visible. It does NOT measure native expo-file-system, expo-sqlite, audio
 * decoding, UI frame time, on-device thermal throttling, or Wi-Fi/hotspot
 * bandwidth. In particular, the legacy mirror simulates the per-chunk Base64
 * bridge and reopen-per-position read pattern from JS; it is not a substitute
 * for profiling on a phone.
 *
 * Usage:
 *   npm run benchmark                 # optimized production mirrors
 *   npm run benchmark -- --compare    # also run legacy/baseline mirrors
 *   JAMSYNC_BENCH_REPS=1 npm run benchmark
 */
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { copyFile, mkdir, open, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';

import { runImportBatch } from '../src/lib/importQueue.ts';
import { planLibraryTransfer } from '../src/lib/manifestSync.ts';
import { downloadWithResume } from '../src/lib/resumableDownload.ts';
import {
  TRACK_STREAM_CHUNK_BYTES,
  TRACK_STREAM_WRITE_WINDOW,
} from '../src/lib/server/streamConfig.ts';
import { TransferMetrics } from '../src/lib/transferMetrics.ts';

const require = createRequire(import.meta.url);
const { sha256 } = require('js-sha256');

const MIB = 1024 * 1024;
const CHUNK_SIZE = MIB;
const WRITE_CHUNK_SIZE = 512 * 1024;
// Mirrors the fixed buffer used by the Kotlin/Swift single-pass module.
const NATIVE_IMPORT_BUFFER_BYTES = 256 * 1024;
const IMPORT_CONCURRENCY_SWEEP = {
  sizeMiB: 5,
  files: 6,
  workers: [1, 2, 3, 4, 6],
};
const IMPORT_CASES = [
  { sizeMiB: 5, files: 4 },
  { sizeMiB: 10, files: 4 },
  { sizeMiB: 50, files: 2 },
];
const DOWNLOAD_SIZES_MIB = [5, 10, 50];
const TRANSPORT_PAYLOAD_MIB = 16;
const TRANSPORT_CONFIGS = [
  {
    name: 'legacy-256KiB-seq-perWriteListeners',
    chunkKiB: 256,
    window: 1,
    perWriteListeners: true,
  },
  ...[128, 256, 512, 1024].flatMap((chunkKiB) => [
    {
      name: `seq-${chunkKiB}KiB`,
      chunkKiB,
      window: 1,
      perWriteListeners: false,
      production: chunkKiB * 1024 === TRACK_STREAM_CHUNK_BYTES && TRACK_STREAM_WRITE_WINDOW === 1,
    },
    {
      name: `pipe${TRACK_STREAM_WRITE_WINDOW}-${chunkKiB}KiB`,
      chunkKiB,
      window: TRACK_STREAM_WRITE_WINDOW,
      perWriteListeners: false,
      production:
        chunkKiB * 1024 === TRACK_STREAM_CHUNK_BYTES &&
        TRACK_STREAM_WRITE_WINDOW === TRACK_STREAM_WRITE_WINDOW,
    },
  ]),
].map((config) => ({
  ...config,
  production:
    config.chunkKiB * 1024 === TRACK_STREAM_CHUNK_BYTES &&
    config.window === TRACK_STREAM_WRITE_WINDOW &&
    !config.perWriteListeners,
}));
const CONCURRENCY = 3;
const REPS = Math.max(1, Number(process.env.JAMSYNC_BENCH_REPS ?? 3) || 3);
const COMPARE =
  process.argv.includes('--compare') || process.env.JAMSYNC_BENCH_COMPARE === '1';

const root = join(tmpdir(), `jamsync-bench-${process.pid}-${Date.now()}`);
const pickedDir = join(root, 'picked');
const destDir = join(root, 'tracks');
const downloadDir = join(root, 'downloads');

const nearestRank = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

const round = (value, digits = 2) => Number(value.toFixed(digits));
const roundInt = (value) => Math.round(value);

function memorySnapshot() {
  const usage = process.memoryUsage();
  const cpu = process.cpuUsage();
  return {
    rssMiB: round(usage.rss / MIB, 1),
    heapUsedMiB: round(usage.heapUsed / MIB, 1),
    externalMiB: round(usage.external / MIB, 1),
    arrayBuffersMiB: round(usage.arrayBuffers / MIB, 1),
    maxRssMiB: round(process.resourceUsage().maxRSS / 1024, 1),
    cpuUserMs: round(cpu.user / 1000, 1),
    cpuSystemMs: round(cpu.system / 1000, 1),
  };
}

function createCounters() {
  return {
    opens: 0,
    readCalls: 0,
    readBytes: 0,
    writeCalls: 0,
    writeBytes: 0,
    hashCalls: 0,
    hashBytes: 0,
    copyCalls: 0,
    copyBytes: 0,
    base64Chunks: 0,
    base64Bytes: 0,
  };
}

const counterPerFile = (target) =>
  Object.fromEntries(Object.entries(target).map(([key, value]) => [key, round(value, 2)]));

function createStageTimings() {
  return {
    readMs: 0,
    writeMs: 0,
    hashMs: 0,
  };
}

function medianCounterValues(runs) {
  const keys = Object.keys(runs[0].counters);
  const out = {};
  for (const key of keys) {
    out[key] = roundInt(nearestRank(runs.map((run) => run.counters[key])));
  }
  return out;
}

async function makeSources(count, size, dir) {
  await mkdir(dir, { recursive: true });
  // One random base padded per file; every file has distinct SHA-256 content.
  const base = Buffer.allocUnsafe(size);
  for (let offset = 0; offset < size; offset += 4) {
    base.writeUInt32LE((offset * 2654435761) >>> 0, offset);
  }
  const sources = [];
  for (let index = 0; index < count; index += 1) {
    const payload = Buffer.from(base);
    payload.writeUInt32LE(index + 1, 0);
    const uri = join(dir, `track-${index}.mp3`);
    await writeFile(uri, payload);
    sources.push({ id: uri, uri, name: `track-${index}.mp3` });
  }
  return sources;
}

/** Read through a sequential handle and hash directly, mirroring FileHandle.readBytes. */
async function hashFileOptimized(uri, totalBytes, counters, signal, timings) {
  const handle = await open(uri, 'r');
  counters.opens += 1;
  const hash = sha256.create();
  try {
    let position = 0;
    while (position < totalBytes) {
      if (signal?.aborted) {
        const error = new Error('Import cancelled');
        error.name = 'AbortError';
        throw error;
      }
      const length = Math.min(CHUNK_SIZE, totalBytes - position);
      const buffer = Buffer.allocUnsafe(length);
      let bytesRead = 0;
      const readStart = performance.now();
      while (bytesRead < length) {
        const result = await handle.read(buffer, bytesRead, length - bytesRead, position + bytesRead);
        if (result.bytesRead <= 0) break;
        bytesRead += result.bytesRead;
      }
      if (timings) timings.readMs += performance.now() - readStart;
      if (bytesRead <= 0) throw new Error('Short read while fingerprinting');
      counters.readCalls += 1;
      counters.readBytes += bytesRead;
      const view = buffer.subarray(0, bytesRead);
      const hashStart = performance.now();
      hash.update(view);
      if (timings) timings.hashMs += performance.now() - hashStart;
      counters.hashCalls += 1;
      counters.hashBytes += bytesRead;
      position += bytesRead;
    }
  } finally {
    await handle.close();
  }
  return hash.hex();
}

/**
 * Mirror the pre-change legacy reader: reopen the source for every positioned
 * chunk and pass it through Base64 on the bridge. This does not simulate every
 * Android content-provider skip cost; it captures extra native opens and
 * Base64 encode/decode work.
 */
async function hashFileLegacyMirror(uri, totalBytes, counters, signal, timings) {
  const hash = sha256.create();
  let position = 0;
  while (position < totalBytes) {
    if (signal?.aborted) {
      const error = new Error('Import cancelled');
      error.name = 'AbortError';
      throw error;
    }
    const length = Math.min(CHUNK_SIZE, totalBytes - position);
    const handle = await open(uri, 'r');
    counters.opens += 1;
    const buffer = Buffer.allocUnsafe(length);
    let bytesRead = 0;
    const readStart = performance.now();
    try {
      while (bytesRead < length) {
        const result = await handle.read(buffer, bytesRead, length - bytesRead, position + bytesRead);
        if (result.bytesRead <= 0) break;
        bytesRead += result.bytesRead;
      }
    } finally {
      await handle.close();
    }
    if (timings) timings.readMs += performance.now() - readStart;
    if (bytesRead <= 0) throw new Error('Short read while fingerprinting');
    counters.readCalls += 1;
    counters.readBytes += bytesRead;
    const hashStart = performance.now();
    const encoded = buffer.subarray(0, bytesRead).toString('base64');
    counters.base64Chunks += 1;
    counters.base64Bytes += bytesRead;
    const decoded = Buffer.from(encoded, 'base64');
    hash.update(decoded);
    if (timings) timings.hashMs += performance.now() - hashStart;
    counters.hashCalls += 1;
    counters.hashBytes += bytesRead;
    position += bytesRead;
  }
  return hash.hex();
}

async function streamCopyFile(source, destination, sizeBytes, counters, timings) {
  const sourceHandle = await open(source, 'r');
  counters.opens += 1;
  const destinationHandle = await open(destination, 'w');
  counters.opens += 1;
  try {
    let position = 0;
    while (position < sizeBytes) {
      const length = Math.min(CHUNK_SIZE, sizeBytes - position);
      const buffer = Buffer.allocUnsafe(length);
      const readStart = performance.now();
      const { bytesRead } = await sourceHandle.read(buffer, 0, length, position);
      if (timings) timings.readMs += performance.now() - readStart;
      if (bytesRead <= 0) throw new Error('Short read while copying');
      counters.readCalls += 1;
      counters.readBytes += bytesRead;
      const writeStart = performance.now();
      let written = 0;
      while (written < bytesRead) {
        const result = await destinationHandle.write(
          buffer,
          written,
          bytesRead - written,
          position + written,
        );
        if (result.bytesWritten <= 0) throw new Error('Short write while copying');
        written += result.bytesWritten;
      }
      if (timings) timings.writeMs += performance.now() - writeStart;
      counters.writeCalls += 1;
      counters.writeBytes += bytesRead;
      position += bytesRead;
    }
  } finally {
    await sourceHandle.close();
    await destinationHandle.close();
  }
  counters.copyCalls += 1;
  counters.copyBytes += sizeBytes;
}

async function streamCopyAndHashFile(
  source,
  destination,
  sizeBytes,
  counters,
  signal,
  onProgress,
  timings,
) {
  const sourceHandle = await open(source, 'r');
  counters.opens += 1;
  const destinationHandle = await open(destination, 'w');
  counters.opens += 1;
  const hash = sha256.create();
  try {
    let position = 0;
    while (position < sizeBytes) {
      if (signal?.aborted) {
        const error = new Error('Import cancelled');
        error.name = 'AbortError';
        throw error;
      }
      const length = Math.min(CHUNK_SIZE, sizeBytes - position);
      const buffer = Buffer.allocUnsafe(length);
      const readStart = performance.now();
      const { bytesRead } = await sourceHandle.read(buffer, 0, length, position);
      if (timings) timings.readMs += performance.now() - readStart;
      if (bytesRead <= 0) throw new Error('Short read while importing');
      counters.readCalls += 1;
      counters.readBytes += bytesRead;
      const view = buffer.subarray(0, bytesRead);
      const writeStart = performance.now();
      const writePromise = (async () => {
        let written = 0;
        while (written < bytesRead) {
          const result = await destinationHandle.write(
            view,
            written,
            bytesRead - written,
            position + written,
          );
          if (result.bytesWritten <= 0) throw new Error('Short write while importing');
          written += result.bytesWritten;
        }
      })();
      // Overlap JS hashing with the in-flight native write, matching production.
      const hashStart = performance.now();
      hash.update(view);
      if (timings) timings.hashMs += performance.now() - hashStart;
      await writePromise;
      if (timings) timings.writeMs += performance.now() - writeStart;
      counters.writeCalls += 1;
      counters.writeBytes += bytesRead;
      counters.hashCalls += 1;
      counters.hashBytes += bytesRead;
      position += bytesRead;
      onProgress?.(position);
    }
  } finally {
    await sourceHandle.close();
    await destinationHandle.close();
  }
  counters.copyCalls += 1;
  counters.copyBytes += sizeBytes;
  return hash.hex();
}

/**
 * Synthetic Node mirror of the Android/iOS JamSyncFiles loop: one source open,
 * one destination open, a reused 256 KiB buffer, sequential read -> write ->
 * SHA-256 update until EOF, with no audio bytes represented as crossing the
 * React Native bridge. This is NOT a device measurement.
 */
async function nativeMirrorCopyAndHash(
  source,
  destination,
  knownSizeBytes,
  counters,
  timings,
  signal,
  onProgress,
) {
  const sourceHandle = await open(source, 'r');
  counters.opens += 1;
  const destinationHandle = await open(destination, 'w');
  counters.opens += 1;
  const hash = sha256.create();
  const buffer = Buffer.allocUnsafe(NATIVE_IMPORT_BUFFER_BYTES);
  try {
    let position = 0;
    while (knownSizeBytes === null || position < knownSizeBytes) {
      if (signal?.aborted) {
        const error = new Error('Import cancelled');
        error.name = 'AbortError';
        throw error;
      }
      const maxLength =
        knownSizeBytes === null
          ? NATIVE_IMPORT_BUFFER_BYTES
          : Math.min(NATIVE_IMPORT_BUFFER_BYTES, knownSizeBytes - position);
      const readStart = performance.now();
      const { bytesRead } = await sourceHandle.read(
        buffer,
        0,
        maxLength,
        knownSizeBytes === null ? null : position,
      );
      if (timings) timings.readMs += performance.now() - readStart;
      if (bytesRead <= 0) {
        if (knownSizeBytes !== null && position < knownSizeBytes) {
          throw new Error('Short read while importing');
        }
        break;
      }
      counters.readCalls += 1;
      counters.readBytes += bytesRead;
      const writeStart = performance.now();
      let written = 0;
      while (written < bytesRead) {
        const result = await destinationHandle.write(
          buffer,
          written,
          bytesRead - written,
          position + written,
        );
        if (result.bytesWritten <= 0) throw new Error('Short write while importing');
        written += result.bytesWritten;
      }
      if (timings) timings.writeMs += performance.now() - writeStart;
      counters.writeCalls += 1;
      counters.writeBytes += bytesRead;
      const hashStart = performance.now();
      hash.update(buffer.subarray(0, bytesRead));
      if (timings) timings.hashMs += performance.now() - hashStart;
      counters.hashCalls += 1;
      counters.hashBytes += bytesRead;
      position += bytesRead;
      onProgress?.(position);
    }
    counters.copyCalls += 1;
    counters.copyBytes += position;
    return { sha256: hash.hex(), sizeBytes: position };
  } finally {
    await sourceHandle.close();
    await destinationHandle.close();
  }
}

let benchImportStagingSequence = 0;

function makeImportAdapter(destinationDir, mirror, approach) {
  const known = new Map();
  const stats = {
    hashMs: 0,
    copyMs: 0,
    singlePassMs: 0,
    nativeImportMs: 0,
    timings: createStageTimings(),
    counters: createCounters(),
  };
  const finishStaged = async (staging, digest) => {
    const existing = known.get(digest);
    if (existing) {
      await rm(staging, { force: true });
      return { track: existing, duplicate: true };
    }
    const destination = join(destinationDir, `${digest}.mp3`);
    await rename(staging, destination);
    known.set(digest, destination);
    return { track: destination, duplicate: false };
  };
  return {
    known,
    stats,
    async importOne(item, context) {
      if (approach === 'singlePass') {
        const size = (await stat(item.uri)).size;
        context.onPhase('copying', 0);
        const staging = join(
          destinationDir,
          `.import-${process.pid}-${benchImportStagingSequence++}.importing`,
        );
        const start = performance.now();
        const digest = await streamCopyAndHashFile(
          item.uri,
          staging,
          size,
          stats.counters,
          context.signal,
          (bytes) => {
            if (size > 0) context.onPhase('copying', Math.min(0.99, bytes / size));
          },
          stats.timings,
        );
        stats.singlePassMs += performance.now() - start;
        const result = await finishStaged(staging, digest);
        context.onPhase('saving', 1);
        return result;
      }

      if (approach === 'nativeSinglePass' || approach === 'nativeContentStream') {
        context.onPhase('copying', 0);
        const staging = join(
          destinationDir,
          `.import-${process.pid}-${benchImportStagingSequence++}.importing`,
        );
        const size =
          approach === 'nativeSinglePass' ? (await stat(item.uri)).size : null;
        const start = performance.now();
        const result = await nativeMirrorCopyAndHash(
          item.uri,
          staging,
          size,
          stats.counters,
          stats.timings,
          context.signal,
          (bytes) => {
            if (size !== null && size > 0) {
              context.onPhase('copying', Math.min(0.99, bytes / size));
            }
          },
        );
        stats.nativeImportMs += performance.now() - start;
        const finished = await finishStaged(staging, result.sha256);
        context.onPhase('saving', 1);
        return finished;
      }

      const size = (await stat(item.uri)).size;
      context.onPhase('hashing', 0);
      const hashStart = performance.now();
      const digest =
        mirror === 'legacy'
          ? await hashFileLegacyMirror(
              item.uri,
              size,
              stats.counters,
              context.signal,
              stats.timings,
            )
          : await hashFileOptimized(
              item.uri,
              size,
              stats.counters,
              context.signal,
              stats.timings,
            );
      stats.hashMs += performance.now() - hashStart;
      const existing = known.get(digest);
      if (existing) return { track: existing, duplicate: true };

      const destination = join(destinationDir, `${digest}.mp3`);
      const staging = `${destination}.importing`;
      context.onPhase('copying', 0);
      const copyStart = performance.now();
      if (mirror === 'legacy') {
        // Legacy import used FileSystem.copyAsync, mirrored by native copyFile.
        await copyFile(item.uri, staging);
        stats.counters.copyCalls += 1;
        stats.counters.copyBytes += size;
      } else {
        await streamCopyFile(item.uri, staging, size, stats.counters, stats.timings);
      }
      const copied = await stat(staging);
      if (copied.size !== size) throw new Error('Incomplete import copy');
      await rename(staging, destination);
      stats.copyMs += performance.now() - copyStart;
      context.onPhase('saving', 1);
      known.set(digest, destination);
      return { track: destination, duplicate: false };
    },
  };
}

async function nodeCryptoDigest(uri, totalBytes) {
  const handle = await open(uri, 'r');
  const hash = createHash('sha256');
  try {
    let position = 0;
    while (position < totalBytes) {
      const length = Math.min(CHUNK_SIZE, totalBytes - position);
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buffer, 0, length, position);
      if (bytesRead <= 0) throw new Error('Short read while seeding digests');
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
  } finally {
    await handle.close();
  }
  return hash.digest('hex');
}

/**
 * Synthetic Node mirror of File.digest('SHA-256'): read the finished file once
 * through a native-style handle and hash with Node's native OpenSSL crypto.
 * This models the trade-off made by the mobile native digest path (one extra
 * sequential read substituted for per-chunk JS SHA-256), not device speed.
 */
async function nodeNativeDigestFile(uri, totalBytes, counters) {
  const handle = await open(uri, 'r');
  counters.opens += 1;
  const hash = createHash('sha256');
  try {
    let position = 0;
    while (position < totalBytes) {
      const length = Math.min(CHUNK_SIZE, totalBytes - position);
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buffer, 0, length, position);
      if (bytesRead <= 0) throw new Error('Short read while computing native digest');
      counters.readCalls += 1;
      counters.readBytes += bytesRead;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
  } finally {
    await handle.close();
  }
  return hash.digest('hex');
}

function summarizeImportRuns(runs, count, fileBytes) {
  const medianWall = nearestRank(runs.map((run) => run.wallMs));
  const medianHash = nearestRank(runs.map((run) => run.hashMs ?? 0));
  const medianCopy = nearestRank(runs.map((run) => run.copyMs ?? 0));
  const medianSinglePass = nearestRank(runs.map((run) => run.singlePassMs ?? 0));
  const medianNativeImport = nearestRank(runs.map((run) => run.nativeImportMs ?? 0));
  const medianReadMs = nearestRank(
    runs.map((run) => run.timings?.readMs ?? run.readMs ?? 0),
  );
  const medianWriteMs = nearestRank(
    runs.map((run) => run.timings?.writeMs ?? run.writeMs ?? 0),
  );
  const medianHashSyncMs = nearestRank(
    runs.map((run) => run.timings?.hashMs ?? run.hashSyncMs ?? 0),
  );
  const medianCounterValuesForRun = medianCounterValues(runs);
  const perFileCounters = counterPerFile(
    Object.fromEntries(
      Object.entries(medianCounterValuesForRun).map(([key, value]) => [key, value / count]),
    ),
  );
  return {
    wallMedianMs: round(medianWall),
    perFileWallMs: round(medianWall / count),
    throughputMBps: round((count * fileBytes) / MIB / (medianWall / 1000)),
    stageMsPerFile: {
      hash: round(medianHash / count),
      copyAndPromote: round(medianCopy / count),
      singlePassStreamAndHash: round(medianSinglePass / count),
      nativeImportStreamAndHash: round(medianNativeImport / count),
      read: round(medianReadMs / count),
      write: round(medianWriteMs / count),
      sha256: round(medianHashSyncMs / count),
    },
    ioCountersPerFile: perFileCounters,
    reasoning: {
      bytesReadPerFile: roundInt(medianCounterValuesForRun.readBytes / count),
      bytesWrittenPerFile: roundInt(medianCounterValuesForRun.writeBytes / count),
      bytesHashedPerFile: roundInt(medianCounterValuesForRun.hashBytes / count),
      bytesCopiedPerFile: roundInt(medianCounterValuesForRun.copyBytes / count),
    },
    repsMs: runs.map((run) => round(run.wallMs)),
  };
}

async function benchImportMirror(mirror, approach, sources, sizeBytes) {
  const label = `${mirror}-${approach}`;
  const uniqueRuns = [];
  let lastUniqueResult;
  for (let rep = 0; rep < REPS; rep += 1) {
    const dest = join(destDir, `${label}-unique-${sizeBytes}-${rep}`);
    await mkdir(dest, { recursive: true });
    const adapter = makeImportAdapter(dest, mirror, approach);
    const start = performance.now();
    lastUniqueResult = await runImportBatch(
      sources,
      (item, context) => adapter.importOne(item, context),
      { concurrency: CONCURRENCY },
    );
    const wallMs = performance.now() - start;
    if (lastUniqueResult.imported.length !== sources.length || lastUniqueResult.failures.length > 0) {
      throw new Error(`Unexpected import result for ${label} ${sources.length} files`);
    }
    uniqueRuns.push({
      wallMs,
      hashMs: adapter.stats.hashMs,
      copyMs: adapter.stats.copyMs,
      singlePassMs: adapter.stats.singlePassMs,
      nativeImportMs: adapter.stats.nativeImportMs,
      timings: adapter.stats.timings,
      counters: adapter.stats.counters,
    });
  }

  const duplicateRuns = [];
  let lastDuplicateResult;
  for (let rep = 0; rep < REPS; rep += 1) {
    const dest = join(destDir, `${label}-duplicate-${sizeBytes}-${rep}`);
    await mkdir(dest, { recursive: true });
    const adapter = makeImportAdapter(dest, mirror, approach);
    for (const source of sources) {
      adapter.known.set(await nodeCryptoDigest(source.uri, sizeBytes), 'existing');
    }
    const start = performance.now();
    lastDuplicateResult = await runImportBatch(
      sources,
      (item, context) => adapter.importOne(item, context),
      { concurrency: CONCURRENCY },
    );
    const wallMs = performance.now() - start;
    if (
      lastDuplicateResult.imported.length !== 0 ||
      lastDuplicateResult.duplicates.length !== sources.length
    ) {
      throw new Error(`Expected duplicate import to skip ${sources.length} files`);
    }
    duplicateRuns.push({
      wallMs,
      hashMs: adapter.stats.hashMs,
      copyMs: adapter.stats.copyMs,
      singlePassMs: adapter.stats.singlePassMs,
      nativeImportMs: adapter.stats.nativeImportMs,
      timings: adapter.stats.timings,
      counters: adapter.stats.counters,
    });
  }

  return {
    unique: summarizeImportRuns(uniqueRuns, sources.length, sizeBytes),
    duplicate: summarizeImportRuns(duplicateRuns, sources.length, sizeBytes),
  };
}

async function benchImports() {
  const results = {};
  for (const { sizeMiB, files } of IMPORT_CASES) {
    const sizeBytes = sizeMiB * MIB;
    const sources = await makeSources(
      files,
      sizeBytes,
      join(pickedDir, `import-${sizeMiB}MiB`),
    );
    const entry = {
      fileSizeMiB: sizeMiB,
      files,
      concurrency: CONCURRENCY,
      reps: REPS,
      // Existing JS-mediated path: native FileHandle read/write per 1 MiB
      // chunk through the bridge, hashing in JS.
      hashThenCopy: await benchImportMirror('optimized', 'hashFirst', sources, sizeBytes),
      singlePass: await benchImportMirror('optimized', 'singlePass', sources, sizeBytes),
      // Synthetic Node mirrors of the native module's sequential 256 KiB loop.
      nativeSinglePass: await benchImportMirror(
        'optimized',
        'nativeSinglePass',
        sources,
        sizeBytes,
      ),
      nativeContentStream: await benchImportMirror(
        'optimized',
        'nativeContentStream',
        sources,
        sizeBytes,
      ),
      ...(COMPARE
        ? { legacyMirror: await benchImportMirror('legacy', 'hashFirst', sources, sizeBytes) }
        : {}),
    };
    results[`${sizeMiB}MiB`] = entry;
  }
  return results;
}

async function benchImportConcurrency() {
  const { sizeMiB, files, workers } = IMPORT_CONCURRENCY_SWEEP;
  const sizeBytes = sizeMiB * MIB;
  const sources = await makeSources(
    files,
    sizeBytes,
    join(pickedDir, `concurrency-${sizeMiB}MiB`),
  );
  const results = {};
  for (const workersCount of workers) {
    const runs = [];
    for (let rep = 0; rep < REPS; rep += 1) {
      const dest = join(destDir, `concurrency-${sizeBytes}-${workersCount}-${rep}`);
      await mkdir(dest, { recursive: true });
      const adapter = makeImportAdapter(dest, 'optimized', 'nativeSinglePass');
      const start = performance.now();
      const outcome = await runImportBatch(
        sources,
        (item, context) => adapter.importOne(item, context),
        { concurrency: workersCount },
      );
      const wallMs = performance.now() - start;
      if (outcome.imported.length !== sources.length || outcome.failures.length > 0) {
        throw new Error(`Unexpected concurrency sweep result for ${workersCount} workers`);
      }
      runs.push({
        wallMs,
        hashMs: adapter.stats.hashMs,
        copyMs: adapter.stats.copyMs,
        singlePassMs: adapter.stats.singlePassMs,
        nativeImportMs: adapter.stats.nativeImportMs,
        timings: adapter.stats.timings,
        counters: adapter.stats.counters,
      });
    }
    results[`${workersCount}workers`] = {
      workers: workersCount,
      ...summarizeImportRuns(runs, sources.length, sizeBytes),
    };
  }
  const fastestSyntheticConfig =
    Object.entries(results).sort(
      ([, left], [, right]) => left.wallMedianMs - right.wallMedianMs,
    )[0]?.[0] ?? null;
  return {
    fileSizeMiB: sizeMiB,
    files: sources.length,
    reps: REPS,
    workersTried: workers,
    fastestSyntheticConfig,
    results,
    limitation:
      'Synthetic Node/Linux mirror of the native single-pass copy+hash loop over temp files. Node libuv threadpool, JS-level hashing, page cache and CPU differ from Android/iOS providers and storage, so this sweep is evidence about the mirror only and does not prove a worker count is optimal on a physical device.',
  };
}

function startRangeServer(payload) {
  const requests = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    requests.push({ path: url.pathname, range: request.headers.range ?? null });
    if (url.pathname === '/slow') {
      const slowPayload = payload.subarray(0, 16 * MIB);
      const start = Number(/^bytes=(\d+)-$/.exec(request.headers.range ?? '')?.[1] ?? 0);
      if (start >= slowPayload.length) {
        response.writeHead(416, { 'Content-Range': `bytes */${slowPayload.length}` });
        response.end();
        return;
      }
      response.writeHead(start > 0 ? 206 : 200, {
        'Content-Length': String(slowPayload.length - start),
        ...(start > 0
          ? { 'Content-Range': `bytes ${start}-${slowPayload.length - 1}/${slowPayload.length}` }
          : {}),
      });
      let offset = start;
      const step = 64 * 1024;
      const pump = () => {
        if (response.writableEnded || request.destroyed) return;
        if (offset >= slowPayload.length) {
          response.end();
          return;
        }
        const end = Math.min(offset + step, slowPayload.length);
        response.write(slowPayload.subarray(offset, end));
        offset = end;
        setTimeout(pump, 8);
      };
      pump();
      request.on('close', () => {
        if (!response.writableEnded) response.destroy();
      });
      return;
    }
    let body = payload;
    if (url.pathname.startsWith('/file/')) {
      const requestedMiB = Number(url.pathname.slice('/file/'.length));
      if (!Number.isFinite(requestedMiB) || requestedMiB <= 0) {
        response.writeHead(404);
        response.end();
        return;
      }
      body = payload.subarray(0, Math.min(payload.length, requestedMiB * MIB));
    }
    const start = Number(/^bytes=(\d+)-$/.exec(request.headers.range ?? '')?.[1] ?? 0);
    if (start >= body.length) {
      response.writeHead(416, { 'Content-Range': `bytes */${body.length}` });
      response.end();
      return;
    }
    response.writeHead(start > 0 ? 206 : 200, {
      'Content-Length': String(body.length - start),
      ...(start > 0
        ? { 'Content-Range': `bytes ${start}-${body.length - 1}/${body.length}` }
        : {}),
    });
    response.end(body.subarray(start));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No server address');
      resolve({ base: `http://127.0.0.1:${address.port}`, server, requests });
    });
  });
}

/**
 * Mirror the new expo download sink: hash any resumed prefix once on open,
 * then hash incoming chunks as they are written (512 KiB write coalescing,
 * direct full-size chunk writes, truncate resets the hash).
 */
async function createNodeHashingSink(uri, expectedBytes, counters, metrics) {
  const info = await stat(uri).catch(() => null);
  let currentSize = info?.size ?? 0;
  let hash = sha256.create();
  if (!info) {
    await writeFile(uri, new Uint8Array(0));
  }
  if (expectedBytes > 0 && currentSize > expectedBytes) {
    await writeFile(uri, new Uint8Array(0));
    currentSize = 0;
  } else if (currentSize > 0) {
    const readHandle = await open(uri, 'r');
    counters.opens += 1;
    try {
      let position = 0;
      while (position < currentSize) {
        const length = Math.min(CHUNK_SIZE, currentSize - position);
        const buffer = Buffer.allocUnsafe(length);
        const readStarted = metrics?.now();
        const { bytesRead } = await readHandle.read(buffer, 0, length, position);
        if (bytesRead <= 0) throw new Error('Partial download ended while hashing');
        counters.readCalls += 1;
        counters.readBytes += bytesRead;
        if (metrics) {
          metrics.record('guestResumeRead', metrics.now() - readStarted, bytesRead);
          metrics.measureSync('guestSha256', bytesRead, () => hash.update(buffer.subarray(0, bytesRead)));
        } else {
          hash.update(buffer.subarray(0, bytesRead));
        }
        counters.hashCalls += 1;
        counters.hashBytes += bytesRead;
        position += bytesRead;
      }
    } finally {
      await readHandle.close();
    }
  }

  let handle = await open(uri, 'a');
  counters.opens += 1;
  let closed = false;
  const writeBuffer = Buffer.allocUnsafe(WRITE_CHUNK_SIZE);
  let buffered = 0;

  const writeAndHash = async (bytes) => {
    const writeBytes = async () => {
      let written = 0;
      while (written < bytes.byteLength) {
        const result = await handle.write(bytes, written, bytes.byteLength - written);
        if (result.bytesWritten <= 0) throw new Error('Short write in download sink');
        written += result.bytesWritten;
      }
    };
    if (metrics) {
      await metrics.measure('guestSinkWrite', bytes.byteLength, writeBytes);
      metrics.measureSync('guestSha256', bytes.byteLength, () => hash.update(bytes));
    } else {
      await writeBytes();
      hash.update(bytes);
    }
    counters.writeCalls += 1;
    counters.writeBytes += bytes.byteLength;
    counters.hashCalls += 1;
    counters.hashBytes += bytes.byteLength;
    currentSize += bytes.byteLength;
  };

  const flush = async () => {
    if (buffered === 0) return;
    const view = writeBuffer.subarray(0, buffered);
    await writeAndHash(view);
    buffered = 0;
  };

  return {
    async size() {
      return currentSize;
    },
    async append(chunk) {
      if (closed) throw new Error('Download sink is closed');
      const length = chunk.byteLength;
      if (length === 0) return;
      let offset = 0;
      while (offset < length) {
        if (buffered === 0 && length - offset >= WRITE_CHUNK_SIZE) {
          await writeAndHash(chunk.subarray(offset));
          offset = length;
          break;
        }
        const room = WRITE_CHUNK_SIZE - buffered;
        const take = Math.min(room, length - offset);
        writeBuffer.set(chunk.subarray(offset, offset + take), buffered);
        buffered += take;
        offset += take;
        if (buffered >= WRITE_CHUNK_SIZE) await flush();
      }
    },
    async truncate() {
      if (closed) return;
      buffered = 0;
      await handle.close();
      await writeFile(uri, new Uint8Array(0));
      handle = await open(uri, 'a');
      counters.opens += 1;
      hash = sha256.create();
      currentSize = 0;
    },
    async close() {
      if (closed) return;
      closed = true;
      try {
        await flush();
      } finally {
        await handle.close();
      }
    },
    digest() {
      return hash.hex();
    },
  };
}

/** Plain baseline sink: write only, no incremental hash. */
async function createNodePlainSink(uri, counters) {
  const info = await stat(uri).catch(() => null);
  let currentSize = info?.size ?? 0;
  if (!info) await writeFile(uri, new Uint8Array(0));
  let handle = await open(uri, 'a');
  counters.opens += 1;
  let closed = false;
  const writeBuffer = Buffer.allocUnsafe(WRITE_CHUNK_SIZE);
  let buffered = 0;

  const write = async (bytes) => {
    let written = 0;
    while (written < bytes.byteLength) {
      const result = await handle.write(bytes, written, bytes.byteLength - written);
      if (result.bytesWritten <= 0) throw new Error('Short write in download sink');
      written += result.bytesWritten;
    }
    counters.writeCalls += 1;
    counters.writeBytes += bytes.byteLength;
    currentSize += bytes.byteLength;
  };

  const flush = async () => {
    if (buffered === 0) return;
    await write(writeBuffer.subarray(0, buffered));
    buffered = 0;
  };

  return {
    async size() {
      return currentSize;
    },
    async append(chunk) {
      if (closed) throw new Error('Download sink is closed');
      const length = chunk.byteLength;
      if (length === 0) return;
      let offset = 0;
      while (offset < length) {
        if (buffered === 0 && length - offset >= WRITE_CHUNK_SIZE) {
          await write(chunk.subarray(offset));
          offset = length;
          break;
        }
        const room = WRITE_CHUNK_SIZE - buffered;
        const take = Math.min(room, length - offset);
        writeBuffer.set(chunk.subarray(offset, offset + take), buffered);
        buffered += take;
        offset += take;
        if (buffered >= WRITE_CHUNK_SIZE) await flush();
      }
    },
    async truncate() {
      if (closed) return;
      buffered = 0;
      await handle.close();
      await writeFile(uri, new Uint8Array(0));
      handle = await open(uri, 'a');
      counters.opens += 1;
      currentSize = 0;
    },
    async close() {
      if (closed) return;
      closed = true;
      try {
        await flush();
      } finally {
        await handle.close();
      }
    },
  };
}

function summarizeMetricsSnapshots(snapshots) {
  const valid = snapshots.filter(Boolean);
  if (valid.length === 0) return null;
  const stageNames = [
    ...new Set(valid.flatMap((snapshot) => Object.keys(snapshot.stages))),
  ].sort();
  const stages = {};
  for (const stage of stageNames) {
    const withStage = valid.filter((snapshot) => snapshot.stages[stage]);
    stages[stage] = {
      medianTotalMs: round(
        nearestRank(withStage.map((snapshot) => snapshot.stages[stage].totalMs)),
        3,
      ),
      medianMaxMs: round(
        nearestRank(withStage.map((snapshot) => snapshot.stages[stage].maxMs)),
        3,
      ),
      medianCount: roundInt(
        nearestRank(withStage.map((snapshot) => snapshot.stages[stage].count)),
      ),
      bytes: roundInt(nearestRank(withStage.map((snapshot) => snapshot.stages[stage].bytes))),
    };
  }
  return {
    medianTotalMs: round(nearestRank(valid.map((snapshot) => snapshot.totalMs)), 3),
    medianFirstChunkMs: round(
      nearestRank(valid.map((snapshot) => snapshot.firstChunkMs ?? 0)),
      3,
    ),
    medianMaxChunkIntervalMs: round(
      nearestRank(valid.map((snapshot) => snapshot.maxChunkIntervalMs ?? 0)),
      3,
    ),
    transferredBytes: roundInt(nearestRank(valid.map((snapshot) => snapshot.transferredBytes))),
    chunks: roundInt(nearestRank(valid.map((snapshot) => snapshot.chunks))),
    stages,
    note:
      'Guest stages measured on Node mirrors; guestReceive includes fetch/network wait and guestSqliteInsert is not modeled in Node.',
  };
}

function summarizeDownloadRuns(runs, sizeBytes) {
  const medianTotal = nearestRank(runs.map((run) => run.totalMs));
  const medianDownload = nearestRank(runs.map((run) => run.downloadMs));
  const medianVerify = nearestRank(runs.map((run) => run.verifyMs));
  const medianCounterValuesForRun = medianCounterValues(runs);
  return {
    downloadMedianMs: round(medianDownload),
    standaloneVerifyMedianMs: round(medianVerify),
    totalEndToEndMedianMs: round(medianTotal),
    throughputMBps: round(sizeBytes / MIB / (medianTotal / 1000)),
    reps: {
      downloadMs: runs.map((run) => round(run.downloadMs)),
      verifyMs: runs.map((run) => round(run.verifyMs)),
      totalMs: runs.map((run) => round(run.totalMs)),
    },
    ioPerRun: medianCounterValuesForRun,
    reasoning: {
      diskReadBytes: medianCounterValuesForRun.readBytes,
      diskWriteBytes: medianCounterValuesForRun.writeBytes,
      hashedBytes: medianCounterValuesForRun.hashBytes,
      postDownloadVerifyReadBytes: roundInt(
        nearestRank(runs.map((run) => run.verifyReadBytes)),
      ),
    },
    metrics: summarizeMetricsSnapshots(runs.map((run) => run.metricsSnapshot)),
  };
}

async function benchDownloadMirror(
  mirror,
  baseUrl,
  sizeMiB,
  sizeBytes,
  expectedSha,
  requests,
) {
  const freshRuns = [];
  const resumeRuns = [];
  let resumedRange = null;

  for (let rep = 0; rep < REPS; rep += 1) {
    const freshTarget = join(downloadDir, `fresh-${mirror}-${sizeMiB}-${rep}.part`);
    const freshFinal = join(downloadDir, `fresh-${mirror}-${sizeMiB}-${rep}.mp3`);
    await rm(freshTarget, { force: true });
    await rm(freshFinal, { force: true });
    const freshCounters = createCounters();
    const freshMetrics =
      mirror === 'optimized'
        ? new TransferMetrics('guest', { traceId: `fresh-${sizeMiB}-${rep}` })
        : null;
    let freshDigest;
    let verifyReadBytes = 0;
    let verifyMs = 0;
    const freshRequestStart = requests.length;
    const freshStart = performance.now();
    if (mirror === 'optimized') {
      const sink = await createNodeHashingSink(
        freshTarget,
        sizeBytes,
        freshCounters,
        freshMetrics,
      );
      await downloadWithResume({
        url: `${baseUrl}/file/${sizeMiB}`,
        expectedBytes: sizeBytes,
        openSink: async () => sink,
        fetchImpl: fetch,
        ...(freshMetrics ? { metrics: freshMetrics } : {}),
      });
      freshDigest = sink.digest();
    } else if (mirror === 'nativeDigest') {
      await downloadWithResume({
        url: `${baseUrl}/file/${sizeMiB}`,
        expectedBytes: sizeBytes,
        openSink: async () => createNodePlainSink(freshTarget, freshCounters),
        fetchImpl: fetch,
      });
      const verifyStart = performance.now();
      const beforeRead = freshCounters.readBytes;
      freshDigest = await nodeNativeDigestFile(freshTarget, sizeBytes, freshCounters);
      verifyMs = performance.now() - verifyStart;
      verifyReadBytes = freshCounters.readBytes - beforeRead;
    } else {
      await downloadWithResume({
        url: `${baseUrl}/file/${sizeMiB}`,
        expectedBytes: sizeBytes,
        openSink: async () => createNodePlainSink(freshTarget, freshCounters),
        fetchImpl: fetch,
      });
      const verifyStart = performance.now();
      const beforeRead = freshCounters.readBytes;
      freshDigest = await hashFileOptimized(freshTarget, sizeBytes, freshCounters);
      verifyMs = performance.now() - verifyStart;
      verifyReadBytes = freshCounters.readBytes - beforeRead;
    }
    const downloadMs = performance.now() - freshStart - verifyMs;
    const totalMs = downloadMs + verifyMs;
    const freshDisk = await stat(freshTarget);
    if (freshDisk.size !== sizeBytes || freshDigest !== expectedSha) {
      throw new Error(`Fresh ${mirror} download verification failed for ${sizeMiB} MiB`);
    }
    if (requests.slice(freshRequestStart).some((request) => request.range !== null)) {
      throw new Error('Fresh download unexpectedly sent a Range header');
    }
    if (freshMetrics) {
      await freshMetrics.measure('guestPromote', sizeBytes, () => rename(freshTarget, freshFinal));
    } else {
      await rename(freshTarget, freshFinal);
    }
    freshRuns.push({
      downloadMs,
      verifyMs,
      totalMs,
      verifyReadBytes,
      counters: freshCounters,
      metricsSnapshot: freshMetrics?.snapshot() ?? null,
    });

    const resumeTarget = join(downloadDir, `resume-${mirror}-${sizeMiB}-${rep}.part`);
    const resumeFinal = join(downloadDir, `resume-${mirror}-${sizeMiB}-${rep}.mp3`);
    const half = Math.floor(sizeBytes / 2);
    await rm(resumeFinal, { force: true });
    const payload = await stat(freshFinal);
    if (payload.size !== sizeBytes) throw new Error('Fresh file disappeared');
    const freshHandle = await open(freshFinal, 'r');
    try {
      const prefix = Buffer.allocUnsafe(half);
      const { bytesRead } = await freshHandle.read(prefix, 0, half, 0);
      if (bytesRead !== half) throw new Error('Could not seed resume file');
      await writeFile(resumeTarget, prefix);
    } finally {
      await freshHandle.close();
    }
    const resumeCounters = createCounters();
    const resumeMetrics =
      mirror === 'optimized'
        ? new TransferMetrics('guest', { traceId: `resume-${sizeMiB}-${rep}` })
        : null;
    let resumeDigest;
    let resumeVerifyReadBytes = 0;
    let resumeVerifyMs = 0;
    const resumeRequestStart = requests.length;
    const resumeStart = performance.now();
    if (mirror === 'optimized') {
      const sink = await createNodeHashingSink(
        resumeTarget,
        sizeBytes,
        resumeCounters,
        resumeMetrics,
      );
      const result = await downloadWithResume({
        url: `${baseUrl}/file/${sizeMiB}`,
        expectedBytes: sizeBytes,
        openSink: async () => sink,
        fetchImpl: fetch,
        ...(resumeMetrics ? { metrics: resumeMetrics } : {}),
      });
      if (result.resumedFrom !== half) {
        throw new Error(`Resume ${mirror} did not report resumedFrom=${half}`);
      }
      resumeDigest = sink.digest();
    } else if (mirror === 'nativeDigest') {
      const result = await downloadWithResume({
        url: `${baseUrl}/file/${sizeMiB}`,
        expectedBytes: sizeBytes,
        openSink: async () => createNodePlainSink(resumeTarget, resumeCounters),
        fetchImpl: fetch,
      });
      if (result.resumedFrom !== half) {
        throw new Error(`Resume ${mirror} did not report resumedFrom=${half}`);
      }
      const verifyStart = performance.now();
      const beforeRead = resumeCounters.readBytes;
      resumeDigest = await nodeNativeDigestFile(resumeTarget, sizeBytes, resumeCounters);
      resumeVerifyMs = performance.now() - verifyStart;
      resumeVerifyReadBytes = resumeCounters.readBytes - beforeRead;
    } else {
      const result = await downloadWithResume({
        url: `${baseUrl}/file/${sizeMiB}`,
        expectedBytes: sizeBytes,
        openSink: async () => createNodePlainSink(resumeTarget, resumeCounters),
        fetchImpl: fetch,
      });
      if (result.resumedFrom !== half) {
        throw new Error(`Resume ${mirror} did not report resumedFrom=${half}`);
      }
      const verifyStart = performance.now();
      const beforeRead = resumeCounters.readBytes;
      resumeDigest = await hashFileOptimized(resumeTarget, sizeBytes, resumeCounters);
      resumeVerifyMs = performance.now() - verifyStart;
      resumeVerifyReadBytes = resumeCounters.readBytes - beforeRead;
    }
    const resumeDownloadMs = performance.now() - resumeStart - resumeVerifyMs;
    const resumeTotalMs = resumeDownloadMs + resumeVerifyMs;
    const resumeDisk = await stat(resumeTarget);
    if (resumeDisk.size !== sizeBytes || resumeDigest !== expectedSha) {
      throw new Error(`Resumed ${mirror} download verification failed for ${sizeMiB} MiB`);
    }
    const resumeRequests = requests.slice(resumeRequestStart);
    if (resumeRequests.length === 0 || resumeRequests[0].range !== `bytes=${half}-`) {
      throw new Error(`Resume ${mirror} did not send Range: bytes=${half}-`);
    }
    resumedRange = resumeRequests[0].range;
    if (resumeMetrics) {
      await resumeMetrics.measure('guestPromote', sizeBytes, () =>
        rename(resumeTarget, resumeFinal),
      );
    } else {
      await rename(resumeTarget, resumeFinal);
    }
    resumeRuns.push({
      downloadMs: resumeDownloadMs,
      verifyMs: resumeVerifyMs,
      totalMs: resumeTotalMs,
      verifyReadBytes: resumeVerifyReadBytes,
      counters: resumeCounters,
      metricsSnapshot: resumeMetrics?.snapshot() ?? null,
    });
    await rm(freshFinal, { force: true });
    await rm(resumeFinal, { force: true });
    await rm(freshTarget, { force: true });
    await rm(resumeTarget, { force: true });
  }

  return {
    fresh: summarizeDownloadRuns(freshRuns, sizeBytes),
    resumedFromHalf: {
      resumedFromBytes: Math.floor(sizeBytes / 2),
      rangeHeader: resumedRange,
      ...summarizeDownloadRuns(resumeRuns, sizeBytes),
    },
  };
}

async function benchDownloads() {
  const maxPayload = Buffer.allocUnsafe(50 * MIB);
  for (let offset = 0; offset < maxPayload.length; offset += 4) {
    maxPayload.writeUInt32LE((offset * 2246822519 + 7) >>> 0, offset);
  }
  const { base: baseUrl, server, requests } = await startRangeServer(maxPayload);
  await mkdir(downloadDir, { recursive: true });
  const results = {};
  try {
    for (const sizeMiB of DOWNLOAD_SIZES_MIB) {
      const sizeBytes = sizeMiB * MIB;
      const expectedSha = createHash('sha256')
        .update(maxPayload.subarray(0, sizeBytes))
        .digest('hex');
      results[`${sizeMiB}MiB`] = {
        fileSizeMiB: sizeMiB,
        reps: REPS,
        optimized: await benchDownloadMirror(
          'optimized',
          baseUrl,
          sizeMiB,
          sizeBytes,
          expectedSha,
          requests,
        ),
        nativeDigestMirror: await benchDownloadMirror(
          'nativeDigest',
          baseUrl,
          sizeMiB,
          sizeBytes,
          expectedSha,
          requests,
        ),
        ...(COMPARE
          ? {
              baselineMirror: await benchDownloadMirror(
                'baseline',
                baseUrl,
                sizeMiB,
                sizeBytes,
                expectedSha,
                requests,
              ),
            }
          : {}),
      };
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve()));
  }
  return results;
}

function makeTracks(count) {
  const tracks = [];
  for (let index = 0; index < count; index += 1) {
    const digest = createHash('sha256').update(`track-${index}`).digest('hex');
    tracks.push({
      id: digest,
      title: `Track ${index}`,
      artist: 'Bench',
      album: '',
      durationMs: 180_000,
      mimeType: 'audio/mpeg',
      sizeBytes: 4_000_000,
      sha256: digest,
      artworkColor: '#D6FF3F',
      addedAt: index + 1,
    });
  }
  return tracks;
}

async function benchQueueTransition() {
  const tracks = makeTracks(100);
  const manifest = {
    v: 1,
    sessionId: 'bench',
    tracks: tracks.map((track) => ({
      id: track.id,
      sha256: track.sha256,
      sizeBytes: track.sizeBytes,
      mimeType: track.mimeType,
      durationMs: track.durationMs,
    })),
  };
  const localSha = tracks.filter((_, index) => index % 3 === 0).map((track) => track.sha256);

  const planIterations = 2000;
  const planStart = performance.now();
  let plan;
  for (let index = 0; index < planIterations; index += 1) {
    plan = planLibraryTransfer({
      manifest,
      localSha256: localSha,
      currentTrack: tracks[0],
      queue: tracks.slice(1),
      policy: index % 2 === 0 ? 'next-three' : 'entire-queue',
    });
  }
  const planUsPerCall = ((performance.now() - planStart) * 1000) / planIterations;
  if (!plan) throw new Error('plan missing');

  const payload = Buffer.allocUnsafe(8 * MIB);
  for (let offset = 0; offset < payload.length; offset += 4) {
    payload.writeUInt32LE((offset * 747796405 + 11) >>> 0, offset);
  }
  const { base, server } = await startRangeServer(payload);
  await mkdir(downloadDir, { recursive: true });
  const transitionTimes = [];
  try {
    for (let rep = 0; rep < 5; rep += 1) {
      const slowTarget = join(downloadDir, `queue-transition-${rep}.part`);
      const nextTarget = join(downloadDir, `queue-next-${rep}.mp3`);
      await rm(slowTarget, { force: true });
      await rm(nextTarget, { force: true });
      const slowController = new AbortController();
      let beginReleased;
      const reached = new Promise((resolve) => {
        beginReleased = resolve;
      });
      const slowDownload = downloadWithResume({
        url: `${base}/slow`,
        expectedBytes: 8 * MIB,
        openSink: async () => createNodePlainSink(slowTarget, createCounters()),
        fetchImpl: fetch,
        signal: slowController.signal,
        onProgress: (progress) => {
          if (progress.bytesWritten >= 256 * 1024) beginReleased();
        },
      }).catch((error) => error);
      await reached;
      const transitionStart = performance.now();
      const nextPlan = planLibraryTransfer({
        manifest,
        localSha256: localSha,
        currentTrack: tracks[1],
        queue: tracks.slice(2),
        policy: 'next',
      });
      if (!nextPlan.current) throw new Error('Expected missing current track in plan');
      slowController.abort();
      await slowDownload;
      const nextController = new AbortController();
      await downloadWithResume({
        url: `${base}/next`,
        expectedBytes: payload.length,
        openSink: async () => createNodePlainSink(nextTarget, createCounters()),
        fetchImpl: fetch,
        signal: nextController.signal,
      });
      transitionTimes.push(performance.now() - transitionStart);
      const preserved = await stat(slowTarget);
      const ready = await stat(nextTarget);
      if (preserved.size === 0 || ready.size !== payload.length) {
        throw new Error('Queue transition lost partial bytes or failed new track');
      }
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    queueTransition: {
      queueTracks: tracks.length,
      planMedianUs: round(planUsPerCall, 3),
      planIterations,
      cancelPrefetchToNewTrackReadyMedianMs: round(nearestRank(transitionTimes)),
      transitionRepsMs: transitionTimes.map((value) => round(value)),
      newTrackSizeMiB: 8,
      partialPreserved: true,
    },
  };
}

async function runTransportMirror(sourcePath, totalBytes, config) {
  const chunkSize = config.chunkKiB * 1024;
  const metrics = new TransferMetrics('host', { traceId: config.name });
  let listenerAdds = 0;
  let listenerRemoves = 0;
  if (!config.perWriteListeners) listenerAdds += 2;
  let base64Calls = 0;
  let sinkBytes = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  let failed = false;
  let nativeChain = Promise.resolve();
  const handle = await open(sourcePath, 'r');

  const writeSocket = (buffer) => {
    if (config.perWriteListeners) listenerAdds += 2;
    const start = metrics.now();
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    const encoded = buffer.toString('base64');
    base64Calls += 1;
    return new Promise((resolve) => {
      nativeChain = nativeChain.then(
        () =>
          new Promise((done) => {
            setImmediate(() => {
              const decoded = Buffer.from(encoded, 'base64');
              sinkBytes += decoded.byteLength;
              inFlight -= 1;
              if (config.perWriteListeners) listenerRemoves += 2;
              metrics.record('hostSocketWrite', metrics.now() - start, buffer.byteLength);
              metrics.markChunk(buffer.byteLength);
              resolve(true);
              done();
            });
          }),
      );
    });
  };

  try {
    const inflight = [];
    const settleOldest = async () => {
      const pending = inflight.shift();
      if (pending && !(await pending)) failed = true;
    };
    let offset = 0;
    while (offset < totalBytes && !failed) {
      if (inflight.length >= config.window) await settleOldest();
      const length = Math.min(chunkSize, totalBytes - offset);
      const buffer = Buffer.allocUnsafe(length);
      const readStart = metrics.now();
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      if (bytesRead <= 0) throw new Error('Short read in transport mirror');
      metrics.record('hostFileRead', metrics.now() - readStart, bytesRead);
      inflight.push(writeSocket(buffer.subarray(0, bytesRead)));
      offset += bytesRead;
    }
    while (inflight.length > 0) await settleOldest();
    await nativeChain;
  } finally {
    await handle.close();
    if (!config.perWriteListeners) listenerRemoves += 2;
  }
  if (failed || sinkBytes !== totalBytes) {
    throw new Error(`Transport mirror failed: sent ${sinkBytes} of ${totalBytes}`);
  }
  return {
    base64Calls,
    listenerAdds,
    listenerRemoves,
    maxInFlight,
    metricsSnapshot: metrics.snapshot(),
  };
}

function summarizeHostStages(snapshots) {
  const valid = snapshots.filter(Boolean);
  const out = {};
  for (const stage of ['hostFileRead', 'hostSocketWrite']) {
    const entries = valid.map((snapshot) => snapshot.stages[stage]).filter(Boolean);
    if (entries.length === 0) continue;
    out[stage] = {
      medianTotalMs: round(nearestRank(entries.map((entry) => entry.totalMs)), 3),
      medianMaxMs: round(nearestRank(entries.map((entry) => entry.maxMs)), 3),
      count: roundInt(nearestRank(entries.map((entry) => entry.count))),
      bytes: roundInt(nearestRank(entries.map((entry) => entry.bytes))),
    };
  }
  return out;
}

async function benchTransport() {
  const totalBytes = TRANSPORT_PAYLOAD_MIB * MIB;
  const sourcePath = join(root, 'transport-payload.bin');
  const payload = Buffer.allocUnsafe(totalBytes);
  for (let offset = 0; offset < payload.length; offset += 4) {
    payload.writeUInt32LE((offset * 2246822519 + 3) >>> 0, offset);
  }
  await writeFile(sourcePath, payload);
  const configs = {};
  for (const config of TRANSPORT_CONFIGS) {
    const runs = [];
    for (let rep = 0; rep < REPS; rep += 1) {
      const start = performance.now();
      const result = await runTransportMirror(sourcePath, totalBytes, config);
      runs.push({ wallMs: performance.now() - start, ...result });
    }
    const medianWall = nearestRank(runs.map((run) => run.wallMs));
    configs[config.name] = {
      chunkKiB: config.chunkKiB,
      window: config.window,
      perWriteListeners: config.perWriteListeners,
      production: Boolean(config.production),
      medianMs: round(medianWall),
      throughputMBps: round(totalBytes / MIB / (medianWall / 1000)),
      repsMs: runs.map((run) => round(run.wallMs)),
      base64Calls: roundInt(nearestRank(runs.map((run) => run.base64Calls))),
      listenerAdds: roundInt(nearestRank(runs.map((run) => run.listenerAdds))),
      listenerRemoves: roundInt(nearestRank(runs.map((run) => run.listenerRemoves))),
      maxInFlight: roundInt(nearestRank(runs.map((run) => run.maxInFlight))),
      hostStages: summarizeHostStages(runs.map((run) => run.metricsSnapshot)),
    };
  }
  const production = Object.entries(configs).find(([, value]) => value.production);
  return {
    payloadMiB: TRANSPORT_PAYLOAD_MIB,
    reps: REPS,
    productionConfig: production ? production[0] : null,
    configs,
    limitation:
      'Node mirror of JS Base64 encode -> serialized native decode/write callback and per-write listener registration. Node scheduling can complete callbacks before the next disk read, so maxInFlight may stay below the configured window; server unit tests verify the window bound. Does not measure the RN bridge, Android executor, iOS GCDAsyncSocket, TCP congestion or Wi-Fi.',
  };
}

async function benchSimultaneousGuests() {
  const sizeMiB = 10;
  const sizeBytes = sizeMiB * MIB;
  const guestCount = 3;
  const payload = Buffer.allocUnsafe(sizeBytes);
  for (let offset = 0; offset < payload.length; offset += 4) {
    payload.writeUInt32LE((offset * 2654435761 + 17) >>> 0, offset);
  }
  const expectedSha = createHash('sha256').update(payload).digest('hex');
  const { base, server } = await startRangeServer(payload);
  await mkdir(downloadDir, { recursive: true });

  // Concurrent guest downloads mirror the best current Android/iOS path:
  // write-only sink plus one native digest over the finished file.
  const downloadRuns = [];
  const transportRuns = [];
  const transportSource = join(root, 'simultaneous-transport.bin');
  await writeFile(transportSource, payload);
  const transportConfig = {
    name: 'simultaneous-production-mirror',
    chunkKiB: TRACK_STREAM_CHUNK_BYTES / 1024,
    window: TRACK_STREAM_WRITE_WINDOW,
    perWriteListeners: false,
  };
  try {
    for (let rep = 0; rep < REPS; rep += 1) {
      const targets = Array.from({ length: guestCount }, (_, index) =>
        join(downloadDir, `simultaneous-${rep}-${index}.part`),
      );
      await Promise.all(targets.map((target) => rm(target, { force: true })));
      const downloadStarted = performance.now();
      const guestDurations = await Promise.all(
        targets.map(async (target) => {
          const counters = createCounters();
          const guestStarted = performance.now();
          await downloadWithResume({
            url: `${base}/file/${sizeMiB}`,
            expectedBytes: sizeBytes,
            openSink: async () => createNodePlainSink(target, counters),
            fetchImpl: fetch,
          });
          const digest = await nodeNativeDigestFile(target, sizeBytes, counters);
          const disk = await stat(target);
          if (disk.size !== sizeBytes || digest !== expectedSha) {
            throw new Error(`Simultaneous guest ${target} failed verification`);
          }
          return performance.now() - guestStarted;
        }),
      );
      const wallMs = performance.now() - downloadStarted;
      await Promise.all(targets.map((target) => rm(target, { force: true })));
      downloadRuns.push({ wallMs, guestDurations });

      const transportStarted = performance.now();
      await Promise.all(
        Array.from({ length: guestCount }, () =>
          runTransportMirror(transportSource, sizeBytes, transportConfig),
        ),
      );
      transportRuns.push(performance.now() - transportStarted);
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  const medianDownloadWall = nearestRank(downloadRuns.map((run) => run.wallMs));
  const medianTransportWall = nearestRank(transportRuns);
  return {
    guests: guestCount,
    fileSizeMiB: sizeMiB,
    reps: REPS,
    downloads: {
      wallMedianMs: round(medianDownloadWall),
      guestDurationMedianMs: round(
        nearestRank(downloadRuns.flatMap((run) => run.guestDurations)),
      ),
      aggregateThroughputMBps: round((guestCount * sizeMiB) / (medianDownloadWall / 1000)),
      allGuestsVerified: true,
      wallRepsMs: downloadRuns.map((run) => round(run.wallMs)),
    },
    concurrentTransportStreams: {
      wallMedianMs: round(medianTransportWall),
      aggregateThroughputMBps: round((guestCount * sizeMiB) / (medianTransportWall / 1000)),
      wallRepsMs: transportRuns.map((run) => round(run)),
    },
    memory: memorySnapshot(),
    limitation:
      'Node/Linux localhost mirrors: all guests share one Node process, page cache and loopback interface. Real phones have separate Wi-Fi radios, TCP backpressure, flash storage and native bridge scheduling; use device traces for production capacity decisions.',
  };
}

async function main() {
  const memory = { before: memorySnapshot() };
  await mkdir(pickedDir, { recursive: true });
  await mkdir(destDir, { recursive: true });
  try {
    const environment = {
      runtime: `Node ${process.version}`,
      platform: `${process.platform} ${process.arch}`,
      reps: REPS,
      compareModes: COMPARE,
      scope:
        'Pure production modules + real temp files + local HTTP Range server; hash/copy/download strategy mirrored in Node. nativeSinglePass/nativeContentStream/nativeDigestMirror are synthetic Node mirrors of the Kotlin/Swift native modules, NOT measurements of Android/iOS native modules, hardware storage/providers, audio/UI, or physical devices.',
      importSizesMiB: IMPORT_CASES.map((entry) => entry.sizeMiB),
      downloadSizesMiB: DOWNLOAD_SIZES_MIB,
      importHashChunkBytes: CHUNK_SIZE,
      nativeImportBufferBytes: NATIVE_IMPORT_BUFFER_BYTES,
      downloadWriteBufferBytes: WRITE_CHUNK_SIZE,
      hostStreamChunkBytes: TRACK_STREAM_CHUNK_BYTES,
      hostStreamWriteWindow: TRACK_STREAM_WRITE_WINDOW,
      importConcurrencySweep: IMPORT_CONCURRENCY_SWEEP,
    };
    const imports = await benchImports();
    const importConcurrency = await benchImportConcurrency();
    memory.afterImports = memorySnapshot();
    const downloads = await benchDownloads();
    memory.afterDownloads = memorySnapshot();
    const simultaneousGuests = await benchSimultaneousGuests();
    memory.afterSimultaneousGuests = memorySnapshot();
    const transport = await benchTransport();
    const queue = await benchQueueTransition();
    memory.afterQueue = memorySnapshot();
    const results = {
      environment,
      memory,
      imports,
      importConcurrency,
      downloads,
      simultaneousGuests,
      transport,
      ...queue,
    };
    console.log(JSON.stringify(results, null, 2));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

await main();
