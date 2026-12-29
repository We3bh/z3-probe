/**
 * Adapts Z3 health snapshots and `/api/v1/history` responses into aligned columnar series for uPlot:
 * - Enforces strictly increasing Unix-second timestamps (`timestampsSec`).
 * - Treats `zebra.blocks > 0 && zaino.indexedHeight === 0` as full block lag during initial sync.
 * - Computes rolling p50/p95 RPC/gRPC latencies and the 60-tick availability window.
 */
import type {
  ColumnarHistoryResponse,
  ValuePoolSummary,
  Z3HealthSnapshot,
} from "../../shared/contracts.ts";

export type TelemetryWindow = "15m" | "1h" | "6h" | "24h";

export const TELEMETRY_WINDOWS: ReadonlyArray<{
  readonly id: TelemetryWindow;
  readonly label: string;
  readonly durationSec: number;
  readonly maxPoints: number;
}> = [
  { id: "15m", label: "15m", durationSec: 15 * 60, maxPoints: 180 },
  { id: "1h", label: "1h", durationSec: 60 * 60, maxPoints: 720 },
  { id: "6h", label: "6h", durationSec: 6 * 3600, maxPoints: 720 },
  { id: "24h", label: "24h", durationSec: 24 * 3600, maxPoints: 720 },
];

export type UptimeTickStatus = "healthy" | "degraded" | "offline";

export interface ColumnarHistoryView {
  readonly window: TelemetryWindow;
  readonly timestampsSec: number[];
  readonly zebraHeights: Array<number | null>;
  readonly zainoHeights: Array<number | null>;
  readonly lagBlocks: Array<number | null>;
  readonly zebraRpcMs: Array<number | null>;
  readonly zainoGrpcMs: Array<number | null>;
  readonly uptimeTicks60: UptimeTickStatus[];
  readonly stats: {
    readonly zebraRpcP50Ms: number;
    readonly zebraRpcP95Ms: number;
    readonly zainoGrpcP50Ms: number;
    readonly zainoGrpcP95Ms: number;
    readonly uptimePct60: number;
    readonly maxLagBlocks: number;
    readonly isZainoSyncingFromZero: boolean;
  };
}

export function computeEffectiveLag(snapshot: Z3HealthSnapshot): {
  lagBlocks: number;
  isSyncingFromZero: boolean;
} {
  const zebraBlocks = snapshot.zebra.blocks;
  const zainoHeight = snapshot.zaino.indexedHeight;
  const isSyncingFromZero = zebraBlocks > 0 && zainoHeight === 0;
  return {
    lagBlocks: isSyncingFromZero
      ? zebraBlocks
      : zebraBlocks <= 0
        ? 0
        : Math.max(0, zebraBlocks - zainoHeight),
    isSyncingFromZero,
  };
}

export function computePercentile(
  values: ReadonlyArray<number | null>,
  percentile: number,
): number {
  const valid = values.filter(
    (v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0,
  );
  if (valid.length === 0) return 0;
  const sorted = [...valid].sort((a, b) => a - b);
  const rank = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1),
  );
  return Math.round(sorted[rank] ?? 0);
}

export function classifyTickUptime(snapshot: Z3HealthSnapshot): UptimeTickStatus {
  if (snapshot.zebra.connectivity === "offline" || snapshot.zaino.connectivity === "offline") {
    return "offline";
  }
  const { lagBlocks, isSyncingFromZero } = computeEffectiveLag(snapshot);
  return snapshot.zebra.connectivity === "degraded" ||
    snapshot.zaino.connectivity === "degraded" ||
    snapshot.zallet.connectivity === "degraded" ||
    isSyncingFromZero ||
    lagBlocks > 2
    ? "degraded"
    : "healthy";
}

function summarizeUptimePct(uptimeTicks60: readonly UptimeTickStatus[]): number {
  if (uptimeTicks60.length === 0) return 100;
  const healthyWeight = uptimeTicks60.reduce(
    (acc, t) => acc + (t === "healthy" ? 1 : t === "degraded" ? 0.5 : 0),
    0,
  );
  return Math.round((healthyWeight / uptimeTicks60.length) * 1000) / 10;
}

type SampleRow = readonly [
  number,
  number | null,
  number | null,
  number | null,
  number | null,
  number | null,
];
type SampledTuple = [
  number[],
  Array<number | null>,
  Array<number | null>,
  Array<number | null>,
  Array<number | null>,
  Array<number | null>,
  number,
];

function sampleColumnarWindow<T>(
  items: readonly T[],
  maxPoints: number,
  extract: (item: T) => SampleRow,
): SampledTuple {
  const stride = Math.max(1, Math.ceil(items.length / maxPoints));
  const sampled =
    stride === 1 ? items : items.filter((_, idx) => idx % stride === 0 || idx === items.length - 1);

  const cols: [
    number[],
    Array<number | null>,
    Array<number | null>,
    Array<number | null>,
    Array<number | null>,
    Array<number | null>,
  ] = [[], [], [], [], [], []];

  let prevSec = 0;
  let maxLag = 0;

  for (const item of sampled) {
    const row = extract(item);
    const monotonicSec = row[0] <= prevSec ? prevSec + 1 : row[0];
    prevSec = monotonicSec;
    if (row[3] !== null && row[3] > maxLag) maxLag = row[3];
    cols[0].push(monotonicSec);
    for (let k = 1; k < 6; k += 1) (cols[k] as Array<number | null>).push(row[k]!);
  }

  return [...cols, maxLag];
}

function isServiceUp(connectivity: string): boolean {
  return connectivity !== "offline" && connectivity !== "not_configured";
}

function snapToSample(snap: Z3HealthSnapshot, rawSec: number, checkDegraded = false): SampleRow {
  const zebraUp = isServiceUp(snap.zebra.connectivity);
  const zainoUp = isServiceUp(snap.zaino.connectivity);
  const degraded = checkDegraded && snap.zaino.connectivity === "degraded";
  return [
    rawSec,
    zebraUp ? snap.zebra.blocks : null,
    zainoUp ? snap.zaino.indexedHeight : null,
    zebraUp && zainoUp && !degraded ? computeEffectiveLag(snap).lagBlocks : null,
    zebraUp ? snap.zebra.rpcLatencyMs : null,
    zainoUp ? snap.zaino.grpcLatencyMs : null,
  ];
}

function assembleHistoryView(
  window: TelemetryWindow,
  [
    timestampsSec,
    zebraHeights,
    zainoHeights,
    lagBlocks,
    zebraRpcMs,
    zainoGrpcMs,
    maxLagBlocks,
  ]: SampledTuple,
  uptimeTicks60: UptimeTickStatus[],
  isZainoSyncingFromZero: boolean,
  zLatSamples: ReadonlyArray<number | null> = zebraRpcMs,
  iLatSamples: ReadonlyArray<number | null> = zainoGrpcMs,
  apiLat?: ColumnarHistoryResponse["latencies"],
): ColumnarHistoryView {
  return {
    window,
    timestampsSec,
    zebraHeights,
    zainoHeights,
    lagBlocks,
    zebraRpcMs,
    zainoGrpcMs,
    uptimeTicks60,
    stats: {
      zebraRpcP50Ms: apiLat?.zebra.p50 ?? computePercentile(zLatSamples, 50),
      zebraRpcP95Ms: apiLat?.zebra.p95 ?? computePercentile(zLatSamples, 95),
      zainoGrpcP50Ms: apiLat?.zaino.p50 ?? computePercentile(iLatSamples, 50),
      zainoGrpcP95Ms: apiLat?.zaino.p95 ?? computePercentile(iLatSamples, 95),
      uptimePct60: summarizeUptimePct(uptimeTicks60),
      maxLagBlocks,
      isZainoSyncingFromZero,
    },
  };
}

const getWinSpec = (id: TelemetryWindow) =>
  TELEMETRY_WINDOWS.find((w) => w.id === id) ?? TELEMETRY_WINDOWS[0]!;

export function buildColumnarHistory(
  snapshots: readonly Z3HealthSnapshot[],
  windowId: TelemetryWindow,
): ColumnarHistoryView {
  const spec = getWinSpec(windowId);
  const latest = snapshots[snapshots.length - 1] ?? null;
  const cutoffMs = (latest ? latest.timestampMs : Date.now()) - spec.durationSec * 1000;

  const filtered = snapshots.filter((s) => s.timestampMs >= cutoffMs);
  const sampled = sampleColumnarWindow(filtered, spec.maxPoints, (snap) =>
    snapToSample(snap, Math.floor(snap.timestampMs / 1000)),
  );
  const uptimeTicks60 = snapshots.slice(-60).map(classifyTickUptime);

  return assembleHistoryView(
    windowId,
    sampled,
    uptimeTicks60,
    latest ? computeEffectiveLag(latest).isSyncingFromZero : false,
  );
}

/**
 * Converts server `GET /api/v1/history?window=...` columnar series (+ any newer live SSE ticks)
 * directly into a `ColumnarHistoryView` while preserving `null` offline gaps and full 24h range.
 */
const snapshotTimestampSec = (s: Z3HealthSnapshot) =>
  Math.floor(Number.isFinite(s.timestampSec) ? s.timestampSec! : s.timestampMs / 1000);

export function buildColumnarHistoryFromApi(
  apiHistory: ColumnarHistoryResponse,
  liveSnapshots: readonly Z3HealthSnapshot[],
  windowId: TelemetryWindow,
): ColumnarHistoryView {
  const spec = getWinSpec(windowId);
  const cols = [
    apiHistory.timestamps,
    apiHistory.zebraHeight,
    apiHistory.zainoHeight,
    apiHistory.lagBlocks,
    apiHistory.zebraRpcMs,
    apiHistory.zainoGrpcMs,
  ].map((a) => [...a]) as [
    number[],
    Array<number | null>,
    Array<number | null>,
    Array<number | null>,
    Array<number | null>,
    Array<number | null>,
  ];
  const rawTs = cols[0];
  const apiLen = rawTs.length;
  const secAt = (i: number) => Math.floor(rawTs[i] ?? 0);

  const orderedLive = [...liveSnapshots].sort(
    (a, b) => snapshotTimestampSec(a) - snapshotTimestampSec(b),
  );
  const lastApiSec = apiLen > 0 ? secAt(apiLen - 1) : 0;
  const latestLive = orderedLive[orderedLive.length - 1];
  const latestLiveSec = latestLive ? snapshotTimestampSec(latestLive) : -1;
  const latestSec =
    apiLen || latestLive ? Math.max(lastApiSec, latestLiveSec) : Math.floor(Date.now() / 1000);
  const cutoffSec = latestSec - spec.durationSec;
  const minLiveUptimeSec = apiLen && apiLen < 60 ? Math.max(cutoffSec, secAt(0) - 15) : cutoffSec;

  // Merge 60-tick uptime by Unix-second timestamp across apiHistory and in-window liveSnapshots
  // so SSE reconnect gaps in liveSnapshots are filled by server history without fabricating online states
  // or splicing stale pre-window / pre-restart browser ticks into the 5-minute availability bar.
  const uptimeBySec = new Map<number, UptimeTickStatus>();
  for (let i = Math.max(0, apiLen - 60); i < apiLen; i += 1) {
    const zh = cols[1][i]!;
    const ih = cols[2][i]!;
    const lag = cols[3][i]!;
    uptimeBySec.set(
      secAt(i),
      zh === null || ih === null
        ? "offline"
        : lag === null || (zh > 0 && ih === 0) || Math.max(0, lag, zh - ih) > 2
          ? "degraded"
          : "healthy",
    );
  }

  let lastAppendedSec = lastApiSec;
  let hasNewerLiveTicks = false;
  for (const snap of orderedLive) {
    const sec = snapshotTimestampSec(snap);
    if (sec >= minLiveUptimeSec) uptimeBySec.set(sec, classifyTickUptime(snap));
    if (sec <= lastAppendedSec) continue;
    lastAppendedSec = sec;
    hasNewerLiveTicks = true;
    const s = snapToSample(snap, sec, true);
    for (let k = 0; k < 6; k += 1) (cols[k] as Array<number | null>).push(s[k]!);
  }

  const indices: number[] = [];
  for (let i = 0; i < rawTs.length; i += 1) {
    if (rawTs[i]! >= cutoffSec) indices.push(i);
  }

  const sampled = sampleColumnarWindow(
    indices,
    spec.maxPoints,
    (i) => cols.map((c) => c[i]!) as unknown as SampleRow,
  );

  const trimmedUptime60 = [...uptimeBySec]
    .sort((a, b) => a[0] - b[0])
    .slice(-60)
    .map((x) => x[1]);

  const lastIdx = rawTs.length - 1;
  const isZainoSyncingFromZero =
    latestLive && latestLiveSec >= lastApiSec
      ? computeEffectiveLag(latestLive).isSyncingFromZero
      : (cols[1][lastIdx] ?? 0) > 0 && cols[2][lastIdx] === 0;

  const mapCol = (c: ReadonlyArray<number | null>) => indices.map((idx) => c[idx]!);
  return assembleHistoryView(
    windowId,
    sampled,
    trimmedUptime60,
    isZainoSyncingFromZero,
    mapCol(cols[4]),
    mapCol(cols[5]),
    hasNewerLiveTicks ? undefined : apiHistory.latencies,
  );
}

/**
 * Generates 24 hours of synthetic Testnet snapshots in memory when `VITE_STATIC_DEMO=true`
 * across all four time windows (`15m`, `1h`, `6h`, `24h`).
 */
export function createStaticDemoHistory(nowMs = Date.now()): Z3HealthSnapshot[] {
  const snapshots: Z3HealthSnapshot[] = [];
  const start24hMs = nowMs - 24 * 3600 * 1000;
  const recent1hStartMs = nowMs - 3600 * 1000;

  // Coarse 60s resolution for 24h..1h ago (1,380 samples) + fine 5s resolution for last 1h (720 samples)
  let tick = 0;
  for (let ts = start24hMs; ts < recent1hStartMs; ts += 60_000) {
    snapshots.push(buildSyntheticTestnetTick(ts, tick));
    tick += 1;
  }
  for (let ts = recent1hStartMs; ts <= nowMs; ts += 5_000) {
    snapshots.push(buildSyntheticTestnetTick(ts, tick));
    tick += 1;
  }
  return snapshots;
}

const SYNTHETIC_ANCHOR_MS = 1_700_000_000_000;
const SYNTHETIC_ANCHOR_HEIGHT = 2_100_000;
const SYNTHETIC_POST_NU8_BRANCH_ID = "8e4b91c0";
const SYNTHETIC_TESTNET_VALUE_POOLS: ValuePoolSummary[] = [
  {
    id: "transparent",
    monitored: true,
    chainValueZec: 4_812_450,
    chainValueZat: 481_245_000_000_000,
  },
  { id: "sprout", monitored: true, chainValueZec: 18_420, chainValueZat: 1_842_000_000_000 },
  { id: "sapling", monitored: true, chainValueZec: 642_900, chainValueZat: 64_290_000_000_000 },
  {
    id: "orchard",
    monitored: true,
    chainValueZec: 1_935_600,
    chainValueZat: 193_560_000_000_000,
  },
  { id: "ironwood", monitored: true, chainValueZec: 314_250, chainValueZat: 31_425_000_000_000 },
];

export function buildSyntheticTestnetTick(timestampMs: number, seq: number): Z3HealthSnapshot {
  // Zcash post-Blossom ~75s block target derived from actual timestamp delta (uniform ~48 blocks/hr across 24h)
  const elapsedBlocks = Math.max(0, Math.floor((timestampMs - SYNTHETIC_ANCHOR_MS) / 75_000));
  const zebraHeight = SYNTHETIC_ANCHOR_HEIGHT + elapsedBlocks;
  const transientLag = seq % 37 === 0 ? 2 : seq % 14 === 0 ? 1 : 0;
  const wave = Math.round(Math.sin(seq * 0.23) * 2 + Math.cos(seq * 0.11) * 1.5);
  const spike = seq % 29 === 0 ? 9 : 0;

  return {
    timestampMs,
    timestampSec: Math.floor(timestampMs / 1000),
    demoMode: true,
    overallStatus: transientLag > 0 ? "syncing" : "online",
    zebra: {
      connectivity: "online",
      chain: "test",
      blocks: zebraHeight,
      headers: zebraHeight,
      estimatedHeight: zebraHeight,
      verificationProgress: 1,
      peerCount: 24 + (seq % 5),
      mempoolTxCount: 3 + (seq % 8),
      subversion: "/Zebra:7.0.0/",
      rpcLatencyMs: Math.max(3, 7 + wave + spike),
      consensusBranchId: SYNTHETIC_POST_NU8_BRANCH_ID,
      nextBlockBranchId: SYNTHETIC_POST_NU8_BRANCH_ID,
      valuePools: SYNTHETIC_TESTNET_VALUE_POOLS,
      healthy: true,
      ready: true,
      metrics: {
        zebra_chain_verified_block_count: zebraHeight,
        zebra_chain_checkpoint_finalized_height: Math.max(0, zebraHeight - 100),
        zebra_net_peers_connected: 24 + (seq % 5),
        zebra_mempool_transactions: 3 + (seq % 8),
        zebra_mempool_bytes: (3 + (seq % 8)) * 2_450,
        zebra_rpc_requests_total: 12_400 + seq * 3,
        zebra_state_utxo_cache_entries: 184_200 + (seq % 40) * 12,
        zebra_sync_percent: 100,
      },
    },
    zaino: {
      connectivity: "online",
      version: "0.3.0",
      vendor: "Zaino (ZIP-307)",
      chainName: "test",
      indexedHeight: zebraHeight - transientLag,
      consensusBranchId: SYNTHETIC_POST_NU8_BRANCH_ID,
      grpcLatencyMs: Math.max(2, 4 + Math.round(wave * 0.6) + (seq % 31 === 0 ? 5 : 0)),
      rpcReachable: true,
    },
    zallet: {
      connectivity: "online",
      version: "0.1.0-beta.3",
      scannedHeight: zebraHeight - transientLag,
      rpcLatencyMs: Math.max(2, 5 + (seq % 3)),
    },
    indexerLagBlocks: transientLag,
  };
}
