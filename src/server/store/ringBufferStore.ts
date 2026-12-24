import type {
  ColumnarHistoryResponse,
  HistoryWindow,
  LatencyPercentiles,
  LatencySummary,
  Z3HealthSnapshot,
} from "../../shared/contracts.ts";

export const HISTORY_WINDOW_SECONDS: Readonly<Record<HistoryWindow, number>> = {
  "15m": 15 * 60,
  "1h": 60 * 60,
  "6h": 6 * 60 * 60,
  "24h": 24 * 60 * 60,
};

/**
 * Bounded in-memory ring buffer storing 24h of Z3 telemetry (17,280 samples @ 5s interval)
 * with < 4 MB memory footprint and zero external database dependency.
 */
export class RingBufferStore {
  private readonly capacity: number;
  private readonly buffer: Array<Z3HealthSnapshot | undefined>;
  private writeIndex = 0;
  private count = 0;

  constructor(capacity = 17_280) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new Error("RingBufferStore capacity must be a positive integer");
    }
    this.capacity = capacity;
    this.buffer = new Array<Z3HealthSnapshot | undefined>(capacity);
  }

  public push(snapshot: Z3HealthSnapshot): void {
    this.buffer[this.writeIndex] = snapshot;
    this.writeIndex = (this.writeIndex + 1) % this.capacity;
    if (this.count < this.capacity) {
      this.count += 1;
    }
  }

  public latest(): Z3HealthSnapshot | null {
    if (this.count === 0) return null;
    const idx = (this.writeIndex - 1 + this.capacity) % this.capacity;
    return this.buffer[idx] ?? null;
  }

  public recent(limit = 120): Z3HealthSnapshot[] {
    const take = Math.min(Math.max(0, limit), this.count);
    const items: Z3HealthSnapshot[] = [];
    const startIdx = (this.writeIndex - take + this.capacity) % this.capacity;
    for (let i = 0; i < take; i += 1) {
      const item = this.buffer[(startIdx + i) % this.capacity];
      if (item) items.push(item);
    }
    return items;
  }

  public size(): number {
    return this.count;
  }

  public getRollingLatencies(limit = 120): LatencySummary {
    return computeLatencySummary(this.recent(limit));
  }

  public queryHistory(window: HistoryWindow, nowSec?: number): ColumnarHistoryResponse {
    const windowSec = HISTORY_WINDOW_SECONDS[window];
    const all = this.recent(this.count);

    if (all.length === 0) {
      return {
        window,
        timestamps: [],
        zebraHeight: [],
        zainoHeight: [],
        lagBlocks: [],
        zebraRpcMs: [],
        zainoGrpcMs: [],
        peerCount: [],
        mempoolTxCount: [],
        latencies: emptyLatencySummary(),
      };
    }

    const latestItem = all[all.length - 1]!;
    const latestSec = getSnapshotTimestampSec(latestItem);
    const anchorSec = nowSec !== undefined && Number.isFinite(nowSec) ? nowSec : latestSec;
    const cutoffSec = anchorSec - windowSec;

    const filtered: Z3HealthSnapshot[] = [];
    for (const snap of all) {
      const ts = getSnapshotTimestampSec(snap);
      if (ts >= cutoffSec && (nowSec === undefined || ts <= anchorSec)) {
        filtered.push(snap);
      }
    }

    const timestamps: number[] = [];
    const zebraHeight: Array<number | null> = [];
    const zainoHeight: Array<number | null> = [];
    const lagBlocks: Array<number | null> = [];
    const zebraRpcMs: Array<number | null> = [];
    const zainoGrpcMs: Array<number | null> = [];
    const peerCount: Array<number | null> = [];
    const mempoolTxCount: Array<number | null> = [];

    for (const snap of filtered) {
      const ts = getSnapshotTimestampSec(snap);
      const zebraUp =
        snap.zebra.connectivity !== "offline" && snap.zebra.connectivity !== "not_configured";
      const zainoUp =
        snap.zaino.connectivity !== "offline" && snap.zaino.connectivity !== "not_configured";
      const zebraLagEligible =
        snap.zebra.connectivity === "online" ||
        snap.zebra.connectivity === "syncing" ||
        snap.zebra.connectivity === "degraded";
      const zainoLagEligible =
        snap.zaino.connectivity === "online" || snap.zaino.connectivity === "syncing";

      timestamps.push(ts);
      zebraHeight.push(zebraUp ? snap.zebra.blocks : null);
      zainoHeight.push(zainoUp ? snap.zaino.indexedHeight : null);
      lagBlocks.push(
        zebraLagEligible && zainoLagEligible && snap.zebra.blocks >= 0
          ? snap.indexerLagBlocks
          : null,
      );
      zebraRpcMs.push(zebraUp ? snap.zebra.rpcLatencyMs : null);
      zainoGrpcMs.push(zainoUp ? snap.zaino.grpcLatencyMs : null);
      peerCount.push(zebraUp ? snap.zebra.peerCount : null);
      mempoolTxCount.push(zebraUp ? snap.zebra.mempoolTxCount : null);
    }

    return {
      window,
      timestamps,
      zebraHeight,
      zainoHeight,
      lagBlocks,
      zebraRpcMs,
      zainoGrpcMs,
      peerCount,
      mempoolTxCount,
      latencies: computeLatencySummary(filtered),
    };
  }
}

export function getSnapshotTimestampSec(snapshot: Z3HealthSnapshot): number {
  if (typeof snapshot.timestampSec === "number" && Number.isFinite(snapshot.timestampSec)) {
    return Math.floor(snapshot.timestampSec);
  }
  return Math.floor(snapshot.timestampMs / 1000);
}

/**
 * Computes block lag between Zebra tip and Zaino indexed height.
 * Returns 0 when Zebra has no blocks (<= 0).
 * When zebraBlocks > 0 and zainoHeight === 0 (initial sync), returns zebraBlocks.
 */
export function computeIndexerLag(zebraBlocks: number, zainoHeight: number): number {
  if (!Number.isFinite(zebraBlocks) || zebraBlocks <= 0) return 0;
  const effectiveZaino = Number.isFinite(zainoHeight) && zainoHeight > 0 ? zainoHeight : 0;
  return Math.max(0, zebraBlocks - effectiveZaino);
}

/**
 * Nearest-rank percentile calculation (p in (0, 1]).
 * Deterministic and preserves exact sample units (ms).
 */
export function computePercentile(values: readonly number[], percentile: number): number | null {
  if (values.length === 0) return null;
  const valid = values
    .filter((v) => typeof v === "number" && Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b);
  if (valid.length === 0) return null;

  const clampedP = Math.min(1, Math.max(0.0001, percentile));
  const rankIdx = Math.min(valid.length - 1, Math.max(0, Math.ceil(clampedP * valid.length) - 1));
  return valid[rankIdx] ?? null;
}

export function computeLatencySummary(snapshots: readonly Z3HealthSnapshot[]): LatencySummary {
  const zebraLatencies: number[] = [];
  const zainoLatencies: number[] = [];
  const zalletLatencies: number[] = [];

  for (const snap of snapshots) {
    if (
      snap.zebra.connectivity !== "offline" &&
      snap.zebra.connectivity !== "not_configured" &&
      Number.isFinite(snap.zebra.rpcLatencyMs) &&
      snap.zebra.rpcLatencyMs >= 0
    ) {
      zebraLatencies.push(snap.zebra.rpcLatencyMs);
    }
    if (
      snap.zaino.connectivity !== "offline" &&
      snap.zaino.connectivity !== "not_configured" &&
      Number.isFinite(snap.zaino.grpcLatencyMs) &&
      snap.zaino.grpcLatencyMs >= 0
    ) {
      zainoLatencies.push(snap.zaino.grpcLatencyMs);
    }
    if (
      snap.zallet.connectivity !== "offline" &&
      snap.zallet.connectivity !== "not_configured" &&
      typeof snap.zallet.rpcLatencyMs === "number" &&
      Number.isFinite(snap.zallet.rpcLatencyMs) &&
      snap.zallet.rpcLatencyMs >= 0
    ) {
      zalletLatencies.push(snap.zallet.rpcLatencyMs);
    }
  }

  return {
    zebra: toPercentiles(zebraLatencies),
    zaino: toPercentiles(zainoLatencies),
    zallet: toPercentiles(zalletLatencies),
  };
}

function toPercentiles(values: readonly number[]): LatencyPercentiles {
  return {
    p50: computePercentile(values, 0.5),
    p95: computePercentile(values, 0.95),
  };
}

function emptyLatencySummary(): LatencySummary {
  return {
    zebra: { p50: null, p95: null },
    zaino: { p50: null, p95: null },
    zallet: { p50: null, p95: null },
  };
}
