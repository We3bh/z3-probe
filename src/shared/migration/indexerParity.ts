/**
 * Read-only ZIP-307 lightwalletd -> Zaino cutover parity comparator
 * and lightwalletd -> zaino.toml configuration translator.
 * Browser-safe shared module (zero Node.js runtime imports).
 * Dual-licensed under MIT OR Apache-2.0.
 */
import type { DaemonConnectivity } from "../contracts.ts";
import { evaluateNodeEosStatus, formatEosSummary } from "../eosSchedule.ts";

export const READ_ONLY_ZAINO_PARITY_METHODS = [
  "GetLightdInfo",
  "GetLatestBlock",
  "GetBlock",
  "GetTreeState",
  "GetTransaction",
] as const;

export type AllowedZainoParityMethod = (typeof READ_ONLY_ZAINO_PARITY_METHODS)[number];
export type IndexerParityVerdict = "ready" | "lagging" | "diverged" | "unreachable";
export type IndexerParityCheckStatus = "pass" | "warn" | "fail";
export type IndexerParityCheckCategory =
  "connectivity" | "lightd_info" | "compact_block" | "tree_state" | "tx_probe";

export interface IndexerLightdInfoSnapshot {
  readonly chainName: string;
  readonly consensusBranchId: string;
  readonly blockHeight: number;
  readonly saplingActivationHeight: number;
  readonly taddrSupport: boolean;
  readonly vendor: string;
  readonly version: string;
  readonly estimatedHeight?: number;
  readonly upgradeName?: string;
  readonly upgradeHeight?: number;
  readonly lightwalletProtocolVersion?: string;
  readonly zcashdSubversion?: string;
  readonly pqTransparentSupport?: boolean;
  readonly pqCompactSupport?: boolean;
}

export interface IndexerCompactBlockSnapshot {
  readonly height: number;
  readonly hashHex: string;
  readonly txCount: number;
  readonly saplingOutputs: number;
  readonly orchardActions: number;
  readonly ironwoodActions?: number;
  readonly shieldedTxCount?: number;
  readonly transparentOnlyTxCount?: number;
  readonly pqVinCount?: number;
  readonly pqVoutCount?: number;
  readonly saplingTreeSize?: number;
  readonly orchardTreeSize?: number;
  readonly ironwoodTreeSize?: number;
}

export interface IndexerTreeStateSnapshot {
  readonly network?: string;
  readonly height: number;
  readonly hashHex: string;
  readonly time?: number;
  readonly saplingTreeRoot: string;
  readonly orchardTreeRoot: string;
  readonly ironwoodTreeRoot?: string;
}

export interface IndexerProbeSnapshot {
  readonly label: string;
  readonly connectivity: DaemonConnectivity;
  readonly latencyMs?: number;
  readonly errorMessage?: string;
  readonly lightdInfo?: IndexerLightdInfoSnapshot;
  readonly referenceHeight?: number;
  readonly compactBlock?: IndexerCompactBlockSnapshot;
  readonly treeState?: IndexerTreeStateSnapshot;
  readonly unindexedTxGrpcCode?: number | null;
  readonly unindexedTxGrpcDetail?: string;
}

export interface IndexerParityCheck {
  readonly id: string;
  readonly category: IndexerParityCheckCategory;
  readonly label: string;
  readonly status: IndexerParityCheckStatus;
  readonly legacyValue: string;
  readonly targetValue: string;
  readonly detail: string;
}

export interface CompareIndexerOptions {
  readonly maxAllowedLagBlocks?: number;
}

export interface IndexerParityReport {
  readonly verdict: IndexerParityVerdict;
  readonly referenceHeight: number | null;
  readonly tipDeltaBlocks: number | null;
  readonly maxAllowedLagBlocks: number;
  readonly checks: IndexerParityCheck[];
  readonly summary: {
    readonly pass: number;
    readonly warn: number;
    readonly fail: number;
  };
  readonly legacy: IndexerProbeSnapshot;
  readonly target: IndexerProbeSnapshot;
}

export interface MappedLightwalletdFlag {
  readonly flag: string;
  readonly value?: string;
  readonly zainoKey: string;
  readonly note?: string;
}

export interface ZainoConfigMigrationResult {
  readonly zainoToml: string;
  readonly mappedFlags: MappedLightwalletdFlag[];
  readonly warnings: string[];
}

export type SampleIndexerPresetId = "synced_ready" | "tree_diverged" | "target_lagging";

/**
 * Exact case-sensitive substrings accepted by `TorClient.swift` (`fetchTransaction`)
 * in the Zcash Swift Wallet SDK when classifying an unknown txid over Tor.
 */
export const TOR_SWIFT_NOT_FOUND_SUBSTRINGS = [
  "No such mempool or main chain transaction",
  "Transaction not found",
  "No such mempool or blockchain transaction. Use gettransaction for wallet transactions.",
] as const;

export const isTorSwiftNotFoundMessage = (detail?: string | null): boolean =>
  Boolean(detail && TOR_SWIFT_NOT_FOUND_SUBSTRINGS.some((s) => detail.includes(s)));

const GRPC_NAMES: Readonly<Record<number, string>> = {
  0: "OK",
  4: "DEADLINE_EXCEEDED",
  5: "NOT_FOUND",
  12: "UNIMPLEMENTED",
  13: "INTERNAL",
  14: "UNAVAILABLE",
};

export const normalizeHexIdentifier = (v?: string | null): string =>
  v ? v.trim().replace(/^0x/i, "").toLowerCase() : "";

export function normalizeChainIdentifier(raw?: string | null): string {
  const c = (raw ?? "").trim().toLowerCase();
  return c === "mainnet" ? "main" : c === "testnet" ? "test" : c;
}

const shortHex = (raw?: string | null): string => {
  const n = normalizeHexIdentifier(raw);
  return !n ? "(empty)" : n.length <= 20 ? n : `${n.slice(0, 12)}...${n.slice(-8)}`;
};

const fmtGrpc = (c?: number | null): string =>
  c == null ? "n/a" : `${c} (${GRPC_NAMES[c] ?? "STATUS"})`;

const hexEq = (a?: string | null, b?: string | null): boolean => {
  const na = normalizeHexIdentifier(a);
  return Boolean(na) && na === normalizeHexIdentifier(b);
};

export function compareIndexerSnapshots(
  legacy: IndexerProbeSnapshot,
  target: IndexerProbeSnapshot,
  options?: CompareIndexerOptions,
): IndexerParityReport {
  const rawLag = options?.maxAllowedLagBlocks;
  const maxAllowedLagBlocks =
    rawLag !== undefined && Number.isFinite(rawLag) && rawLag >= 0 ? Math.floor(rawLag) : 2;
  const checks: IndexerParityCheck[] = [];
  let pass = 0;
  let warn = 0;
  let fail = 0;

  const add = (
    id: string,
    category: IndexerParityCheckCategory,
    label: string,
    status: IndexerParityCheckStatus,
    legacyValue: string,
    targetValue: string,
    detail: string,
  ) => {
    if (status === "pass") pass += 1;
    else if (status === "warn") warn += 1;
    else fail += 1;
    checks.push({ id, category, label, status, legacyValue, targetValue, detail });
  };

  const runBatch = (
    cat: IndexerParityCheckCategory,
    rows: ReadonlyArray<readonly [string, string, boolean, string, string, string]>,
  ) => {
    for (const [id, lbl, ok, lv, tv, err] of rows) {
      add(id, cat, lbl, ok ? "pass" : "fail", lv, tv, ok ? "OK" : err);
    }
  };

  const isUp = (s: IndexerProbeSnapshot) =>
    (s.connectivity === "online" || s.connectivity === "syncing") && s.lightdInfo !== undefined;

  if (!isUp(legacy) || !isUp(target)) {
    const desc = (s: IndexerProbeSnapshot) =>
      s.errorMessage ? `${s.connectivity} (${s.errorMessage})` : s.connectivity;
    add(
      "connectivity.endpoints",
      "connectivity",
      "ZIP-307 Endpoints",
      "fail",
      desc(legacy),
      desc(target),
      "Unreachable.",
    );
    return {
      verdict: "unreachable",
      referenceHeight: null,
      tipDeltaBlocks: null,
      maxAllowedLagBlocks,
      checks,
      summary: { pass, warn, fail },
      legacy,
      target,
    };
  }

  const lI = legacy.lightdInfo!;
  const tI = target.lightdInfo!;
  let lagging = legacy.connectivity === "syncing" || target.connectivity === "syncing";

  add(
    "connectivity.endpoints",
    "connectivity",
    "ZIP-307 Endpoints",
    lagging ? "warn" : "pass",
    legacy.connectivity,
    target.connectivity,
    lagging ? "Syncing" : "Online",
  );

  const lChain = normalizeChainIdentifier(lI.chainName);
  runBatch("lightd_info", [
    [
      "lightd.chain_name",
      "GetLightdInfo.chainName",
      Boolean(lChain) && lChain === normalizeChainIdentifier(tI.chainName),
      lI.chainName || "(empty)",
      tI.chainName || "(empty)",
      "Mismatch",
    ],
    [
      "lightd.consensus_branch_id",
      "GetLightdInfo.consensusBranchId",
      hexEq(lI.consensusBranchId, tI.consensusBranchId),
      lI.consensusBranchId || "(empty)",
      tI.consensusBranchId || "(empty)",
      "Mismatch",
    ],
    [
      "lightd.sapling_activation",
      "GetLightdInfo.saplingActivationHeight",
      lI.saplingActivationHeight === tI.saplingActivationHeight,
      String(lI.saplingActivationHeight),
      String(tI.saplingActivationHeight),
      "Mismatch",
    ],
  ]);

  const tSt: IndexerParityCheckStatus =
    lI.taddrSupport && !tI.taddrSupport
      ? "fail"
      : !lI.taddrSupport && tI.taddrSupport
        ? "warn"
        : "pass";
  add(
    "lightd.taddr_support",
    "lightd_info",
    "GetLightdInfo.taddrSupport",
    tSt,
    String(lI.taddrSupport),
    String(tI.taddrSupport),
    tSt === "pass" ? "OK" : "Differs",
  );
  add(
    "lightd.vendor_version",
    "lightd_info",
    "GetLightdInfo.vendor",
    "pass",
    `${lI.vendor || "?"} (${lI.version || "?"})`,
    `${tI.vendor || "?"} (${tI.version || "?"})`,
    "Info",
  );

  if (lI.zcashdSubversion || tI.zcashdSubversion) {
    const eosOf = (i: IndexerLightdInfoSnapshot) =>
      evaluateNodeEosStatus({
        subversion: i.zcashdSubversion,
        chain: i.chainName,
        tipHeight: i.blockHeight,
      });
    const lEos = eosOf(lI);
    const tEos = eosOf(tI);
    const fmtBacking = (sub?: string, eos?: ReturnType<typeof eosOf>) =>
      eos ? `${sub || "(unset)"} · ${formatEosSummary(eos)}` : sub || "(unset)";
    const eosSt: IndexerParityCheckStatus =
      lEos?.status === "halted" || tEos?.status === "halted"
        ? "fail"
        : lEos?.status === "warning" || tEos?.status === "warning"
          ? "warn"
          : "pass";
    add(
      "lightd.backing_node",
      "lightd_info",
      "Backing Node / EOS",
      eosSt,
      fmtBacking(lI.zcashdSubversion, lEos),
      fmtBacking(tI.zcashdSubversion, tEos),
      eosSt === "fail" ? "EOS halted" : eosSt === "warn" ? "EOS warning" : "OK",
    );
  }

  if (
    lI.pqTransparentSupport ||
    lI.pqCompactSupport ||
    tI.pqTransparentSupport ||
    tI.pqCompactSupport
  ) {
    const lT = Boolean(lI.pqTransparentSupport);
    const lC = Boolean(lI.pqCompactSupport);
    const tT = Boolean(tI.pqTransparentSupport);
    const tC = Boolean(tI.pqCompactSupport);
    const pqSt: IndexerParityCheckStatus =
      (lT && !tT) || (lC && !tC) ? "fail" : lT === tT && lC === tC ? "pass" : "warn";
    add(
      "lightd.pq_support",
      "lightd_info",
      "GetLightdInfo.pqSupport",
      pqSt,
      `pqT=${lT} pqC=${lC}`,
      `pqT=${tT} pqC=${tC}`,
      pqSt === "fail" ? "Target drops PQ" : pqSt === "pass" ? "Aligned" : "Target adds PQ",
    );
  }

  const fmtUp = (i: IndexerLightdInfoSnapshot) =>
    i.upgradeName || (i.upgradeHeight ?? 0) > 0
      ? `${i.upgradeName || "scheduled"}@${i.upgradeHeight ?? 0}`
      : "none";
  const lUpH = lI.upgradeHeight ?? 0;
  const tUpH = tI.upgradeHeight ?? 0;
  const lUpN = (lI.upgradeName ?? "").trim().toLowerCase();
  const tUpN = (tI.upgradeName ?? "").trim().toLowerCase();
  const lPend = lUpH > lI.blockHeight;
  const tPend = tUpH > tI.blockHeight;
  const upSt: IndexerParityCheckStatus =
    lUpH === tUpH && lUpN === tUpN
      ? "pass"
      : !lPend && (!tPend || (lUpH === 0 && !lUpN))
        ? "warn"
        : "fail";
  add(
    "lightd.upgrade_schedule",
    "lightd_info",
    "GetLightdInfo.upgrade",
    upSt,
    fmtUp(lI),
    fmtUp(tI),
    upSt === "pass" ? (tUpH > 0 || tUpN ? "Aligned" : "None scheduled") : "Schedule differs",
  );

  const tipDeltaBlocks = lI.blockHeight - tI.blockHeight;
  const lagOk = Math.abs(tipDeltaBlocks) <= maxAllowedLagBlocks;
  if (!lagOk) lagging = true;
  add(
    "lightd.block_height",
    "lightd_info",
    "GetLightdInfo.blockHeight",
    lagOk ? "pass" : "warn",
    String(lI.blockHeight),
    String(tI.blockHeight),
    `Delta ${tipDeltaBlocks} (max ${maxAllowedLagBlocks})`,
  );

  const referenceHeight =
    target.referenceHeight ??
    legacy.referenceHeight ??
    target.compactBlock?.height ??
    legacy.compactBlock?.height ??
    target.treeState?.height ??
    legacy.treeState?.height ??
    Math.min(lI.blockHeight, tI.blockHeight);

  const lb = legacy.compactBlock;
  const tb = target.compactBlock;
  if (lb || tb) {
    if (!lb || !tb) {
      add(
        "block.presence",
        "compact_block",
        `GetBlock(${referenceHeight})`,
        "fail",
        lb ? `#${lb.height}` : "missing",
        tb ? `#${tb.height}` : "missing",
        "Missing",
      );
    } else {
      const hLbl = `GetBlock(${tb.height})`;
      const hasIrw = lb.ironwoodActions !== undefined || tb.ironwoodActions !== undefined;
      const shieldedOk =
        lb.saplingOutputs === tb.saplingOutputs &&
        lb.orchardActions === tb.orchardActions &&
        (!hasIrw || (lb.ironwoodActions ?? 0) === (tb.ironwoodActions ?? 0));
      const tFilterDelta =
        lb.txCount !== tb.txCount &&
        lb.shieldedTxCount !== undefined &&
        lb.shieldedTxCount === tb.shieldedTxCount &&
        shieldedOk &&
        (lb.transparentOnlyTxCount ?? 0) !== (tb.transparentOnlyTxCount ?? 0);
      const vtxSt: IndexerParityCheckStatus =
        lb.txCount === tb.txCount ? "pass" : tFilterDelta ? "warn" : "fail";
      const fmtVtx = (b: IndexerCompactBlockSnapshot) =>
        b.shieldedTxCount !== undefined && (b.transparentOnlyTxCount ?? 0) > 0
          ? `${b.txCount} (${b.shieldedTxCount}s/${b.transparentOnlyTxCount}t)`
          : String(b.txCount);
      const fmtSh = (b: IndexerCompactBlockSnapshot) =>
        hasIrw
          ? `${b.saplingOutputs}/${b.orchardActions}/${b.ironwoodActions ?? 0}`
          : `${b.saplingOutputs}/${b.orchardActions}`;

      runBatch("compact_block", [
        [
          "block.hash",
          `${hLbl}.hash`,
          lb.height === tb.height && hexEq(lb.hashHex, tb.hashHex),
          `#${lb.height} ${shortHex(lb.hashHex)}`,
          `#${tb.height} ${shortHex(tb.hashHex)}`,
          "Mismatch",
        ],
      ]);
      add(
        "block.tx_count",
        "compact_block",
        `${hLbl}.vtx`,
        vtxSt,
        fmtVtx(lb),
        fmtVtx(tb),
        vtxSt === "pass"
          ? "OK"
          : vtxSt === "warn"
            ? `Shielded vtx match (${lb.shieldedTxCount}); transparent-only delta`
            : "Mismatch",
      );
      const extraBlockChecks: Array<readonly [string, string, boolean, string, string, string]> = [
        ["block.shielded_counts", `${hLbl}.shielded`, shieldedOk, fmtSh(lb), fmtSh(tb), "Mismatch"],
      ];
      if (
        (lb.pqVinCount ?? 0) +
          (lb.pqVoutCount ?? 0) +
          (tb.pqVinCount ?? 0) +
          (tb.pqVoutCount ?? 0) >
        0
      ) {
        const lPq = `${lb.pqVinCount ?? 0}/${lb.pqVoutCount ?? 0}`;
        const tPq = `${tb.pqVinCount ?? 0}/${tb.pqVoutCount ?? 0}`;
        extraBlockChecks.push(["block.pq_counts", `${hLbl}.pq`, lPq === tPq, lPq, tPq, "Mismatch"]);
      }
      if (
        (lb.ironwoodTreeSize ?? 0) +
          (tb.ironwoodTreeSize ?? 0) +
          (lb.orchardTreeSize ?? 0) +
          (tb.orchardTreeSize ?? 0) +
          (lb.saplingTreeSize ?? 0) +
          (tb.saplingTreeSize ?? 0) >
        0
      ) {
        const lM = `${lb.saplingTreeSize ?? 0}/${lb.orchardTreeSize ?? 0}/${lb.ironwoodTreeSize ?? 0}`;
        const tM = `${tb.saplingTreeSize ?? 0}/${tb.orchardTreeSize ?? 0}/${tb.ironwoodTreeSize ?? 0}`;
        extraBlockChecks.push([
          "block.tree_sizes",
          `${hLbl}.treeSizes`,
          lM === tM,
          lM,
          tM,
          "Mismatch",
        ]);
      }
      runBatch("compact_block", extraBlockChecks);
    }
  }

  const lt = legacy.treeState;
  const tt = target.treeState;
  if (lt || tt) {
    runBatch(
      "tree_state",
      !lt || !tt
        ? [
            [
              "tree.presence",
              `GetTreeState(${referenceHeight})`,
              false,
              lt ? `#${lt.height}` : "missing",
              tt ? `#${tt.height}` : "missing",
              "Missing",
            ],
          ]
        : [
            [
              "tree.block_hash",
              `GetTreeState(${tt.height}).hash`,
              lt.height === tt.height && hexEq(lt.hashHex, tt.hashHex),
              `#${lt.height} ${shortHex(lt.hashHex)}`,
              `#${tt.height} ${shortHex(tt.hashHex)}`,
              "Mismatch",
            ],
            [
              "tree.sapling_root",
              `GetTreeState(${tt.height}).saplingTree`,
              hexEq(lt.saplingTreeRoot, tt.saplingTreeRoot),
              shortHex(lt.saplingTreeRoot),
              shortHex(tt.saplingTreeRoot),
              "Diverged",
            ],
            [
              "tree.orchard_root",
              `GetTreeState(${tt.height}).orchardTree`,
              hexEq(lt.orchardTreeRoot, tt.orchardTreeRoot),
              shortHex(lt.orchardTreeRoot),
              shortHex(tt.orchardTreeRoot),
              "Diverged",
            ],
            ...(lt.ironwoodTreeRoot || tt.ironwoodTreeRoot
              ? ([
                  [
                    "tree.ironwood_root",
                    `GetTreeState(${tt.height}).ironwoodTree`,
                    hexEq(lt.ironwoodTreeRoot, tt.ironwoodTreeRoot),
                    shortHex(lt.ironwoodTreeRoot),
                    shortHex(tt.ironwoodTreeRoot),
                    "Diverged",
                  ],
                ] as const)
              : []),
          ],
    );
  }

  const lTx = legacy.unindexedTxGrpcCode;
  const tTx = target.unindexedTxGrpcCode;
  if (lTx != null || tTx != null) {
    const txSt: IndexerParityCheckStatus =
      lTx === 5 && tTx === 5 ? "pass" : tTx === 5 ? "warn" : "fail";
    add(
      "tx_probe.unindexed_grpc_code",
      "tx_probe",
      "GetTransaction",
      txSt,
      fmtGrpc(lTx),
      fmtGrpc(tTx),
      txSt === "fail" ? "Expected 5 (NOT_FOUND)" : "5 (NOT_FOUND)",
    );

    const lMsg = legacy.unindexedTxGrpcDetail;
    const tMsg = target.unindexedTxGrpcDetail;
    if (lMsg !== undefined || tMsg !== undefined) {
      const lTorOk = lTx === 5 && isTorSwiftNotFoundMessage(lMsg);
      const tTorOk = tTx === 5 && isTorSwiftNotFoundMessage(tMsg);
      const torSt: IndexerParityCheckStatus = lTorOk && tTorOk ? "pass" : tTorOk ? "warn" : "fail";
      const shortMsg = (m?: string) => (!m ? "n/a" : m.length <= 44 ? m : `${m.slice(0, 41)}...`);
      add(
        "tx_probe.tor_swift_message",
        "tx_probe",
        "GetTransaction (Tor Swift)",
        torSt,
        shortMsg(lMsg),
        shortMsg(tMsg),
        tTorOk ? "Matches TorClient.swift" : "Fails TorClient.swift text check",
      );
    }
  }

  return {
    verdict: fail > 0 ? "diverged" : lagging ? "lagging" : "ready",
    referenceHeight,
    tipDeltaBlocks,
    maxAllowedLagBlocks,
    checks,
    summary: { pass, warn, fail },
    legacy,
    target,
  };
}

const escMd = (s: string) => s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

export function formatIndexerParityMarkdown(r: IndexerParityReport): string {
  return [
    "# Z3 ZIP-307 Indexer Cutover Parity Report",
    "",
    `- Verdict: **${r.verdict.toUpperCase()}**`,
    `- Legacy: **${r.legacy.label}** (\`${r.legacy.connectivity}\`) | Target: **${r.target.label}** (\`${r.target.connectivity}\`)`,
    `- Height: **${r.referenceHeight ?? "n/a"}** | Delta: **${r.tipDeltaBlocks ?? "n/a"}** (max ${r.maxAllowedLagBlocks}) | **${r.summary.pass}P/${r.summary.warn}W/${r.summary.fail}F**`,
    "",
    "| Check | Status | Legacy | Target | Detail |",
    "| :--- | :--- | :--- | :--- | :--- |",
    ...r.checks.map(
      (c) =>
        `| ${escMd(c.label)} | \`${c.status.toUpperCase()}\` | \`${escMd(c.legacyValue)}\` | \`${escMd(c.targetValue)}\` | ${escMd(c.detail)} |`,
    ),
    "",
  ].join("\n");
}

export const formatIndexerParityJson = (r: IndexerParityReport): string =>
  `${JSON.stringify(r, null, 2)}\n`;

export function buildSampleIndexerSnapshots(preset: SampleIndexerPresetId = "synced_ready"): {
  readonly legacy: IndexerProbeSnapshot;
  readonly target: IndexerProbeSnapshot;
} {
  const h = 3_620_400;
  const blk = `00000004${"8e2f91b3".repeat(7)}`;
  const sap = `0201${"a4f8c91d".repeat(8)}`;
  const orc = `0301${"77c2d9e4".repeat(8)}`;
  const info: IndexerLightdInfoSnapshot = {
    chainName: "test",
    consensusBranchId: "37a5165b",
    blockHeight: h,
    saplingActivationHeight: 280_000,
    taddrSupport: true,
    vendor: "ECC LightWalletD",
    version: "v0.4.18",
    estimatedHeight: h,
  };
  const compactBlock: IndexerCompactBlockSnapshot = {
    height: h,
    hashHex: blk,
    txCount: 6,
    saplingOutputs: 4,
    orchardActions: 9,
  };
  const treeState: IndexerTreeStateSnapshot = {
    network: "test",
    height: h,
    hashHex: blk,
    time: 1_766_960_000,
    saplingTreeRoot: sap,
    orchardTreeRoot: orc,
  };
  const legacy: IndexerProbeSnapshot = {
    label: "lightwalletd:9067",
    connectivity: "online",
    latencyMs: 7,
    lightdInfo: info,
    referenceHeight: h,
    compactBlock,
    treeState,
    unindexedTxGrpcCode: 5,
    unindexedTxGrpcDetail: "No such mempool or main chain transaction",
  };
  const zInfo: IndexerLightdInfoSnapshot = {
    ...info,
    vendor: "ZingoLabs ZainoD",
    version: "0.6.0",
  };
  const mk = (over: Partial<IndexerProbeSnapshot>) => ({
    legacy,
    target: { ...legacy, label: "zaino:8137", latencyMs: 4, lightdInfo: zInfo, ...over },
  });

  if (preset === "tree_diverged") {
    return mk({
      treeState: { ...treeState, orchardTreeRoot: `${orc.slice(0, -4)}0000` },
      unindexedTxGrpcCode: 13,
      unindexedTxGrpcDetail: "InternalServerError: error receiving data from backing node",
    });
  }
  if (preset === "target_lagging") {
    return mk({
      connectivity: "syncing",
      latencyMs: 5,
      lightdInfo: { ...zInfo, blockHeight: h - 18 },
    });
  }
  return mk({
    compactBlock: { ...compactBlock, hashHex: blk.toUpperCase() },
    treeState: {
      ...treeState,
      hashHex: blk.toUpperCase(),
      saplingTreeRoot: sap.toUpperCase(),
      orchardTreeRoot: orc.toUpperCase(),
    },
  });
}

export const SAMPLE_LIGHTWALLETD_CONFIG = `ExecStart=/usr/local/bin/lightwalletd \\
  --grpc-bind-addr 0.0.0.0:9067 \\
  --http-bind-addr 127.0.0.1:9068 \\
  --zcash-conf-path /etc/zcash/testnet-zcash.conf \\
  --data-dir-path /var/lib/lightwalletd/db \\
  --tls-cert /etc/lightwalletd/tls/fullchain.pem \\
  --tls-key /etc/lightwalletd/tls/privkey.pem \\
  --log-file /var/log/lightwalletd/lwd.log \\
  --log-level 7 \\
  --ping-very-insecure`;

const FLAG_META: Readonly<
  Record<string, readonly [key: string, isBool: boolean, note: string, warn?: boolean]>
> = {
  "--grpc-bind-addr": ["grpc_settings.listen_address", false, "ZIP-307 gRPC bind"],
  "--http-bind-addr": [
    "json_server_settings.json_rpc_listen_address",
    false,
    "mapped to [json_server_settings]",
    true,
  ],
  "--zcash-conf-path": [
    "validator_settings.validator_cookie_path",
    false,
    "use Zebra validator_cookie_path",
    true,
  ],
  "--data-dir-path": ["storage.database.path", false, "keep Zaino database path separate", true],
  "--log-file": ["RUST_LOG", false, "Zaino logs to stdout", true],
  "--log-level": ["RUST_LOG", false, "set via RUST_LOG env"],
  "--tls-cert": ["grpc_settings.tls.cert_path", false, "TLS cert"],
  "--tls-key": ["grpc_settings.tls.key_path", false, "TLS key"],
  "--no-tls-very-insecure": ["grpc_settings.tls", true, "omits [grpc_settings.tls]", true],
  "--ping-very-insecure": ["unsupported", true, "unsupported in Zaino", true],
  "--darkside-very-insecure": ["unsupported", true, "use Z3 regtest", true],
  "--redownload": ["storage.database.path", true, "use fresh database path", true],
};

function unquote(raw: string): string {
  const t = raw.trim();
  return (t[0] === '"' || t[0] === "'") && t.at(-1) === t[0] && t.length >= 2 ? t.slice(1, -1) : t;
}

function parseLwdFlags(src: string): Array<{ flag: string; value?: string }> {
  const out: Array<{ flag: string; value?: string }> = [];
  const pushFlag = (flag: string, value: string | undefined): boolean => {
    const meta = FLAG_META[flag];
    if (!meta) return false;
    if (!meta[1] || value === undefined || (value.toLowerCase() !== "false" && value !== "0")) {
      out.push(value !== undefined ? { flag, value } : { flag });
    }
    return true;
  };
  for (const raw of src.replace(/\\\r?\n/g, " ").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line[0] === "#" || line[0] === ";") continue;
    const kv = /^([a-z][a-z0-9-]+)\s*:\s*(.+)$/i.exec(line);
    if (kv && pushFlag(`--${kv[1]!.toLowerCase()}`, unquote(kv[2]!.replace(/\s+#.*$/, "")))) {
      continue;
    }
    const toks = (
      line
        .replace(/^ExecStart\s*=\s*/i, "")
        .replace(/^-\s+/, "")
        .match(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,[\]]+/g) ?? []
    )
      .map(unquote)
      .filter(Boolean);
    for (let i = 0; i < toks.length; i += 1) {
      const tok = toks[i]!;
      if (!tok.startsWith("--")) continue;
      const eq = tok.indexOf("=");
      const flag = (eq >= 0 ? tok.slice(0, eq) : tok).toLowerCase();
      const meta = FLAG_META[flag];
      if (!meta) continue;
      const iv = eq >= 0 ? unquote(tok.slice(eq + 1)) : undefined;
      pushFlag(
        flag,
        meta[1]
          ? iv
          : (iv ?? (i + 1 < toks.length && !toks[i + 1]!.startsWith("--") ? toks[++i]! : "")),
      );
    }
  }
  return out;
}

const LOG_LEVELS = ["error", "warn", "info", "debug", "trace"] as const;
const LOG_SET = new Set<string>(LOG_LEVELS);
function mapLog(raw: string): string {
  const t = raw.trim().toLowerCase();
  if (LOG_SET.has(t)) return t;
  const n = Number(t);
  return Number.isFinite(n) ? LOG_LEVELS[Math.min(4, Math.max(0, Math.floor(n / 2)))]! : "info";
}

export function migrateLightwalletdToZainoToml(sourceText: string): ZainoConfigMigrationResult {
  const mappedFlags: MappedLightwalletdFlag[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  const addWarn = (w: string) => {
    if (!seen.has(w)) {
      seen.add(w);
      warnings.push(w);
    }
  };
  const vals: Record<string, string> = {};

  for (const item of parseLwdFlags(sourceText)) {
    const val = item.value?.trim() ?? "";
    const meta = FLAG_META[item.flag]!;
    if (val || meta[1] || (item.flag === "--log-level" && item.value !== undefined)) {
      vals[item.flag] = val;
    }
    mappedFlags.push({
      flag: item.flag,
      ...(item.value !== undefined ? { value: val } : {}),
      zainoKey: meta[0],
      note: meta[2],
    });
    if (meta[3]) addWarn(`${item.flag}: ${meta[2]}`);
  }

  const grpcAddr = vals["--grpc-bind-addr"] || "0.0.0.0:8137";
  const rpcAddr = vals["--http-bind-addr"] || null;
  const zcashConf = vals["--zcash-conf-path"] || "";
  const cacheDir = vals["--data-dir-path"]
    ? `${vals["--data-dir-path"].replace(/\/+$/, "")}-zaino`
    : "/var/lib/zaino";
  const tlsCert = vals["--tls-cert"] || null;
  const tlsKey = vals["--tls-key"] || null;
  const noTls = "--no-tls-very-insecure" in vals;
  const logLevel = vals["--log-level"] !== undefined ? mapLog(vals["--log-level"]) : "info";

  const hay = `${sourceText}\n${zcashConf}`.toLowerCase();
  const net =
    hay.includes("regtest") || hay.includes("darkside")
      ? "Regtest"
      : hay.includes("testnet") || hay.includes(":18232")
        ? "Testnet"
        : "Mainnet";
  const tlsOn = !noTls && Boolean(tlsCert && tlsKey);
  if (!noTls && Boolean(tlsCert) !== Boolean(tlsKey)) {
    addWarn("Provide both --tls-cert and --tls-key.");
  }

  const q = (s: string) => JSON.stringify(s);
  const pOff = net === "Mainnet" ? 0 : 10_000;
  const lines = [
    `# Generated zainod.toml for ZcashFoundation/z3 (RUST_LOG=${logLevel})`,
    'backend = "fetch"',
    `network = ${q(net)}`,
    "",
    "[grpc_settings]",
    `listen_address = ${q(grpcAddr)}`,
    ...(tlsOn && tlsCert && tlsKey
      ? ["", "[grpc_settings.tls]", `cert_path = ${q(tlsCert)}`, `key_path = ${q(tlsKey)}`]
      : []),
    ...(rpcAddr
      ? [
          "",
          "[json_server_settings]",
          `json_rpc_listen_address = ${q(rpcAddr)}`,
          'cookie_dir = "/tmp/zaino"',
        ]
      : []),
    "",
    "[validator_settings]",
    `validator_grpc_listen_address = ${q(`zebra:${8230 + pOff}`)}`,
    `validator_jsonrpc_listen_address = ${q(`zebra:${8232 + pOff}`)}`,
    'validator_cookie_path = "/var/run/auth/.cookie"',
    "",
    "[storage.database]",
    `path = ${q(cacheDir)}`,
  ];
  return { zainoToml: `${lines.join("\n")}\n`, mappedFlags, warnings };
}
