/**
 * JamSync Node benchmark harness.
 *
 * Scope (honest): this runs on Node.js/Linux against real temporary files and
 * a real local HTTP server that implements Range requests. It exercises the
 * production pure modules (`runImportBatch`, `downloadWithResume`,
 * `planLibraryTransfer`) and mirrors the mobile hash/copy strategy in Node.
 * It does NOT measure native expo-file-system, expo-sqlite, audio decoding, UI
 * frame time, on-device thermal throttling, or Wi-Fi hotspot bandwidth.
 *
 * Usage: npm run benchmark  (from the repository root)
 */
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { appendFile, copyFile, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';

import { runImportBatch } from '../src/lib/importQueue.ts';
import { planLibraryTransfer } from '../src/lib/manifestSync.ts';
import { downloadWithResume } from '../src/lib/resumableDownload.ts';

const require = createRequire(import.meta.url);
const { sha256 } = require('js-sha256');

const FILE_SIZE = 2 * 1024 * 1024;
const CHUNK_SIZE = 1024 * 1024;
const DOWNLOAD_SIZE = 24 * 1024 * 1024;
const CONCURRENCY = 3;
const REPS = 3;

const root = join(tmpdir(), `jamsync-bench-${process.pid}-${Date.now()}`);
const pickedDir = join(root, 'picked');
const destDir = join(root, 'tracks');
const downloadDir = join(root, 'downloads');

const nearestRank = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

const round = (value, digits = 2) => Number(value.toFixed(digits));

async function makeSources(count, size, dir) {
  await mkdir(dir, { recursive: true });
  // One random base padded per file; every file has distinct SHA-256 content.
  const base = Buffer.allocUnsafe(size);
  for (let offset = 0; offset < size; offset += 4) base.writeUInt32LE((offset * 2654435761) >>> 0, offset);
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

async function hashFileNode(uri, totalBytes, signal) {
  const handle = await open(uri, 'r');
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
      const { bytesRead } = await handle.read(buffer, 0, length, position);
      if (bytesRead <= 0) throw new Error('Short read while fingerprinting');
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
  } finally {
    await handle.close();
  }
  return hash.hex();
}

function makeImportAdapter(destinationDir) {
  const known = new Map();
  return {
    known,
    async importOne(item, context) {
      context.onPhase('hashing', 0);
      const info = await stat(item.uri);
      const digest = await hashFileNode(item.uri, info.size, context.signal);
      const existing = known.get(digest);
      if (existing) return { track: existing, duplicate: true };
      const destination = join(destinationDir, `${digest}.mp3`);
      const staging = `${destination}.importing`;
      context.onPhase('copying', 0);
      await copyFile(item.uri, staging);
      const copied = await stat(staging);
      if (copied.size !== info.size) throw new Error('Incomplete import copy');
      await rename(staging, destination);
      context.onPhase('saving', 1);
      known.set(digest, destination);
      return { track: destination, duplicate: false };
    },
  };
}

async function benchImports() {
  const out = {};
  for (const count of [10, 100]) {
    const sources = await makeSources(count, FILE_SIZE, join(pickedDir, `unique-${count}`));
    const uniqueTimes = [];
    for (let rep = 0; rep < REPS; rep += 1) {
      const dest = join(destDir, `unique-${count}-${rep}`);
      await mkdir(dest, { recursive: true });
      const adapter = makeImportAdapter(dest);
      const start = performance.now();
      const result = await runImportBatch(
        sources,
        (item, context) => adapter.importOne(item, context),
        { concurrency: CONCURRENCY },
      );
      const elapsed = performance.now() - start;
      if (result.imported.length !== count || result.failures.length > 0) {
        throw new Error(`Unexpected import result for ${count}`);
      }
      uniqueTimes.push(elapsed);
    }
    const uniqueMedian = nearestRank(uniqueTimes);

    const duplicateTimes = [];
    let lastResult;
    for (let rep = 0; rep < REPS; rep += 1) {
      const dest = join(destDir, `duplicate-${count}-${rep}`);
      await mkdir(dest, { recursive: true });
      const adapter = makeImportAdapter(dest);
      // Seed the same SHA-256 set the unique import would have inserted.
      for (const source of sources) {
        const info = await stat(source.uri);
        adapter.known.set(await hashFileNode(source.uri, info.size), 'existing');
      }
      const start = performance.now();
      lastResult = await runImportBatch(
        sources,
        (item, context) => adapter.importOne(item, context),
        { concurrency: CONCURRENCY },
      );
      duplicateTimes.push(performance.now() - start);
    }
    if (lastResult.imported.length !== 0 || lastResult.duplicates.length !== count) {
      throw new Error(`Expected duplicate import to skip ${count} files`);
    }
    const duplicateMedian = nearestRank(duplicateTimes);

    out[`import${count}`] = {
      files: count,
      fileSizeMiB: FILE_SIZE / 1024 / 1024,
      concurrency: CONCURRENCY,
      medianMs: round(uniqueMedian),
      perFileMs: round(uniqueMedian / count),
      throughputMBps: round((count * FILE_SIZE) / 1024 / 1024 / (uniqueMedian / 1000)),
      repsMs: uniqueTimes.map((value) => round(value)),
      duplicateMedianMs: round(duplicateMedian),
      duplicatePerFileMs: round(duplicateMedian / count),
      duplicateCopies: 0,
      duplicateRepsMs: duplicateTimes.map((value) => round(value)),
    };
  }
  return out;
}

function startRangeServer(payload) {
  const requests = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    requests.push({ path: url.pathname, range: request.headers.range ?? null });
    if (url.pathname === '/slow') {
      const slowPayload = payload.subarray(0, 16 * 1024 * 1024);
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
    const start = Number(/^bytes=(\d+)-$/.exec(request.headers.range ?? '')?.[1] ?? 0);
    if (start >= payload.length) {
      response.writeHead(416, { 'Content-Range': `bytes */${payload.length}` });
      response.end();
      return;
    }
    response.writeHead(start > 0 ? 206 : 200, {
      'Content-Length': String(payload.length - start),
      ...(start > 0
        ? { 'Content-Range': `bytes ${start}-${payload.length - 1}/${payload.length}` }
        : {}),
    });
    response.end(payload.subarray(start));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No server address');
      resolve({ base: `http://127.0.0.1:${address.port}`, server, requests });
    });
  });
}

function nodeFsSink(uri) {
  let closed = false;
  return {
    async size() {
      try {
        return (await stat(uri)).size;
      } catch {
        return 0;
      }
    },
    async append(chunk) {
      if (closed) throw new Error('Sink closed');
      await appendFile(uri, chunk);
    },
    async truncate() {
      await writeFile(uri, new Uint8Array(0));
    },
    async close() {
      closed = true;
    },
  };
}

async function benchDownloads() {
  const payload = Buffer.allocUnsafe(DOWNLOAD_SIZE);
  for (let offset = 0; offset < payload.length; offset += 4) {
    payload.writeUInt32LE((offset * 2246822519 + 7) >>> 0, offset);
  }
  const expectedSha = createHash('sha256').update(payload).digest('hex');
  const { base, server, requests } = await startRangeServer(payload);
  await mkdir(downloadDir, { recursive: true });
  try {
    const freshTimes = [];
    for (let rep = 0; rep < REPS; rep += 1) {
      const target = join(downloadDir, `fresh-${rep}.part`);
      requests.length = 0;
      const start = performance.now();
      const result = await downloadWithResume({
        url: `${base}/file`,
        expectedBytes: payload.length,
        openSink: async () => nodeFsSink(target),
        fetchImpl: fetch,
      });
      const elapsed = performance.now() - start;
      const disk = await stat(target);
      const digest = createHash('sha256').update(await readFile(target)).digest('hex');
      if (disk.size !== payload.length || digest !== expectedSha || result.attempts !== 1) {
        throw new Error('Fresh download verification failed');
      }
      if (requests.some((item) => item.range !== null)) throw new Error('Fresh download unexpectedly sent Range');
      freshTimes.push(elapsed);
    }

    const resumeTimes = [];
    let resumeRanges = [];
    for (let rep = 0; rep < REPS; rep += 1) {
      const target = join(downloadDir, `resume-${rep}.part`);
      const half = Math.floor(payload.length / 2);
      await writeFile(target, payload.subarray(0, half));
      requests.length = 0;
      const start = performance.now();
      const result = await downloadWithResume({
        url: `${base}/file`,
        expectedBytes: payload.length,
        openSink: async () => nodeFsSink(target),
        fetchImpl: fetch,
      });
      const elapsed = performance.now() - start;
      const disk = await stat(target);
      if (disk.size !== payload.length || result.resumedFrom !== half) {
        throw new Error('Resumed download verification failed');
      }
      resumeRanges = requests.map((item) => item.range);
      if (resumeRanges[0] !== `bytes=${half}-`) throw new Error('Resume did not send Range');
      resumeTimes.push(elapsed);
    }

    return {
      download: {
        fileSizeMiB: DOWNLOAD_SIZE / 1024 / 1024,
        freshMedianMs: round(nearestRank(freshTimes)),
        freshMBps: round(DOWNLOAD_SIZE / 1024 / 1024 / (nearestRank(freshTimes) / 1000)),
        freshRepsMs: freshTimes.map((value) => round(value)),
        resumedFromHalfMedianMs: round(nearestRank(resumeTimes)),
        resumedRangeHeader: resumeRanges[0],
        resumedRepsMs: resumeTimes.map((value) => round(value)),
      },
    };
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve()));
  }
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

  const payload = Buffer.allocUnsafe(8 * 1024 * 1024);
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
        expectedBytes: 16 * 1024 * 1024,
        openSink: async () => nodeFsSink(slowTarget),
        fetchImpl: fetch,
        signal: slowController.signal,
        onProgress: (progress) => {
          if (progress.bytesWritten >= 256 * 1024) beginReleased();
        },
      }).catch((error) => error);
      await reached;
      const transitionStart = performance.now();
      // Re-plan for the new queue/current track using the production planner.
      const nextPlan = planLibraryTransfer({
        manifest,
        localSha256: localSha,
        currentTrack: tracks[1],
        queue: tracks.slice(2),
        policy: 'next',
      });
      if (!nextPlan.current) throw new Error('Expected missing current track in plan');
      // Abort the queued prefetch and prioritize the new current track.
      slowController.abort();
      await slowDownload;
      const nextController = new AbortController();
      await downloadWithResume({
        url: `${base}/next`,
        expectedBytes: payload.length,
        openSink: async () => nodeFsSink(nextTarget),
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

async function main() {
  await mkdir(pickedDir, { recursive: true });
  await mkdir(destDir, { recursive: true });
  try {
    const results = {
      environment: {
        runtime: `Node ${process.version}`,
        platform: `${process.platform} ${process.arch}`,
        scope:
          'Pure production modules + real temp files + local HTTP Range server; no native Expo/Android/iOS/audio/UI measurement',
        fileSizeMiB: FILE_SIZE / 1024 / 1024,
      },
      ...(await benchImports()),
      ...(await benchDownloads()),
      ...(await benchQueueTransition()),
    };
    console.log(JSON.stringify(results, null, 2));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

await main();
