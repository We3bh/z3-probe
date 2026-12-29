/**
 * OpenRPC (`rpc.discover`) parser and catalog diff engine for Zebra and Zallet.
 *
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

const DISALLOWED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const EXPECTED_LIVE_STATUSES = new Set<UpstreamDisposition>(["Done", "Partial", "Stub"]);

// Legacy RPCs owned primarily by Zebra in the static catalog that Zallet also serves directly.
const ZALLET_SHARED_METHODS = new Set([
  "getrawtransaction",
  "validateaddress",
  "z_converttex",
  "z_listunifiedreceivers",
]);

const MAX_METHODS = 2_048;
const MAX_PARAMS_PER_METHOD = 64;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveLocalRef(
  node: unknown,
  components: Record<string, unknown> | undefined,
  bucket: "methods" | "contentDescriptors" | "schemas",
  maxDepth = MAX_OPENRPC_REF_DEPTH,
  visited = new Set<string>(),
): Record<string, unknown> | null {
  let current: unknown = node;

  for (let depth = 0; depth <= maxDepth; depth += 1) {
    if (!isRecord(current)) return null;
    const rawRef = current["$ref"];
    if (typeof rawRef !== "string") {
      return current;
    }

    const ref = rawRef.trim();
    if (depth >= maxDepth || visited.has(ref) || !components) {
      return null;
    }
    visited.add(ref);

    const prefix = `#/components/${bucket}/`;
    if (!ref.startsWith(prefix)) return null;
    const key = ref.slice(prefix.length).trim();
    if (!key || DISALLOWED_KEYS.has(key)) return null;

    const table = components[bucket];
    if (!isRecord(table) || !Object.hasOwn(table, key)) return null;
    current = table[key];
  }

  return null;
}

function extractSchemaType(
  rawSchema: unknown,
  components: Record<string, unknown> | undefined,
  visited = new Set<string>(),
  remainingDepth = MAX_OPENRPC_REF_DEPTH,
): string | undefined {
  if (remainingDepth < 0) return undefined;
  const schema = resolveLocalRef(rawSchema, components, "schemas", remainingDepth, visited);
  if (!schema) return undefined;

  const rawType = schema["type"];
  if (typeof rawType === "string" && rawType.trim().length > 0) {
    return rawType.trim();
  }
  if (Array.isArray(rawType)) {
    const parts = rawType
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim());
    if (parts.length > 0) return parts.join("|");
  }
  if (Array.isArray(schema["oneOf"]) || Array.isArray(schema["anyOf"])) {
    return "union";
  }
  if (Array.isArray(schema["allOf"]) && schema["allOf"].length > 0 && remainingDepth > 0) {
    return extractSchemaType(schema["allOf"][0], components, visited, remainingDepth - 1);
  }
  return undefined;
}

function extractParamSummary(
  rawParam: unknown,
  index: number,
  components: Record<string, unknown> | undefined,
): OpenRpcParamSummary | null {
  const desc = resolveLocalRef(rawParam, components, "contentDescriptors");
  if (!desc) return null;

  const rawName = typeof desc["name"] === "string" ? desc["name"].trim() : `arg${index}`;
  if (!rawName || DISALLOWED_KEYS.has(rawName)) return null;

  const schemaType = extractSchemaType(desc["schema"], components);
  return {
    name: rawName,
    required: desc["required"] === true,
    ...(schemaType ? { schemaType } : {}),
  };
}

function unwrapJsonRpcEnvelope(input: unknown): Record<string, unknown> {
  let parsed = input;
  if (typeof parsed === "string") {
    const trimmed = parsed.trim();
    if (!trimmed) {
      throw new Error("Empty OpenRPC payload");
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error("Malformed JSON in OpenRPC payload");
    }
  }

  if (!isRecord(parsed)) {
    throw new Error("Invalid OpenRPC document: root payload must be a JSON object");
  }

  if (isRecord(parsed["error"])) {
    const errObj = parsed["error"];
    const code = typeof errObj["code"] === "number" ? errObj["code"] : "unknown";
    const msg = typeof errObj["message"] === "string" ? errObj["message"] : "RPC error";
    throw new Error(`JSON-RPC error ${code}: ${msg}`);
  }

  if (isRecord(parsed["result"]) && Array.isArray(parsed["result"]["methods"])) {
    return parsed["result"];
  }

  return parsed;
}

export function parseOpenRpcDocument(rawInput: unknown): ParsedOpenRpcDocument {
  const doc = unwrapJsonRpcEnvelope(rawInput);
  const rawMethods = doc["methods"];
  if (!Array.isArray(rawMethods)) {
    throw new Error("Invalid OpenRPC document: missing 'methods' array");
  }

  const openrpcVersion =
    typeof doc["openrpc"] === "string" && doc["openrpc"].trim().length > 0
      ? doc["openrpc"].trim()
      : "unknown";
  const info = isRecord(doc["info"]) ? doc["info"] : undefined;
  const title =
    info && typeof info["title"] === "string" && info["title"].trim().length > 0
      ? info["title"].trim()
      : "OpenRPC Endpoint";
  const daemonVersion =
    info && typeof info["version"] === "string" && info["version"].trim().length > 0
      ? info["version"].trim()
      : "unknown";
  const components = isRecord(doc["components"]) ? doc["components"] : undefined;

  const seenNames = new Set<string>();
  const methods: OpenRpcLiveMethod[] = [];
  const limit = Math.min(rawMethods.length, MAX_METHODS);

  for (let i = 0; i < limit; i += 1) {
    const resolved = resolveLocalRef(rawMethods[i], components, "methods");
    if (!resolved) continue;

    const rawName = typeof resolved["name"] === "string" ? resolved["name"].trim() : "";
    if (!rawName || DISALLOWED_KEYS.has(rawName) || seenNames.has(rawName)) continue;
    seenNames.add(rawName);

    const rawParams = Array.isArray(resolved["params"]) ? resolved["params"] : [];
    const params: OpenRpcParamSummary[] = [];
    const paramLimit = Math.min(rawParams.length, MAX_PARAMS_PER_METHOD);
    for (let p = 0; p < paramLimit; p += 1) {
      const summary = extractParamSummary(rawParams[p], p, components);
      if (summary) params.push(summary);
    }

    const rawSummary =
      typeof resolved["summary"] === "string" && resolved["summary"].trim().length > 0
        ? resolved["summary"].trim()
        : typeof resolved["description"] === "string" && resolved["description"].trim().length > 0
          ? resolved["description"].trim()
          : undefined;

    const ps = resolved["paramStructure"];
    const paramStructure =
      ps === "by-position" || ps === "by-name" || ps === "either" ? ps : undefined;

    const resultDesc = resolveLocalRef(resolved["result"], components, "contentDescriptors");
    const resultType = resultDesc ? extractSchemaType(resultDesc["schema"], components) : undefined;
    const requiredParamCount = params.reduce((acc, item) => acc + (item.required ? 1 : 0), 0);

    methods.push({
      name: rawName,
      ...(rawSummary ? { summary: rawSummary } : {}),
      ...(resolved["deprecated"] === true ? { deprecated: true } : {}),
      ...(paramStructure ? { paramStructure } : {}),
      paramCount: params.length,
      requiredParamCount,
      paramNames: params.map((item) => item.name),
      params,
      ...(resultType ? { resultType } : {}),
    });
  }

  return {
    openrpcVersion,
    title,
    daemonVersion,
    methods,
  };
}

export function formatParamSignature(method: {
  readonly paramNames: readonly string[];
  readonly params?: readonly OpenRpcParamSummary[];
}): string {
  if (method.params && method.params.length > 0) {
    const args = method.params.map((p) => (p.required ? p.name : `${p.name}?`));
    return `(${args.join(", ")})`;
  }
  if (method.paramNames.length === 0) return "()";
  return `(${method.paramNames.join(", ")})`;
}

export function detectOpenRpcTargetService(
  doc: ParsedOpenRpcDocument,
  fallback: OpenRpcTargetService = "zebra",
): OpenRpcTargetService {
  const titleLower = doc.title.toLowerCase();
  if (titleLower.includes("zallet")) return "zallet";
  if (titleLower.includes("zebra")) return "zebra";

  const names = new Set(doc.methods.map((m) => m.name));
  if (names.has("getwalletstatus") || names.has("pczt_create") || names.has("z_listaccounts")) {
    return "zallet";
  }
  if (names.has("getblockchaininfo") || names.has("getbestblockheightandhash")) {
    return "zebra";
  }
  return fallback;
}

export function diffOpenRpcAgainstCatalog(
  rawDocument: unknown,
  service: OpenRpcTargetService,
  options?: {
    readonly catalog?: readonly Z3CatalogEntry[];
    readonly nowIso?: string;
  },
): OpenRpcDiffReport {
  const parsed = parseOpenRpcDocument(rawDocument);
  const catalog = options?.catalog ?? Z3_FULL_CATALOG;
  const generatedAtIso = options?.nowIso ?? new Date().toISOString();

  const ownedByMethod = new Map<string, Z3CatalogEntry>();
  const sharedByMethod = new Map<string, Z3CatalogEntry>();
  const retiredByMethod = new Map<string, Z3CatalogEntry>();
  const expectedLiveEntries: Z3CatalogEntry[] = [];

  for (const entry of catalog) {
    if (entry.origin === "integration") continue;
    if (entry.upstreamOwner === service) {
      ownedByMethod.set(entry.method, entry);
      if (EXPECTED_LIVE_STATUSES.has(entry.upstreamStatus)) {
        expectedLiveEntries.push(entry);
      }
    } else if (
      service === "zallet" &&
      entry.upstreamOwner === "zebra" &&
      ZALLET_SHARED_METHODS.has(entry.method)
    ) {
      sharedByMethod.set(entry.method, entry);
    } else if (entry.upstreamOwner === "none" || entry.upstreamOwner === "zaino") {
      retiredByMethod.set(entry.method, entry);
    }
  }

  const matched: OpenRpcCatalogDiffItem[] = [];
  const plannedNowLive: OpenRpcCatalogDiffItem[] = [];
  const undocumentedLive: OpenRpcUndocumentedItem[] = [];
  const liveMethodNames = new Set<string>();

  for (const live of parsed.methods) {
    liveMethodNames.add(live.name);
    const catalogEntry =
      ownedByMethod.get(live.name) ??
      sharedByMethod.get(live.name) ??
      retiredByMethod.get(live.name);

    if (!catalogEntry) {
      undocumentedLive.push({
        category: "undocumented_live",
        method: live.name,
        paramCount: live.paramCount,
        requiredParamCount: live.requiredParamCount,
        paramNames: live.paramNames,
        params: live.params,
        ...(live.summary ? { liveSummary: live.summary } : {}),
        ...(live.deprecated ? { deprecated: true } : {}),
      });
      continue;
    }

    const category = EXPECTED_LIVE_STATUSES.has(catalogEntry.upstreamStatus)
      ? "matched"
      : "planned_now_live";
    const item: OpenRpcCatalogDiffItem = {
      category,
      method: live.name,
      catalogId: catalogEntry.id,
      catalogStatus: catalogEntry.upstreamStatus,
      migrationStatus: catalogEntry.status,
      sinceVersion: catalogEntry.sinceVersion,
      isPartial: catalogEntry.isPartial,
      ...(catalogEntry.fieldDiffWarning ? { fieldDiffWarning: catalogEntry.fieldDiffWarning } : {}),
      catalogSummary: catalogEntry.summary,
      paramCount: live.paramCount,
      requiredParamCount: live.requiredParamCount,
      paramNames: live.paramNames,
      params: live.params,
      ...(live.summary ? { liveSummary: live.summary } : {}),
      ...(live.deprecated ? { deprecated: true } : {}),
    };

    if (category === "matched") {
      matched.push(item);
    } else {
      plannedNowLive.push(item);
    }
  }

  const missingOnLive: OpenRpcMissingItem[] = [];
  for (const expected of expectedLiveEntries) {
    if (liveMethodNames.has(expected.method)) continue;
    missingOnLive.push({
      category: "missing_on_live",
      method: expected.method,
      catalogId: expected.id,
      catalogStatus: expected.upstreamStatus,
      migrationStatus: expected.status,
      sinceVersion: expected.sinceVersion,
      isPartial: expected.isPartial,
      catalogSummary: expected.summary,
    });
  }

  return {
    service,
    openrpcVersion: parsed.openrpcVersion,
    daemonTitle: parsed.title,
    daemonVersion: parsed.daemonVersion,
    generatedAtIso,
    liveMethodCount: parsed.methods.length,
    catalogExpectedLiveCount: expectedLiveEntries.length,
    counts: {
      matched: matched.length,
      planned_now_live: plannedNowLive.length,
      undocumented_live: undocumentedLive.length,
      missing_on_live: missingOnLive.length,
    },
    matched,
    planned_now_live: plannedNowLive,
    undocumented_live: undocumentedLive,
    missing_on_live: missingOnLive,
  };
}

function escapeMdCell(text: string): string {
  return text
    .replace(/\r?\n+/g, " ")
    .replace(/\|/g, "\\|")
    .trim();
}

export function formatOpenRpcDiffMarkdown(report: OpenRpcDiffReport): string {
  const serviceLabel = report.service === "zebra" ? "Zebra" : "Zallet";
  const lines: string[] = [
    `# Z3 Live OpenRPC Schema Diff (\`rpc.discover\`): ${serviceLabel}`,
    "",
    `- Daemon: **${escapeMdCell(report.daemonTitle)}** (\`${escapeMdCell(report.daemonVersion)}\`, OpenRPC \`${escapeMdCell(report.openrpcVersion)}\`)`,
    `- Live methods discovered: **${report.liveMethodCount}** (static catalog baseline: **${report.catalogExpectedLiveCount}** expected live)`,
    `- Matched baseline RPCs: **${report.counts.matched}**`,
    `- Planned / Deferred -> Now Live: **${report.counts.planned_now_live}**`,
    `- Undocumented on Live: **${report.counts.undocumented_live}**`,
    `- Missing on Live (feature-gated / older build): **${report.counts.missing_on_live}**`,
  ];

  if (report.planned_now_live.length > 0) {
    lines.push(
      "",
      "## Planned / Deferred Catalog RPCs Now Live",
      "",
      "| Method & Params | Prior Catalog Status | Notes |",
      "| :--- | :--- | :--- |",
      ...report.planned_now_live.map(
        (item) =>
          `| \`${item.method}${formatParamSignature(item)}\` | \`${item.catalogStatus}\` | ${escapeMdCell(item.liveSummary ?? item.catalogSummary)} |`,
      ),
    );
  }

  if (report.undocumented_live.length > 0) {
    lines.push(
      "",
      "## Undocumented Live RPCs (Not Yet in Static Catalog)",
      "",
      "| Method & Params | Required / Total Params | Live Summary |",
      "| :--- | :--- | :--- |",
      ...report.undocumented_live.map(
        (item) =>
          `| \`${item.method}${formatParamSignature(item)}\` | ${item.requiredParamCount} / ${item.paramCount} | ${escapeMdCell(item.liveSummary ?? "Exposed by live rpc.discover.")} |`,
      ),
    );
  }

  if (report.missing_on_live.length > 0) {
    lines.push(
      "",
      "## Expected Catalog RPCs Absent on Live Daemon",
      "",
      "| Method | Catalog Status | Baseline Notes |",
      "| :--- | :--- | :--- |",
      ...report.missing_on_live.map(
        (item) =>
          `| \`${item.method}\` | \`${item.catalogStatus}\` | ${escapeMdCell(item.catalogSummary)} |`,
      ),
    );
  }

  if (report.matched.length > 0) {
    lines.push(
      "",
      "## Matched Live RPCs",
      "",
      "| Method & Params | Catalog Status | Partial Field Diff |",
      "| :--- | :--- | :--- |",
      ...report.matched.map(
        (item) =>
          `| \`${item.method}${formatParamSignature(item)}\` | \`${item.catalogStatus}\` | ${item.isPartial ? "Yes" : "No"} |`,
      ),
    );
  }

  return lines.join("\n");
}

export function formatOpenRpcDiffJson(report: OpenRpcDiffReport): string {
  return JSON.stringify(report, null, 2);
}

const SAMPLE_METHOD_PARAMS: Readonly<
  Record<string, ReadonlyArray<readonly [name: string, required: boolean, type: string]>>
> = {
  getblock: [
    ["blockhash_or_height", true, "string"],
    ["verbosity", false, "integer"],
  ],
  getblockhash: [["height", true, "integer"]],
  getrawtransaction: [
    ["txid", true, "string"],
    ["verbose", false, "integer"],
    ["blockhash", false, "string"],
  ],
  z_getbalanceforaccount: [
    ["account", true, "string"],
    ["minconf", false, "integer"],
  ],
  z_sendfromaccount: [
    ["account_uuid", true, "string"],
    ["amounts", true, "array"],
    ["minconf", false, "integer"],
    ["fee", false, "null"],
    ["privacy_policy", false, "string"],
  ],
  pczt_create: [
    ["recipients", true, "array"],
    ["minconf", false, "integer"],
    ["privacy_policy", false, "string"],
  ],
};

const REGTEST_GATED_SAMPLE_OMISSIONS = new Set([
  "stop",
  "generate",
  "generatetoaddress",
  "addnode",
  "invalidateblock",
]);

export function buildSampleOpenRpcDocument(service: OpenRpcTargetService): Record<string, unknown> {
  const methods: Array<Record<string, unknown>> = [];

  for (const entry of Z3_FULL_CATALOG) {
    if (entry.origin === "integration" || entry.upstreamOwner !== service) continue;
    if (!EXPECTED_LIVE_STATUSES.has(entry.upstreamStatus)) continue;
    if (service === "zebra" && REGTEST_GATED_SAMPLE_OMISSIONS.has(entry.method)) continue;

    const paramSpec = SAMPLE_METHOD_PARAMS[entry.method] ?? [];
    methods.push({
      name: entry.method,
      summary: entry.summary,
      params: paramSpec.map(([name, required, type]) => ({
        name,
        required,
        schema: { type },
      })),
    });
  }

  if (service === "zebra") {
    methods.push(
      {
        name: "getchaintips",
        summary: "Returns known chain branch tips and active fork status.",
        params: [],
      },
      {
        name: "getnu8deploymentinfo",
        summary: "Experimental post-NU8 Testnet activation window summary.",
        params: [],
      },
    );
  } else {
    methods.push(
      {
        name: "listtransactions",
        summary: "Lists recent wallet transactions across accounts.",
        params: [
          { name: "account", required: false, schema: { type: "string" } },
          { name: "count", required: false, schema: { type: "integer" } },
        ],
      },
      {
        name: "pczt_RedactForSigner",
        summary: "Experimental PCZT role-redaction helper.",
        params: [{ name: "pczt_hex", required: true, schema: { type: "string" } }],
      },
    );
  }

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
