import { EventEmitter } from "node:events";
import type {
  DaemonConnectivity,
  ValuePoolSummary,
  Z3HealthSnapshot,
  ZainoIndexerStatus,
  ZalletWalletStatus,
  ZebraNodeStatus,
} from "../../shared/contracts.ts";
import type { ZainoGrpcClient } from "../clients/zainoClient.ts";
import type { ZalletRpcClient } from "../clients/zalletClient.ts";
import type { ZebraRpcClient } from "../clients/zebraClient.ts";
import {
  computeIndexerLag,
  computeLatencySummary,
  getSnapshotTimestampSec,
  type RingBufferStore,
} from "../store/ringBufferStore.ts";

const DEMO_POST_NU8_BRANCH_ID = "8e4b91c0";

const DEMO_TESTNET_VALUE_POOLS: ValuePoolSummary[] = [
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

export interface Z3PollerDeps {
  zebra: ZebraRpcClient;
  zaino: ZainoGrpcClient;
  zallet: ZalletRpcClient;
  store: RingBufferStore;
  demoMode: boolean;
  publicDemoMode?: boolean;
  intervalMs?: number;
  ownsClients?: boolean;
  latencyWindowSize?: number;
}

export interface Z3PollerStopOptions {
  closeClients?: boolean;
  abortInFlight?: boolean;
  timeoutMs?: number;
}

export class Z3Poller extends EventEmitter {
  private readonly deps: Z3PollerDeps;
  private readonly intervalMs: number;
  private readonly latencyWindowSize: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private inFlight: Promise<Z3HealthSnapshot> | null = null;
  private pollAbortController: AbortController | null = null;
  private demoTickCounter = 0;
  private lastTimestampSec = 0;
  private lastTimestampMs = 0;

  constructor(deps: Z3PollerDeps) {
    super();
    this.deps = deps;
    this.intervalMs =
      deps.intervalMs !== undefined && Number.isFinite(deps.intervalMs) && deps.intervalMs > 0
        ? deps.intervalMs
        : 5000;
    this.latencyWindowSize =
      deps.latencyWindowSize !== undefined &&
      Number.isFinite(deps.latencyWindowSize) &&
      deps.latencyWindowSize > 0
        ? Math.floor(deps.latencyWindowSize)
        : 120;

    const latest = deps.store.latest();
    if (latest) {
      this.lastTimestampSec = getSnapshotTimestampSec(latest);
      this.lastTimestampMs = latest.timestampMs;
    }
  }

  public isRunning(): boolean {
    return this.running;
  }

  /**
   * Executes a single telemetry poll. Coalesces concurrent calls via `inFlight`
   * so scheduled ticks and manual `/api/v1/health` triggers never overlap.
   */
  public pollOnce(): Promise<Z3HealthSnapshot> {
    if (this.inFlight) {
      return this.inFlight;
    }
    const controller = new AbortController();
    this.pollAbortController = controller;
    const run = this.executePoll(controller.signal).finally(() => {
      if (this.pollAbortController === controller) {
        this.pollAbortController = null;
      }
      this.inFlight = null;
    });
    this.inFlight = run;
    return run;
  }

  private async executePoll(signal: AbortSignal): Promise<Z3HealthSnapshot> {
    const baseSnapshot = this.deps.demoMode
      ? this.buildDeterministicDemoSnapshot()
      : await this.collectLiveSnapshot(signal);

    const windowSamples =
      this.latencyWindowSize > 1
        ? [...this.deps.store.recent(this.latencyWindowSize - 1), baseSnapshot]
        : [baseSnapshot];

    const snapshot: Z3HealthSnapshot = {
      ...baseSnapshot,
      latencies: computeLatencySummary(windowSamples),
    };

    if (!signal.aborted) {
      this.deps.store.push(snapshot);
      this.emit("snapshot", snapshot);
    }
    return snapshot;
  }

  private nextMonotonicTimestamps(): { timestampMs: number; timestampSec: number } {
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const timestampSec = Math.max(nowSec, this.lastTimestampSec + 1);
    const timestampMs = Math.max(nowMs, this.lastTimestampMs + 1, timestampSec * 1000);
    this.lastTimestampSec = timestampSec;
    this.lastTimestampMs = timestampMs;
    return { timestampMs, timestampSec };
  }

  private async collectLiveSnapshot(signal: AbortSignal): Promise<Z3HealthSnapshot> {
    const [zebra, rawZaino, zallet] = await Promise.all([
      this.deps.zebra.pollStatus({ signal }),
      this.deps.zaino.pollStatus({ signal }),
      this.deps.zallet.pollStatus({ signal }),
    ]);

    const { timestampMs, timestampSec } = this.nextMonotonicTimestamps();

    const zainoReachable =
      rawZaino.connectivity === "online" || rawZaino.connectivity === "syncing";
    const zebraHasBlocks =
      (zebra.connectivity === "online" ||
        zebra.connectivity === "syncing" ||
        zebra.connectivity === "degraded") &&
      zebra.blocks > 0;

    const zaino: ZainoIndexerStatus =
      zainoReachable && zebraHasBlocks && rawZaino.indexedHeight === 0
        ? { ...rawZaino, connectivity: "syncing" }
        : rawZaino;

    const indexerLagBlocks =
      zebraHasBlocks && zainoReachable ? computeIndexerLag(zebra.blocks, zaino.indexedHeight) : 0;

    return {
      timestampMs,
      timestampSec,
      demoMode: false,
      publicDemoMode: this.deps.publicDemoMode ?? false,
      overallStatus: deriveOverallStatus(zebra, zaino, zallet, indexerLagBlocks),
      zebra,
      zaino,
      zallet,
      indexerLagBlocks,
    };
  }

  private buildDeterministicDemoSnapshot(): Z3HealthSnapshot {
    this.demoTickCounter += 1;
    const { timestampMs, timestampSec } = this.nextMonotonicTimestamps();
    const baseHeight = 3_620_400 + Math.floor(this.demoTickCounter / 5);
    const simulatedLag = this.demoTickCounter % 12 === 0 ? 1 : 0;

    const zebra: ZebraNodeStatus = {
      connectivity: "online",
      chain: "test",
      blocks: baseHeight,
      headers: baseHeight,
      estimatedHeight: baseHeight,
      verificationProgress: 1,
      peerCount: 28,
      mempoolTxCount: 4 + (this.demoTickCounter % 6),
      subversion: "/Zebra:7.0.0/",
      rpcLatencyMs: 6 + (this.demoTickCounter % 4),
      consensusBranchId: DEMO_POST_NU8_BRANCH_ID,
      nextBlockBranchId: DEMO_POST_NU8_BRANCH_ID,
      valuePools: DEMO_TESTNET_VALUE_POOLS,
      healthy: true,
      ready: true,
    };

    const zaino: ZainoIndexerStatus = {
      connectivity: "online",
      version: "0.3.0",
      vendor: "Zaino (Umbriel)",
      chainName: "test",
      indexedHeight: baseHeight - simulatedLag,
      consensusBranchId: DEMO_POST_NU8_BRANCH_ID,
      grpcLatencyMs: 4 + (this.demoTickCounter % 3),
    };

    const zallet: ZalletWalletStatus = {
      connectivity: "not_configured",
    };

    return {
      timestampMs,
      timestampSec,
      demoMode: true,
      publicDemoMode: this.deps.publicDemoMode ?? false,
      overallStatus: deriveOverallStatus(zebra, zaino, zallet, simulatedLag),
      zebra,
      zaino,
      zallet,
      indexerLagBlocks: simulatedLag,
    };
  }

  public start(): void {
    if (this.running) return;
    this.running = true;
    void this.runCycle();
  }

  private async runCycle(): Promise<void> {
    if (!this.running) return;
    try {
      await this.pollOnce();
    } catch (error) {
      if (this.listenerCount("error") > 0) {
        this.emit("error", error);
      }
    } finally {
      if (this.running && !this.timer) {
        this.timer = setTimeout(() => {
          this.timer = null;
          void this.runCycle();
        }, this.intervalMs);
      }
    }
  }

  /**
   * Synchronously disables scheduling and clears pending timer, optionally
   * aborts in-flight polls and closes owned client channels before awaiting
   * (or bounding) any in-flight poll.
   */
  public async stop(options: Z3PollerStopOptions = {}): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (options.abortInFlight && this.pollAbortController) {
      this.pollAbortController.abort();
      this.pollAbortController = null;
    }
    const shouldClose = options.closeClients ?? this.deps.ownsClients ?? false;
    if (shouldClose) {
      const zainoWithClose = this.deps.zaino as ZainoGrpcClient & { close?: () => void };
      try {
        zainoWithClose.close?.();
      } catch {
        // Ignore already-closed gRPC channel errors during shutdown
      }
    }
    if (this.inFlight) {
      const inFlight = this.inFlight.catch(() => undefined);
      if (
        options.timeoutMs !== undefined &&
        Number.isFinite(options.timeoutMs) &&
        options.timeoutMs >= 0
      ) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            inFlight,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, options.timeoutMs);
            }),
          ]);
        } finally {
          if (timer !== undefined) {
            clearTimeout(timer);
          }
        }
      } else {
        await inFlight;
      }
    }
  }

  public async close(): Promise<void> {
    await this.stop({ closeClients: true });
  }
}

export function deriveOverallStatus(
  zebra: ZebraNodeStatus,
  zaino: ZainoIndexerStatus,
  zallet: ZalletWalletStatus,
  indexerLagBlocks: number,
): DaemonConnectivity {
  if (zebra.connectivity === "offline") return "offline";
  if (
    zaino.connectivity === "offline" ||
    zebra.connectivity === "degraded" ||
    zaino.connectivity === "degraded" ||
    zallet.connectivity === "degraded" ||
    zallet.connectivity === "offline"
  ) {
    return "degraded";
  }
  if (zebra.connectivity === "not_configured") return "not_configured";
  if (
    zebra.connectivity === "syncing" ||
    zaino.connectivity === "syncing" ||
    indexerLagBlocks > 2
  ) {
    return "syncing";
  }
  return "online";
}
