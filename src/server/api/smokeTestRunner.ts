import {
  assertReadOnlyMethod,
  type DaemonConnectivity,
  READ_ONLY_ZAINO_METHODS,
  READ_ONLY_ZALLET_METHODS,
  READ_ONLY_ZEBRA_METHODS,
  type SmokeCheckStatus,
} from "../../shared/contracts.ts";
import type { ZainoGrpcClient } from "../clients/zainoClient.ts";
import type { ZalletRpcClient } from "../clients/zalletClient.ts";
import type { ZebraRpcClient } from "../clients/zebraClient.ts";
import type { Z3Poller } from "../poller/z3Poller.ts";
import type { RingBufferStore } from "../store/ringBufferStore.ts";

export interface SmokeTestClients {
  zebra?: ZebraRpcClient;
  zaino?: ZainoGrpcClient;
  zallet?: ZalletRpcClient;
}

export interface SmokeTestRunnerDeps {
  store: RingBufferStore;
  poller: Z3Poller;
  smokeTestClients?: SmokeTestClients;
}

export interface SmokeTestResult {
  pinnedTargets: true;
  readOnlyEnforced: true;
  checks: Array<{
    service: "zebra" | "zaino" | "zallet";
    method: string;
    status: SmokeCheckStatus;
    latencyMs?: number;
  }>;
}

export function mapConnectivityToSmokeStatus(connectivity: DaemonConnectivity): SmokeCheckStatus {
  if (connectivity === "not_configured") return "not_configured";
  if (connectivity === "degraded") return "degraded";
  if (connectivity === "online" || connectivity === "syncing") return "ok";
  return "offline";
}

/**
 * Executes read-only health probes against configured daemon endpoints only.
 * Enforces `assertReadOnlyMethod` against `READ_ONLY_*` allowlists before any I/O.
 */
export async function runPinnedReadOnlySmokeTest(
  deps: SmokeTestRunnerDeps,
): Promise<SmokeTestResult> {
  const checks: SmokeTestResult["checks"] = [];

  assertReadOnlyMethod("getblockchaininfo", READ_ONLY_ZEBRA_METHODS, "Zebra");
  assertReadOnlyMethod("GetLightdInfo", READ_ONLY_ZAINO_METHODS, "Zaino");
  assertReadOnlyMethod("getwalletstatus", READ_ONLY_ZALLET_METHODS, "Zallet");

  const clients = deps.smokeTestClients;
  if (!clients) {
    const snap = deps.store.latest() ?? (await deps.poller.pollOnce());
    checks.push(
      {
        service: "zebra",
        method: "getblockchaininfo",
        status: mapConnectivityToSmokeStatus(snap.zebra.connectivity),
        latencyMs: snap.zebra.rpcLatencyMs,
      },
      {
        service: "zaino",
        method: "GetLightdInfo",
        status: mapConnectivityToSmokeStatus(snap.zaino.connectivity),
        latencyMs: snap.zaino.grpcLatencyMs,
      },
      {
        service: "zallet",
        method: "getwalletstatus",
        status: mapConnectivityToSmokeStatus(snap.zallet.connectivity),
        latencyMs: snap.zallet.rpcLatencyMs,
      },
    );
    return { pinnedTargets: true, readOnlyEnforced: true, checks };
  }

  const [zebraRes, zainoRes, zalletRes] = await Promise.all([
    clients.zebra ? clients.zebra.pollStatus() : Promise.resolve(null),
    clients.zaino ? clients.zaino.pollStatus() : Promise.resolve(null),
    clients.zallet ? clients.zallet.pollStatus() : Promise.resolve(null),
  ]);

  checks.push(
    zebraRes
      ? {
          service: "zebra",
          method: "getblockchaininfo",
          status: mapConnectivityToSmokeStatus(zebraRes.connectivity),
          latencyMs: zebraRes.rpcLatencyMs,
        }
      : { service: "zebra", method: "getblockchaininfo", status: "skipped" },
    zainoRes
      ? {
          service: "zaino",
          method: "GetLightdInfo",
          status: mapConnectivityToSmokeStatus(zainoRes.connectivity),
          latencyMs: zainoRes.grpcLatencyMs,
        }
      : { service: "zaino", method: "GetLightdInfo", status: "skipped" },
    zalletRes
      ? {
          service: "zallet",
          method: "getwalletstatus",
          status: mapConnectivityToSmokeStatus(zalletRes.connectivity),
          latencyMs: zalletRes.rpcLatencyMs,
        }
      : { service: "zallet", method: "getwalletstatus", status: "skipped" },
  );

  return { pinnedTargets: true, readOnlyEnforced: true, checks };
}
