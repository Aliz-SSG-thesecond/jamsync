/**
 * Optional transfer timing instrumentation shared by the host streaming server
 * and the guest download pipeline. It is intentionally dependency-free and
 * accepts an injected clock so tests can assert stage attribution without real
 * sleeps, and so diagnostics stay cheap (two clock reads per measured stage).
 */

export type TransferRole = 'host' | 'guest';

export type TransferStage =
  | 'hostFileRead'
  | 'hostSocketWrite'
  | 'guestReceive'
  | 'guestResumeRead'
  | 'guestSinkWrite'
  | 'guestSha256'
  | 'guestSha256Native'
  | 'guestPromote'
  | 'guestSqliteInsert';

export type TransferClock = () => number;

export interface TransferStageSnapshot {
  count: number;
  totalMs: number;
  maxMs: number;
  bytes: number;
}

export interface TransferMetricsSnapshot {
  role: TransferRole;
  traceId?: string;
  totalMs: number;
  transferredBytes: number;
  chunks: number;
  /** Time from metrics start until the first payload chunk arrived/was sent. */
  firstChunkMs?: number;
  /** Largest wall-clock gap between consecutive payload chunk events. */
  maxChunkIntervalMs?: number;
  stages: Partial<Record<TransferStage, TransferStageSnapshot>>;
}

export interface TransferMetricsOptions {
  clock?: TransferClock;
  traceId?: string;
  onStage?: (stage: TransferStage, durationMs: number, bytes: number) => void;
}

export interface TransferTraceOptions {
  /** Reuse an existing collector when a caller wants extra stages around it. */
  metrics?: TransferMetrics;
  /** Optional trace identifier for correlating host and guest logs. */
  traceId?: string;
  /** Clock for the collector created by the callee when `metrics` is absent. */
  clock?: TransferClock;
  /** Called once with the completed snapshot; errors are ignored. */
  onComplete?: (report: TransferMetricsSnapshot) => void;
}

export function defaultTransferClock(): number {
  if (
    typeof globalThis.performance !== 'undefined' &&
    typeof globalThis.performance.now === 'function'
  ) {
    return globalThis.performance.now();
  }
  return Date.now();
}

interface MutableStage {
  count: number;
  totalMs: number;
  maxMs: number;
  bytes: number;
}

export class TransferMetrics {
  readonly role: TransferRole;
  readonly traceId: string | undefined;
  private readonly clock: TransferClock;
  private readonly onStage:
    | ((stage: TransferStage, durationMs: number, bytes: number) => void)
    | undefined;
  private readonly startedAt: number;
  private readonly stageMap = new Map<TransferStage, MutableStage>();
  private transferredBytes = 0;
  private chunks = 0;
  private firstChunkAt: number | null = null;
  private firstChunkElapsedMs: number | undefined;
  private lastChunkAt: number | null = null;
  private maxChunkIntervalMs: number | undefined;

  constructor(role: TransferRole, options: TransferMetricsOptions = {}) {
    this.role = role;
    this.traceId = options.traceId;
    this.clock = options.clock ?? defaultTransferClock;
    this.onStage = options.onStage;
    this.startedAt = this.clock();
  }

  now(): number {
    return this.clock();
  }

  elapsedMs(): number {
    return Math.max(0, this.clock() - this.startedAt);
  }

  record(stage: TransferStage, durationMs: number, bytes = 0): void {
    const duration = Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0;
    const byteCount = Number.isFinite(bytes) ? Math.max(0, bytes) : 0;
    const current = this.stageMap.get(stage) ?? { count: 0, totalMs: 0, maxMs: 0, bytes: 0 };
    current.count += 1;
    current.totalMs += duration;
    if (duration > current.maxMs) current.maxMs = duration;
    current.bytes += byteCount;
    this.stageMap.set(stage, current);
    if (this.onStage) {
      try {
        this.onStage(stage, duration, byteCount);
      } catch {
        // Instrumentation callbacks must never break a transfer.
      }
    }
  }

  async measure<T>(
    stage: TransferStage,
    bytes: number,
    task: () => Promise<T>,
  ): Promise<T> {
    const started = this.clock();
    try {
      return await task();
    } finally {
      this.record(stage, this.clock() - started, bytes);
    }
  }

  measureSync<T>(stage: TransferStage, bytes: number, task: () => T): T {
    const started = this.clock();
    try {
      return task();
    } finally {
      this.record(stage, this.clock() - started, bytes);
    }
  }

  /** Record one payload chunk for byte/chunk totals and cadence metrics. */
  markChunk(bytes: number): void {
    if (!Number.isFinite(bytes) || bytes <= 0) return;
    const now = this.clock();
    if (this.firstChunkAt === null) {
      this.firstChunkAt = now;
      this.firstChunkElapsedMs = Math.max(0, now - this.startedAt);
    } else if (this.lastChunkAt !== null) {
      const gap = Math.max(0, now - this.lastChunkAt);
      this.maxChunkIntervalMs =
        this.maxChunkIntervalMs === undefined
          ? gap
          : Math.max(this.maxChunkIntervalMs, gap);
    }
    this.lastChunkAt = now;
    this.transferredBytes += bytes;
    this.chunks += 1;
  }

  snapshot(): TransferMetricsSnapshot {
    const stages: Partial<Record<TransferStage, TransferStageSnapshot>> = {};
    for (const [stage, value] of this.stageMap) {
      stages[stage] = {
        count: value.count,
        totalMs: value.totalMs,
        maxMs: value.maxMs,
        bytes: value.bytes,
      };
    }
    return {
      role: this.role,
      ...(this.traceId !== undefined ? { traceId: this.traceId } : {}),
      totalMs: this.elapsedMs(),
      transferredBytes: this.transferredBytes,
      chunks: this.chunks,
      ...(this.firstChunkElapsedMs !== undefined
        ? { firstChunkMs: this.firstChunkElapsedMs }
        : {}),
      ...(this.maxChunkIntervalMs !== undefined
        ? { maxChunkIntervalMs: this.maxChunkIntervalMs }
        : {}),
      stages,
    };
  }
}

const STAGE_ORDER: readonly TransferStage[] = [
  'hostFileRead',
  'hostSocketWrite',
  'guestReceive',
  'guestResumeRead',
  'guestSinkWrite',
  'guestSha256',
  'guestSha256Native',
  'guestPromote',
  'guestSqliteInsert',
];

function formatMs(value: number): string {
  return `${value.toFixed(1)}ms`;
}

/** One-line, logcat-friendly stage breakdown used by device diagnostics. */
export function formatTransferMetrics(report: TransferMetricsSnapshot): string {
  const parts: string[] = [
    `${report.role}${report.traceId ? `[${report.traceId.slice(0, 12)}]` : ''} ` +
      `bytes=${report.transferredBytes} chunks=${report.chunks} total=${formatMs(report.totalMs)}`,
  ];
  if (report.firstChunkMs !== undefined) {
    parts.push(`firstChunk=${formatMs(report.firstChunkMs)}`);
  }
  if (report.maxChunkIntervalMs !== undefined) {
    parts.push(`maxChunkInterval=${formatMs(report.maxChunkIntervalMs)}`);
  }
  for (const stage of STAGE_ORDER) {
    const value = report.stages[stage];
    if (!value) continue;
    const bytes = value.bytes > 0 ? ` bytes=${value.bytes}` : '';
    parts.push(
      `${stage}=${formatMs(value.totalMs)}/${value.count} (max ${formatMs(value.maxMs)}${bytes})`,
    );
  }
  return parts.join('; ');
}
