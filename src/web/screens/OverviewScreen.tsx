import { useState } from "react";
import type { Z3HealthSnapshot } from "../../shared/contracts.ts";
import { UPlotTelemetryCharts } from "../components/UPlotTelemetryCharts.tsx";
import { ConsensusPoolsBar } from "../features/overview/ConsensusPoolsBar.tsx";
import { DaemonHealthCards } from "../features/overview/DaemonHealthCards.tsx";
import { PrometheusMetricsDrawer } from "../features/overview/PrometheusMetricsDrawer.tsx";
import { UptimeStripSection } from "../features/overview/UptimeStripSection.tsx";
import {
  type ColumnarHistoryView,
  computeEffectiveLag,
  type TelemetryWindow,
} from "../lib/telemetryAdapter.ts";

export interface OverviewScreenProps {
  readonly snapshot: Z3HealthSnapshot | null;
  readonly history: ColumnarHistoryView;
  readonly activeWindow: TelemetryWindow;
  readonly onSelectWindow: (win: TelemetryWindow) => void;
  readonly isStaticDemo: boolean;
}

export function OverviewScreen({
  snapshot,
  history,
  activeWindow,
  onSelectWindow,
  isStaticDemo,
}: OverviewScreenProps) {
  const [prometheusOpen, setPrometheusOpen] = useState(false);

  const effective = snapshot
    ? computeEffectiveLag(snapshot)
    : { lagBlocks: 0, isSyncingFromZero: false };

  const lagTone =
    !snapshot || snapshot.zebra.connectivity === "offline"
      ? "offline"
      : effective.isSyncingFromZero || effective.lagBlocks > 2
        ? "warning"
        : "healthy";

  return (
    <div className="space-y-5">
      <UptimeStripSection
        snapshot={snapshot}
        history={history}
        effectiveLagBlocks={effective.lagBlocks}
        isSyncingFromZero={effective.isSyncingFromZero}
        lagTone={lagTone}
        isStaticDemo={isStaticDemo}
      />

      <ConsensusPoolsBar snapshot={snapshot} />

      <DaemonHealthCards
        snapshot={snapshot}
        history={history}
        effectiveLagBlocks={effective.lagBlocks}
        prometheusOpen={prometheusOpen}
        onTogglePrometheus={() => setPrometheusOpen((open) => !open)}
      />

      <PrometheusMetricsDrawer
        open={prometheusOpen}
        onClose={() => setPrometheusOpen(false)}
        metrics={snapshot?.zebra.metrics}
      />

      <UPlotTelemetryCharts
        history={history}
        activeWindow={activeWindow}
        onSelectWindow={onSelectWindow}
      />
    </div>
  );
}
