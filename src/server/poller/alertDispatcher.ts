/**
 * Local AlertManager v2 (`POST <ALERTMANAGER_URL>/api/v2/alerts`) webhook dispatcher
 * for Z3 stack health transitions (`Z3IndexerLagHigh`, `Z3ConsensusBranchMismatch`,
 * `Z3DaemonOffline`). Activated strictly when `alertmanagerUrl` is configured.
 * Dual-licensed under MIT OR Apache-2.0.
 */
import type { Z3HealthSnapshot, ZebraNodeStatus } from "../../shared/contracts.ts";
import {
  normalizeChainIdentifier,
  normalizeHexIdentifier,
} from "../../shared/migration/indexerParity.ts";

export const DEFAULT_ALERT_LAG_THRESHOLD_BLOCKS = 10;
export const DEFAULT_ALERT_COOLDOWN_MS = 60_000;
export const DEFAULT_ALERT_TIMEOUT_MS = 3000;

export type Z3AlertName = "Z3IndexerLagHigh" | "Z3ConsensusBranchMismatch" | "Z3DaemonOffline";

export interface AlertmanagerV2Alert {
  readonly labels: Readonly<Record<string, string>>;
  readonly annotations: Readonly<Record<string, string>>;
  readonly startsAt: string;
  readonly endsAt?: string;
}

export interface AlertDispatcherConfig {
  readonly alertmanagerUrl?: string;
  readonly lagThresholdBlocks?: number;
  readonly cooldownMs?: number;
  readonly timeoutMs?: number;
  readonly instanceLabel?: string;
  readonly expectedConsensusBranchId?: string;
  readonly skipDemoMode?: boolean;
  readonly nowFn?: () => number;
  readonly fetchImpl?: typeof fetch;
}

export interface AlertEvaluationResult {
  readonly enabled: boolean;
  readonly dispatched: number;
  readonly resolved: number;
  readonly suppressed: number;
  readonly deliveryFailed: boolean;
  readonly payloads: AlertmanagerV2Alert[];
}

export interface AlertDispatcherStats {
  readonly sentFiringCount: number;
  readonly sentResolvedCount: number;
  readonly suppressedCount: number;
  readonly failedDeliveries: number;
  readonly activeAlertKeys: string[];
}

interface TrackedAlertState {
  firing: boolean;
  startsAtMs: number;
  lastSentAtMs: number;
  labels: Readonly<Record<string, string>>;
}

interface EvaluatedCondition {
  readonly key: string;
  readonly active: boolean;
  readonly labels: Readonly<Record<string, string>>;
  readonly firingAnnotations: Readonly<Record<string, string>>;
  readonly resolvedAnnotations: Readonly<Record<string, string>>;
}

export interface SnapshotEventSource {
  on(event: "snapshot", listener: (snapshot: Z3HealthSnapshot) => void): unknown;
  off(event: "snapshot", listener: (snapshot: Z3HealthSnapshot) => void): unknown;
}

export function resolveAlertmanagerEndpoint(rawBaseUrl: string | undefined): string {
  const trimmed = (rawBaseUrl ?? "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (trimmed.endsWith("/api/v2/alerts")) return trimmed;
  return `${trimmed}/api/v2/alerts`;
}

function isServiceReachable(connectivity: string): boolean {
  return connectivity === "online" || connectivity === "syncing" || connectivity === "degraded";
}

export class AlertDispatcher {
  private readonly endpointUrl: string;
  private readonly lagThresholdBlocks: number;
  private readonly cooldownMs: number;
  private readonly timeoutMs: number;
  private readonly instanceLabel: string;
  private readonly expectedConsensusBranchId: string;
  private readonly skipDemoMode: boolean;
  private readonly nowFn: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly states = new Map<string, TrackedAlertState>();

  private sentFiringCount = 0;
  private sentResolvedCount = 0;
  private suppressedCount = 0;
  private failedDeliveries = 0;

  constructor(config: AlertDispatcherConfig = {}) {
    const rawUrl = config.alertmanagerUrl ?? process.env.ALERTMANAGER_URL ?? "";
    this.endpointUrl = resolveAlertmanagerEndpoint(rawUrl);
    this.lagThresholdBlocks =
      config.lagThresholdBlocks !== undefined &&
      Number.isFinite(config.lagThresholdBlocks) &&
      config.lagThresholdBlocks >= 0
        ? Math.floor(config.lagThresholdBlocks)
        : DEFAULT_ALERT_LAG_THRESHOLD_BLOCKS;
    this.cooldownMs =
      config.cooldownMs !== undefined &&
      Number.isFinite(config.cooldownMs) &&
      config.cooldownMs >= 0
        ? Math.floor(config.cooldownMs)
        : DEFAULT_ALERT_COOLDOWN_MS;
    this.timeoutMs =
      config.timeoutMs !== undefined && Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
        ? Math.floor(config.timeoutMs)
        : DEFAULT_ALERT_TIMEOUT_MS;
    this.instanceLabel = (config.instanceLabel ?? "z3-probe").trim() || "z3-probe";
    this.expectedConsensusBranchId = normalizeHexIdentifier(config.expectedConsensusBranchId);
    this.skipDemoMode = config.skipDemoMode ?? false;
    this.nowFn = config.nowFn ?? (() => Date.now());
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  public isEnabled(): boolean {
    return this.endpointUrl.length > 0;
  }

  public getEndpointUrl(): string {
    return this.endpointUrl;
  }

  public getStats(): AlertDispatcherStats {
    const activeAlertKeys: string[] = [];
    for (const [key, state] of this.states.entries()) {
      if (state.firing) {
        activeAlertKeys.push(key);
      }
    }
    return {
      sentFiringCount: this.sentFiringCount,
      sentResolvedCount: this.sentResolvedCount,
      suppressedCount: this.suppressedCount,
      failedDeliveries: this.failedDeliveries,
      activeAlertKeys,
    };
  }

  /**
   * Subscribes to a `Z3Poller` `"snapshot"` stream and returns a cleanup unsubscribe handle.
   */
  public attach(poller: SnapshotEventSource): () => void {
    const onSnapshot = (snapshot: Z3HealthSnapshot): void => {
      void this.evaluate(snapshot);
    };
    poller.on("snapshot", onSnapshot);
    return () => {
      poller.off("snapshot", onSnapshot);
    };
  }

  /**
   * Evaluates a `Z3HealthSnapshot` tick for state transitions and dispatches firing or
   * resolved AlertManager v2 webhook payloads while swallowing all I/O failures safely.
   */
  public async evaluate(snapshot: Z3HealthSnapshot): Promise<AlertEvaluationResult> {
    if (!this.isEnabled() || (this.skipDemoMode && snapshot.demoMode)) {
      return {
        enabled: false,
        dispatched: 0,
        resolved: 0,
        suppressed: 0,
        deliveryFailed: false,
        payloads: [],
      };
    }

    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const conditions = this.buildConditions(snapshot);

    const payloads: AlertmanagerV2Alert[] = [];
    let firingPayloads = 0;
    let resolvedPayloads = 0;
    let suppressed = 0;

    for (const cond of conditions) {
      const existing = this.states.get(cond.key);

      if (cond.active) {
        if (!existing?.firing) {
          this.states.set(cond.key, {
            firing: true,
            startsAtMs: nowMs,
            lastSentAtMs: nowMs,
            labels: cond.labels,
          });
          payloads.push({
            labels: cond.labels,
            annotations: cond.firingAnnotations,
            startsAt: nowIso,
          });
          firingPayloads += 1;
        } else if (nowMs - existing.lastSentAtMs >= this.cooldownMs) {
          existing.lastSentAtMs = nowMs;
          payloads.push({
            labels: existing.labels,
            annotations: cond.firingAnnotations,
            startsAt: new Date(existing.startsAtMs).toISOString(),
          });
          firingPayloads += 1;
        } else {
          suppressed += 1;
          this.suppressedCount += 1;
        }
      } else if (existing?.firing) {
        const startsAtIso = new Date(existing.startsAtMs).toISOString();
        existing.firing = false;
        existing.lastSentAtMs = nowMs;
        payloads.push({
          labels: existing.labels,
          annotations: cond.resolvedAnnotations,
          startsAt: startsAtIso,
          endsAt: nowIso,
        });
        resolvedPayloads += 1;
      }
    }

    if (payloads.length === 0) {
      return {
        enabled: true,
        dispatched: 0,
        resolved: 0,
        suppressed,
        deliveryFailed: false,
        payloads: [],
      };
    }

    const delivered = await this.postAlertsSafe(payloads);
    if (delivered) {
      this.sentFiringCount += firingPayloads;
      this.sentResolvedCount += resolvedPayloads;
    } else {
      this.failedDeliveries += 1;
    }

    return {
      enabled: true,
      dispatched: firingPayloads,
      resolved: resolvedPayloads,
      suppressed,
      deliveryFailed: !delivered,
      payloads,
    };
  }

  private buildConditions(snapshot: Z3HealthSnapshot): EvaluatedCondition[] {
    const conditions: EvaluatedCondition[] = [];

    const zebraReachable = isServiceReachable(snapshot.zebra.connectivity);
    const zainoReachable = isServiceReachable(snapshot.zaino.connectivity);

    // 1. Z3IndexerLagHigh
    const lagActive =
      zebraReachable && zainoReachable && snapshot.indexerLagBlocks > this.lagThresholdBlocks;
    conditions.push({
      key: "Z3IndexerLagHigh",
      active: lagActive,
      labels: {
        alertname: "Z3IndexerLagHigh",
        service: "zaino",
        severity: "warning",
        instance: this.instanceLabel,
      },
      firingAnnotations: {
        summary: `Zaino lags Zebra by ${snapshot.indexerLagBlocks} blocks (threshold: ${this.lagThresholdBlocks})`,
        description: `Zebra tip=${snapshot.zebra.blocks}, Zaino indexed=${snapshot.zaino.indexedHeight}.`,
      },
      resolvedAnnotations: {
        summary: `Zaino indexer lag recovered to ${snapshot.indexerLagBlocks} block(s)`,
        description: `Zebra tip=${snapshot.zebra.blocks}, Zaino indexed=${snapshot.zaino.indexedHeight}.`,
      },
    });

    // 2. Z3ConsensusBranchMismatch
    const zebraWithBranch = snapshot.zebra as ZebraNodeStatus & {
      readonly consensusBranchId?: string;
    };
    const zebraChain = normalizeChainIdentifier(snapshot.zebra.chain);
    const zainoChain = normalizeChainIdentifier(snapshot.zaino.chainName);
    const zebraBranch = normalizeHexIdentifier(zebraWithBranch.consensusBranchId);
    const zainoBranch = normalizeHexIdentifier(snapshot.zaino.consensusBranchId);

    const chainDiverged =
      zebraReachable &&
      zainoReachable &&
      zebraChain.length > 0 &&
      zainoChain.length > 0 &&
      zebraChain !== zainoChain;

    const pairBranchDiverged =
      zebraReachable &&
      zainoReachable &&
      zebraBranch.length > 0 &&
      zainoBranch.length > 0 &&
      zebraBranch !== zainoBranch;

    const expectedBranchDiverged =
      this.expectedConsensusBranchId.length > 0 &&
      ((zainoReachable &&
        zainoBranch.length > 0 &&
        zainoBranch !== this.expectedConsensusBranchId) ||
        (zebraReachable &&
          zebraBranch.length > 0 &&
          zebraBranch !== this.expectedConsensusBranchId));

    const mismatchActive = chainDiverged || pairBranchDiverged || expectedBranchDiverged;
    const mismatchReason = chainDiverged
      ? `Chain mismatch: Zebra="${snapshot.zebra.chain}" vs Zaino="${snapshot.zaino.chainName}"`
      : pairBranchDiverged
        ? `Branch mismatch: Zebra="${zebraWithBranch.consensusBranchId}" vs Zaino="${snapshot.zaino.consensusBranchId}"`
        : `Consensus branch "${snapshot.zaino.consensusBranchId || zebraWithBranch.consensusBranchId || "unknown"}" differs from expected "${this.expectedConsensusBranchId}"`;

    conditions.push({
      key: "Z3ConsensusBranchMismatch",
      active: mismatchActive,
      labels: {
        alertname: "Z3ConsensusBranchMismatch",
        service: "z3-stack",
        severity: "critical",
        instance: this.instanceLabel,
      },
      firingAnnotations: {
        summary: "Z3 consensus branch or network mismatch detected",
        description: mismatchReason,
      },
      resolvedAnnotations: {
        summary: "Z3 consensus branch and network alignment restored",
        description: `Chain="${snapshot.zebra.chain || snapshot.zaino.chainName}", branch="${snapshot.zaino.consensusBranchId || "aligned"}".`,
      },
    });

    // 3. Z3DaemonOffline (per configured daemon; "not_configured" never triggers alerts)
    const daemons: ReadonlyArray<{
      readonly service: "zebra" | "zaino" | "zallet";
      readonly connectivity: string;
      readonly severity: "critical" | "warning";
      readonly errorMessage?: string;
    }> = [
      {
        service: "zebra",
        connectivity: snapshot.zebra.connectivity,
        severity: "critical",
        errorMessage: snapshot.zebra.errorMessage,
      },
      {
        service: "zaino",
        connectivity: snapshot.zaino.connectivity,
        severity: "critical",
        errorMessage: snapshot.zaino.errorMessage,
      },
      {
        service: "zallet",
        connectivity: snapshot.zallet.connectivity,
        severity: "warning",
        errorMessage: snapshot.zallet.errorMessage,
      },
    ];

    for (const daemon of daemons) {
      const isOffline = daemon.connectivity === "offline";
      conditions.push({
        key: `Z3DaemonOffline:${daemon.service}`,
        active: isOffline,
        labels: {
          alertname: "Z3DaemonOffline",
          service: daemon.service,
          severity: daemon.severity,
          instance: this.instanceLabel,
        },
        firingAnnotations: {
          summary: `Z3 daemon "${daemon.service}" is offline`,
          description: daemon.errorMessage
            ? `${daemon.service} probe failed: ${daemon.errorMessage}`
            : `${daemon.service} connectivity reported offline.`,
        },
        resolvedAnnotations: {
          summary: `Z3 daemon "${daemon.service}" connectivity restored (${daemon.connectivity})`,
          description: `${daemon.service} is reachable (${daemon.connectivity}).`,
        },
      });
    }

    return conditions;
  }

  private async postAlertsSafe(payloads: readonly AlertmanagerV2Alert[]): Promise<boolean> {
    try {
      const response = await this.fetchImpl(this.endpointUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payloads),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      return response.ok;
    } catch {
      // Never propagate webhook transport errors into Z3Poller ticks
      return false;
    }
  }
}
