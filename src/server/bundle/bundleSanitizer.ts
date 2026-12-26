import type { SanitizedSupportBundle, Z3HealthSnapshot } from "../../shared/contracts.ts";
import {
  BundleSanitizer as BundleSanitizerCore,
  type RedactionResult,
  type SanitizeCallOptions,
  type SanitizerOptions,
  type SupportBundleSnapshotSource,
} from "../../shared/sanitizer/bundleSanitizerCore.ts";

export type { RedactionResult, SanitizeCallOptions, SanitizerOptions, SupportBundleSnapshotSource };

function cloneSnapshot(snapshot: Z3HealthSnapshot | null): Z3HealthSnapshot | null {
  if (!snapshot) return null;
  return {
    ...snapshot,
    zebra: {
      ...snapshot.zebra,
      ...(snapshot.zebra.metrics ? { metrics: { ...snapshot.zebra.metrics } } : {}),
    },
    zaino: { ...snapshot.zaino },
    zallet: { ...snapshot.zallet },
    ...(snapshot.latencies
      ? {
          latencies: {
            zebra: { ...snapshot.latencies.zebra },
            zaino: { ...snapshot.latencies.zaino },
            zallet: { ...snapshot.latencies.zallet },
          },
        }
      : {}),
  };
}

export class BundleSanitizer extends BundleSanitizerCore {
  public generateSupportBundle(
    store: SupportBundleSnapshotSource,
    rawConfigs: Record<string, string> = {},
    options?: SanitizeCallOptions,
  ): SanitizedSupportBundle {
    const effectiveRedactIps = options?.redactNetworkAddresses ?? this.redactIps;
    let totalRedactions = 0;
    const sanitizedConfigs: Record<string, string> = {};
    const redactionBreakdown: Record<string, number> = {};

    for (const [name, content] of Object.entries(rawConfigs)) {
      const { sanitizedText, redactions, countsByCategory } = this.sanitizeConfigText(
        content,
        options,
      );
      sanitizedConfigs[name] = sanitizedText;
      totalRedactions += redactions;
      for (const [category, count] of Object.entries(countsByCategory)) {
        redactionBreakdown[category] = (redactionBreakdown[category] ?? 0) + count;
      }
    }

    const latestSnapshot = cloneSnapshot(store.latest());
    if (latestSnapshot) {
      let snapshotRedactions = 0;
      const scrubError = (msg?: string): string | undefined => {
        if (!msg) return msg;
        const res = this.sanitizeConfigText(msg, options);
        snapshotRedactions += res.redactions;
        return res.sanitizedText;
      };

      if (latestSnapshot.zebra.errorMessage !== undefined) {
        latestSnapshot.zebra.errorMessage = scrubError(latestSnapshot.zebra.errorMessage);
      }
      if (latestSnapshot.zaino.errorMessage !== undefined) {
        latestSnapshot.zaino.errorMessage = scrubError(latestSnapshot.zaino.errorMessage);
      }
      if (latestSnapshot.zallet.errorMessage !== undefined) {
        latestSnapshot.zallet.errorMessage = scrubError(latestSnapshot.zallet.errorMessage);
      }

      if (snapshotRedactions > 0) {
        totalRedactions += snapshotRedactions;
        redactionBreakdown["Snapshot Error Metadata"] =
          (redactionBreakdown["Snapshot Error Metadata"] ?? 0) + snapshotRedactions;
      }
    }

    const recentLagHistory = store.recent(60).map((item) => ({
      timestampMs: item.timestampMs,
      ...(item.timestampSec !== undefined ? { timestampSec: item.timestampSec } : {}),
      indexerLagBlocks: item.indexerLagBlocks,
      zebraRpcMs: item.zebra.rpcLatencyMs,
      zainoGrpcMs: item.zaino.grpcLatencyMs,
    }));

    return {
      generatedAtIso: new Date().toISOString(),
      cockpitVersion: this.cockpitVersion,
      redactionApplied: true,
      redactedFieldCount: totalRedactions,
      ipAddressesRedacted: effectiveRedactIps,
      latestSnapshot,
      recentLagHistory,
      sanitizedConfigs,
      redactionBreakdown,
    };
  }
}
