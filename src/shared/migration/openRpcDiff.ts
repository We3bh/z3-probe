/**
 * OpenRPC (`rpc.discover`) parser and catalog diff engine for Zebra and Zallet.
 * Browser-safe: zero Node.js runtime imports and zero external URLs.
 * Dual-licensed under MIT OR Apache-2.0.
 */
import {
  type UpstreamDisposition,
  Z3_FULL_CATALOG,
  type Z3CatalogEntry,
} from "../catalog/z3RpcCatalog.ts";
import type { MigrationRuleStatus } from "../contracts.ts";

export type OpenRpcTargetService = "zebra" | "zallet";
export type OpenRpcDiffCategory =
  "matched" | "planned_now_live" | "undocumented_live" | "missing_on_live";

export interface OpenRpcParamSummary {
  readonly name: string;
  readonly required: boolean;
  readonly schemaType?: string;
}

export interface OpenRpcLiveMethod {
  readonly name: string;
  readonly summary?: string;
  readonly deprecated?: boolean;
  readonly paramStructure?: "by-position" | "by-name" | "either";
  readonly paramCount: number;
  readonly requiredParamCount: number;
  readonly paramNames: readonly string[];
  readonly params: readonly OpenRpcParamSummary[];
  readonly resultType?: string;
}

export interface ParsedOpenRpcDocument {
  readonly openrpcVersion: string;
  readonly title: string;
  readonly daemonVersion: string;
  readonly methods: readonly OpenRpcLiveMethod[];
}

export interface OpenRpcCatalogDiffItem {
  readonly category: "matched" | "planned_now_live";
  readonly method: string;
  readonly catalogId: string;
  readonly catalogStatus: UpstreamDisposition;
  readonly migrationStatus: MigrationRuleStatus;
  readonly sinceVersion: string;
  readonly isPartial: boolean;
  readonly fieldDiffWarning?: string;
  readonly catalogSummary: string;
  readonly paramCount: number;
  readonly requiredParamCount: number;
  readonly paramNames: readonly string[];
  readonly params: readonly OpenRpcParamSummary[];
  readonly liveSummary?: string;
  readonly deprecated?: boolean;
}

export interface OpenRpcUndocumentedItem {
  readonly category: "undocumented_live";
  readonly method: string;
  readonly paramCount: number;
  readonly requiredParamCount: number;
  readonly paramNames: readonly string[];
  readonly params: readonly OpenRpcParamSummary[];
  readonly liveSummary?: string;
  readonly deprecated?: boolean;
}

export interface OpenRpcMissingItem {
  readonly category: "missing_on_live";
  readonly method: string;
  readonly catalogId: string;
  readonly catalogStatus: UpstreamDisposition;
  readonly migrationStatus: MigrationRuleStatus;
  readonly sinceVersion: string;
  readonly isPartial: boolean;
  readonly catalogSummary: string;
}

export interface OpenRpcDiffCounts {
  readonly matched: number;
  readonly planned_now_live: number;
  readonly undocumented_live: number;
  readonly missing_on_live: number;
}

export interface OpenRpcDiffReport {
  readonly service: OpenRpcTargetService;
  readonly openrpcVersion: string;
  readonly daemonTitle: string;
  readonly daemonVersion: string;
  readonly generatedAtIso: string;
  readonly liveMethodCount: number;
  readonly catalogExpectedLiveCount: number;
  readonly counts: OpenRpcDiffCounts;
  readonly matched: readonly OpenRpcCatalogDiffItem[];
  readonly planned_now_live: readonly OpenRpcCatalogDiffItem[];
  readonly undocumented_live: readonly OpenRpcUndocumentedItem[];
  readonly missing_on_live: readonly OpenRpcMissingItem[];
}

export const MAX_OPENRPC_REF_DEPTH = 8;

const BAD_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const LIVE_SET = new Set<UpstreamDisposition>(["Done", "Partial", "Stub"]);
const ZALLET_SHARED = new Set([
  "getrawtransaction",
  "validateaddress",
  "z_converttex",
  "z_listunifiedreceivers",
]);

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const nonEmpty = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;

function resolveRef(
  node: unknown,
  components: Record<string, unknown> | undefined,
  bucket: "methods" | "contentDescriptors" | "schemas",
  maxDepth = MAX_OPENRPC_REF_DEPTH,
  visited = new Set<string>(),
): Record<string, unknown> | null {
  let cur: unknown = node;
  const pfx = `#/components/${bucket}/`;
  for (let d = 0; d <= maxDepth; d += 1) {
    if (!isObj(cur)) return null;
    const rawRef = cur.$ref;
    if (typeof rawRef !== "string") return cur;
    const ref = rawRef.trim();
    if (d >= maxDepth || visited.has(ref) || !components || !ref.startsWith(pfx)) return null;
    visited.add(ref);
    const key = ref.slice(pfx.length).trim();
    const tbl = components[bucket];
    if (!key || BAD_KEYS.has(key) || !isObj(tbl) || !Object.hasOwn(tbl, key)) return null;
    cur = tbl[key];
  }
  return null;
}

function extractType(
  rawSchema: unknown,
  components: Record<string, unknown> | undefined,
  visited = new Set<string>(),
  rem = MAX_OPENRPC_REF_DEPTH,
): string | undefined {
  if (rem < 0) return undefined;
  const s = resolveRef(rawSchema, components, "schemas", rem, visited);
  if (!s) return undefined;
  const t = nonEmpty(s.type);
  if (t) return t;
  if (Array.isArray(s.type)) {
    const parts = s.type.map(nonEmpty).filter((x): x is string => Boolean(x));
    if (parts.length) return parts.join("|");
  }
  if (Array.isArray(s.oneOf) || Array.isArray(s.anyOf)) return "union";
  return Array.isArray(s.allOf) && s.allOf.length > 0 && rem > 0
    ? extractType(s.allOf[0], components, visited, rem - 1)
    : undefined;
}

function unwrapEnvelope(input: unknown): Record<string, unknown> {
  let parsed = input;
  if (typeof parsed === "string") {
    const t = parsed.trim();
    if (!t) throw new Error("Empty OpenRPC payload");
    try {
      parsed = JSON.parse(t);
    } catch {
      throw new Error("Malformed JSON in OpenRPC payload");
    }
  }
  if (!isObj(parsed)) throw new Error("Invalid OpenRPC document: root must be an object");
  if (isObj(parsed.error)) {
    throw new Error(
      `JSON-RPC error ${typeof parsed.error.code === "number" ? parsed.error.code : "unknown"}: ${typeof parsed.error.message === "string" ? parsed.error.message : "RPC error"}`,
    );
  }
  return isObj(parsed.result) && Array.isArray(parsed.result.methods) ? parsed.result : parsed;
}

export function parseOpenRpcDocument(rawInput: unknown): ParsedOpenRpcDocument {
  const doc = unwrapEnvelope(rawInput);
  if (!Array.isArray(doc.methods)) {
    throw new Error("Invalid OpenRPC document: missing 'methods' array");
  }
  const info = isObj(doc.info) ? doc.info : undefined;
  const components = isObj(doc.components) ? doc.components : undefined;
  const seen = new Set<string>();
  const methods: OpenRpcLiveMethod[] = [];
  const lim = Math.min(doc.methods.length, 2048);

  for (let i = 0; i < lim; i += 1) {
    const res = resolveRef(doc.methods[i], components, "methods");
    const name = res ? nonEmpty(res.name) : undefined;
    if (!res || !name || BAD_KEYS.has(name) || seen.has(name)) continue;
    seen.add(name);

    const rawParams = Array.isArray(res.params) ? res.params : [];
    const params: OpenRpcParamSummary[] = [];
    for (let p = 0; p < Math.min(rawParams.length, 64); p += 1) {
      const desc = resolveRef(rawParams[p], components, "contentDescriptors");
      if (!desc) continue;
      const pName = typeof desc.name === "string" ? desc.name.trim() : `arg${p}`;
      if (!pName || BAD_KEYS.has(pName)) continue;
      const schemaType = extractType(desc.schema, components);
      params.push({
        name: pName,
        required: desc.required === true,
        ...(schemaType ? { schemaType } : {}),
      });
    }

    const summary = nonEmpty(res.summary) ?? nonEmpty(res.description);
    const ps = res.paramStructure;
    const resDesc = resolveRef(res.result, components, "contentDescriptors");
    const resultType = resDesc ? extractType(resDesc.schema, components) : undefined;

    methods.push({
      name,
      ...(summary ? { summary } : {}),
      ...(res.deprecated === true ? { deprecated: true } : {}),
      ...(ps === "by-position" || ps === "by-name" || ps === "either"
        ? { paramStructure: ps }
        : {}),
      paramCount: params.length,
      requiredParamCount: params.reduce((a, x) => a + (x.required ? 1 : 0), 0),
      paramNames: params.map((x) => x.name),
      params,
      ...(resultType ? { resultType } : {}),
    });
  }

  return {
    openrpcVersion: nonEmpty(doc.openrpc) ?? "unknown",
    title: (info && nonEmpty(info.title)) ?? "OpenRPC Endpoint",
    daemonVersion: (info && nonEmpty(info.version)) ?? "unknown",
    methods,
  };
}

export function formatParamSignature(m: {
  readonly paramNames: readonly string[];
  readonly params?: readonly OpenRpcParamSummary[];
}): string {
  return m.params?.length
    ? `(${m.params.map((p) => (p.required ? p.name : `${p.name}?`)).join(", ")})`
    : `(${m.paramNames.join(", ")})`;
}

export function detectOpenRpcTargetService(
  doc: ParsedOpenRpcDocument,
  fallback: OpenRpcTargetService = "zebra",
): OpenRpcTargetService {
  const tl = doc.title.toLowerCase();
  if (tl.includes("zallet")) return "zallet";
  if (tl.includes("zebra")) return "zebra";
  const names = new Set(doc.methods.map((m) => m.name));
  if (names.has("getwalletstatus") || names.has("pczt_create") || names.has("z_listaccounts")) {
    return "zallet";
  }
  return names.has("getblockchaininfo") || names.has("getbestblockheightandhash")
    ? "zebra"
    : fallback;
}

export function diffOpenRpcAgainstCatalog(
  rawDocument: unknown,
  service: OpenRpcTargetService,
  options?: { readonly catalog?: readonly Z3CatalogEntry[]; readonly nowIso?: string },
): OpenRpcDiffReport {
  const parsed = parseOpenRpcDocument(rawDocument);
  const catalog = options?.catalog ?? Z3_FULL_CATALOG;
  const generatedAtIso = options?.nowIso ?? new Date().toISOString();

  const owned = new Map<string, Z3CatalogEntry>();
  const shared = new Map<string, Z3CatalogEntry>();
  const retired = new Map<string, Z3CatalogEntry>();
  const expectedLive: Z3CatalogEntry[] = [];

  for (const e of catalog) {
    if (e.origin === "integration") continue;
    if (e.upstreamOwner === service) {
      owned.set(e.method, e);
      if (LIVE_SET.has(e.upstreamStatus)) expectedLive.push(e);
    } else if (service === "zallet" && e.upstreamOwner === "zebra" && ZALLET_SHARED.has(e.method)) {
      shared.set(e.method, e);
    } else if (e.upstreamOwner === "none" || e.upstreamOwner === "zaino") {
      retired.set(e.method, e);
    }
  }

  const matched: OpenRpcCatalogDiffItem[] = [];
  const planned_now_live: OpenRpcCatalogDiffItem[] = [];
  const undocumented_live: OpenRpcUndocumentedItem[] = [];
  const liveSet = new Set<string>();

  const baseCat = (e: Z3CatalogEntry) => ({
    method: e.method,
    catalogId: e.id,
    catalogStatus: e.upstreamStatus,
    migrationStatus: e.status,
    sinceVersion: e.sinceVersion,
    isPartial: e.isPartial,
    catalogSummary: e.summary,
  });
  const baseLive = (l: OpenRpcLiveMethod) => ({
    method: l.name,
    paramCount: l.paramCount,
    requiredParamCount: l.requiredParamCount,
    paramNames: l.paramNames,
    params: l.params,
    ...(l.summary ? { liveSummary: l.summary } : {}),
    ...(l.deprecated ? { deprecated: true } : {}),
  });

  for (const live of parsed.methods) {
    liveSet.add(live.name);
    const ce = owned.get(live.name) ?? shared.get(live.name) ?? retired.get(live.name);
    if (!ce) {
      undocumented_live.push({ category: "undocumented_live", ...baseLive(live) });
      continue;
    }
    const category = LIVE_SET.has(ce.upstreamStatus) ? "matched" : "planned_now_live";
    const item: OpenRpcCatalogDiffItem = {
      category,
      ...baseCat(ce),
      ...(ce.fieldDiffWarning ? { fieldDiffWarning: ce.fieldDiffWarning } : {}),
      ...baseLive(live),
    };
    (category === "matched" ? matched : planned_now_live).push(item);
  }

  const missing_on_live: OpenRpcMissingItem[] = expectedLive
    .filter((e) => !liveSet.has(e.method))
    .map((e) => ({ category: "missing_on_live", ...baseCat(e) }));

  return {
    service,
    openrpcVersion: parsed.openrpcVersion,
    daemonTitle: parsed.title,
    daemonVersion: parsed.daemonVersion,
    generatedAtIso,
    liveMethodCount: parsed.methods.length,
    catalogExpectedLiveCount: expectedLive.length,
    counts: {
      matched: matched.length,
      planned_now_live: planned_now_live.length,
      undocumented_live: undocumented_live.length,
      missing_on_live: missing_on_live.length,
    },
    matched,
    planned_now_live,
    undocumented_live,
    missing_on_live,
  };
}

const esc = (s: string) =>
  s
    .replace(/\r?\n+/g, " ")
    .replace(/\|/g, "\\|")
    .trim();

export function formatOpenRpcDiffMarkdown(r: OpenRpcDiffReport): string {
  const lines = [
    `# Z3 Live OpenRPC Schema Diff (\`rpc.discover\`): ${r.service === "zebra" ? "Zebra" : "Zallet"}`,
    "",
    `- Daemon: **${esc(r.daemonTitle)}** (\`${esc(r.daemonVersion)}\`, OpenRPC \`${esc(r.openrpcVersion)}\`)`,
    `- Methods: **${r.liveMethodCount}**/${r.catalogExpectedLiveCount} (${r.counts.matched} matched, ${r.counts.planned_now_live} planned->live, ${r.counts.undocumented_live} undocumented, ${r.counts.missing_on_live} missing)`,
  ];
  const sections: Array<readonly [string, string, string[]]> = [
    [
      "Planned Now Live",
      "| Method | Status | Notes |",
      r.planned_now_live.map(
        (i) =>
          `| \`${i.method}${formatParamSignature(i)}\` | \`${i.catalogStatus}\` | ${esc(i.liveSummary ?? i.catalogSummary)} |`,
      ),
    ],
    [
      "Undocumented Live",
      "| Method | Params | Summary |",
      r.undocumented_live.map(
        (i) =>
          `| \`${i.method}${formatParamSignature(i)}\` | ${i.requiredParamCount}/${i.paramCount} | ${esc(i.liveSummary ?? "rpc.discover")} |`,
      ),
    ],
    [
      "Missing on Live",
      "| Method | Status | Notes |",
      r.missing_on_live.map(
        (i) => `| \`${i.method}\` | \`${i.catalogStatus}\` | ${esc(i.catalogSummary)} |`,
      ),
    ],
    [
      "Matched Live",
      "| Method | Status | Partial |",
      r.matched.map(
        (i) =>
          `| \`${i.method}${formatParamSignature(i)}\` | \`${i.catalogStatus}\` | ${i.isPartial ? "Yes" : "No"} |`,
      ),
    ],
  ];
  for (const [title, hdr, rows] of sections) {
    if (rows.length) lines.push("", `## ${title}`, "", hdr, "| :--- | :--- | :--- |", ...rows);
  }
  return lines.join("\n");
}

export const formatOpenRpcDiffJson = (r: OpenRpcDiffReport): string => JSON.stringify(r, null, 2);

const OMIT_ZEBRA = new Set(["stop", "generate", "generatetoaddress", "addnode", "invalidateblock"]);

export function buildSampleOpenRpcDocument(service: OpenRpcTargetService): Record<string, unknown> {
  const methods: Array<Record<string, unknown>> = [];
  for (const e of Z3_FULL_CATALOG) {
    if (e.origin === "integration" || e.upstreamOwner !== service) continue;
    if (!LIVE_SET.has(e.upstreamStatus) || (service === "zebra" && OMIT_ZEBRA.has(e.method))) {
      continue;
    }
    methods.push({
      name: e.method,
      summary: e.summary,
      params:
        e.method === "getblock"
          ? [
              { name: "blockhash", required: true, schema: { type: "string" } },
              { name: "verbosity", required: false, schema: { type: "integer" } },
            ]
          : [],
    });
  }
  methods.push(
    ...(service === "zebra"
      ? [
          { name: "getchaintips", summary: "Chain tips.", params: [] },
          { name: "getnu8deploymentinfo", summary: "Post-NU8 status.", params: [] },
        ]
      : [
          { name: "listtransactions", summary: "Account transactions.", params: [] },
          { name: "pczt_RedactForSigner", summary: "PCZT redaction.", params: [] },
        ]),
  );
  return {
    jsonrpc: "2.0",
    id: "z3-probe",
    result: {
      openrpc: "1.2.6",
      info: {
        title: service === "zebra" ? "Zebra JSON-RPC (Testnet Sample)" : "Zallet JSON-RPC (Sample)",
        version: service === "zebra" ? "7.1.0-testnet" : "0.1.0-beta.4",
      },
      methods,
    },
  };
}
