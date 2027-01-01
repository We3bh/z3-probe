import { readFile } from "node:fs/promises";
import {
  type AllowedZebraMethod,
  assertReadOnlyMethod,
  type DaemonConnectivity,
  READ_ONLY_ZEBRA_METHODS,
  type ValuePoolSummary,
  type ZebraNodeStatus,
} from "../../shared/contracts.ts";
import { detectValidatorClient, evaluateNodeEosStatus } from "../../shared/eosSchedule.ts";
import {
  cancelResponseBody,
  MAX_METRICS_RESPONSE_BYTES,
  MAX_RPC_RESPONSE_BYTES,
  parseJsonRpcResponse,
  readResponseTextBounded,
  sanitizeClientError,
  summarizeHttpErrorBody,
} from "./httpResponse.ts";

export interface ZebraClientConfig {
  rpcUrl: string;
  metricsUrl?: string;
  healthUrl?: string;
  cookiePath?: string;
  rpcUser?: string;
  rpcPassword?: string;
  timeoutMs?: number;
}

export class ZebraHttpError extends Error {
  public readonly status: number;

  constructor(status: number, detail?: string) {
    super(detail ? `Zebra HTTP ${status}: ${detail}` : `Zebra HTTP ${status}`);
    this.name = "ZebraHttpError";
    this.status = status;
  }
}

export class ZebraRpcError extends Error {
  public readonly code: number;

  constructor(code: number, rpcMessage: string) {
    super(`Zebra RPC ${code}: ${rpcMessage}`);
    this.name = "ZebraRpcError";
    this.code = code;
  }
}

function normalizeHealthBaseUrl(rawUrl?: string): string | undefined {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed) return undefined;
  return trimmed.replace(/\/(healthy|ready)\/?$/i, "").replace(/\/+$/, "");
}

function toFiniteNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : fallback;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return fallback;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

function parseOptionalFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function parseZebraValuePools(rawPools: unknown): ValuePoolSummary[] | undefined {
  if (!Array.isArray(rawPools)) return undefined;
  const parsed: ValuePoolSummary[] = [];
  const limit = Math.min(rawPools.length, 16);

  for (let i = 0; i < limit; i += 1) {
    const entry = rawPools[i];
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const rec = entry as {
      id?: unknown;
      monitored?: unknown;
      chainValue?: unknown;
      chainValueZec?: unknown;
      chainValueZat?: unknown;
    };
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    if (!id) continue;

    const chainValueZec = parseOptionalFiniteNumber(rec.chainValueZec ?? rec.chainValue);
    const chainValueZat = parseOptionalFiniteNumber(rec.chainValueZat);
    parsed.push({
      id,
      monitored: rec.monitored === true,
      ...(chainValueZec !== undefined ? { chainValueZec } : {}),
      ...(chainValueZat !== undefined ? { chainValueZat } : {}),
    });
  }

  return parsed.length > 0 ? parsed : undefined;
}

function buildRequestSignal(timeoutMs: number, externalSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return externalSignal ? AbortSignal.any([timeoutSignal, externalSignal]) : timeoutSignal;
}

function isAbortError(error: unknown, depth = 0): boolean {
  if (depth > 3 || typeof error !== "object" || error === null) return false;
  const { name, code, cause } = error as { name?: unknown; code?: unknown; cause?: unknown };
  if (name === "AbortError" || name === "TimeoutError" || code === "ABORT_ERR") {
    return true;
  }
  return cause !== undefined && cause !== error && isAbortError(cause, depth + 1);
}

export class ZebraRpcClient {
  private readonly rpcUrl: string;
  private readonly metricsUrl?: string;
  private readonly healthBaseUrl?: string;
  private readonly cookiePath?: string;
  private readonly rpcUser?: string;
  private readonly rpcPassword?: string;
  private readonly timeoutMs: number;
  private cachedCookieAuth?: string;

  constructor(config: ZebraClientConfig) {
    this.rpcUrl = config.rpcUrl.trim();
    this.metricsUrl = config.metricsUrl?.trim() || undefined;
    this.healthBaseUrl = normalizeHealthBaseUrl(config.healthUrl);
    this.cookiePath = config.cookiePath?.trim() || undefined;
    this.rpcUser = config.rpcUser;
    this.rpcPassword = config.rpcPassword;
    this.timeoutMs = config.timeoutMs ?? 3500;
  }

  private async buildAuthHeader(forceReloadCookie = false): Promise<Record<string, string>> {
    if (this.cookiePath) {
      if (forceReloadCookie) {
        this.cachedCookieAuth = undefined;
      }
      if (this.cachedCookieAuth) {
        return { Authorization: this.cachedCookieAuth };
      }
      try {
        const cookieRaw = (await readFile(this.cookiePath, "utf8")).trim();
        if (cookieRaw) {
          const encoded = Buffer.from(cookieRaw, "utf8").toString("base64");
          this.cachedCookieAuth = `Basic ${encoded}`;
          return { Authorization: this.cachedCookieAuth };
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" || (this.rpcUser === undefined && this.rpcPassword === undefined)) {
          if (forceReloadCookie) {
            throw error;
          }
        }
      }
    }

    if (
      this.rpcUser !== undefined &&
      this.rpcPassword !== undefined &&
      (this.rpcUser !== "" || this.rpcPassword !== "")
    ) {
      const encoded = Buffer.from(`${this.rpcUser}:${this.rpcPassword}`, "utf8").toString("base64");
      return { Authorization: `Basic ${encoded}` };
    }

    return {};
  }

  private async executeRpcRequest(
    method: AllowedZebraMethod,
    params: unknown[],
    authHeaders: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<Response> {
    return fetch(this.rpcUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...authHeaders,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: "z3-probe", method, params }),
      signal: buildRequestSignal(this.timeoutMs, signal),
    });
  }

  public isConfigured(): boolean {
    return this.rpcUrl.length > 0;
  }

  public async callReadOnly<T>(
    method: AllowedZebraMethod,
    params: unknown[] = [],
    signal?: AbortSignal,
  ): Promise<T> {
    assertReadOnlyMethod(method, READ_ONLY_ZEBRA_METHODS, "Zebra");
    if (!this.rpcUrl) {
      throw new Error("Zebra RPC URL is not configured");
    }

    let authHeaders = await this.buildAuthHeader(false);
    let response = await this.executeRpcRequest(method, params, authHeaders, signal);

    if (response.status === 401 && this.cookiePath && !signal?.aborted) {
      try {
        authHeaders = await this.buildAuthHeader(true);
        await cancelResponseBody(response);
        response = await this.executeRpcRequest(method, params, authHeaders, signal);
      } catch (retryError) {
        if (signal?.aborted || isAbortError(retryError)) {
          await cancelResponseBody(response);
          throw retryError;
        }
        // Keep the 401 response so pollStatus() reports "degraded" (RPC reachable, auth required).
      }
    }

    if (!response.ok) {
      const detail = await summarizeHttpErrorBody(response, "Zebra RPC");
      throw new ZebraHttpError(response.status, detail);
    }

    const payload = await parseJsonRpcResponse<T>(
      response,
      MAX_RPC_RESPONSE_BYTES,
      "Zebra RPC",
      method,
    );
    if (payload.error !== undefined && payload.error !== null) {
      if (typeof payload.error === "object" && !Array.isArray(payload.error)) {
        const code = typeof payload.error.code === "number" ? payload.error.code : -32000;
        const msg =
          typeof payload.error.message === "string"
            ? payload.error.message
            : String(payload.error.message ?? "Unknown JSON-RPC error");
        throw new ZebraRpcError(code, msg);
      }
      throw new Error(`Zebra RPC error for ${method}: ${String(payload.error)}`);
    }
    if (payload.result === undefined) {
      throw new Error(`Zebra RPC empty result for ${method}`);
    }
    return payload.result;
  }

  public async discoverOpenRpc(signal?: AbortSignal): Promise<unknown> {
    return this.callReadOnly("rpc.discover", [], signal);
  }

  public async scrapePrometheusMetrics(signal?: AbortSignal): Promise<Record<string, number>> {
    if (!this.metricsUrl) return {};
    try {
      const response = await fetch(this.metricsUrl, {
        method: "GET",
        signal: buildRequestSignal(this.timeoutMs, signal),
      });
      if (!response.ok) {
        await cancelResponseBody(response);
        return {};
      }
      const rawText = await readResponseTextBounded(
        response,
        MAX_METRICS_RESPONSE_BYTES,
        "Zebra metrics",
      );
      return parsePrometheusCounters(rawText);
    } catch {
      return {};
    }
  }

  public async probeHealthEndpoints(
    signal?: AbortSignal,
  ): Promise<{ healthy?: boolean; ready?: boolean }> {
    if (!this.healthBaseUrl) return {};

    const probeOne = async (suffix: "/healthy" | "/ready"): Promise<boolean> => {
      try {
        const res = await fetch(`${this.healthBaseUrl}${suffix}`, {
          method: "GET",
          signal: buildRequestSignal(this.timeoutMs, signal),
        });
        await cancelResponseBody(res);
        return res.ok;
      } catch {
        return false;
      }
    };

    const [healthy, ready] = await Promise.all([probeOne("/healthy"), probeOne("/ready")]);

    return { healthy, ready };
  }

  public async pollStatus(options?: { signal?: AbortSignal }): Promise<ZebraNodeStatus> {
    if (!this.rpcUrl) {
      return {
        connectivity: "not_configured",
        chain: "unknown",
        blocks: 0,
        headers: 0,
        estimatedHeight: 0,
        verificationProgress: 0,
        peerCount: 0,
        mempoolTxCount: 0,
        subversion: "",
        rpcLatencyMs: 0,
      };
    }

    const signal = options?.signal;
    const healthPromise = this.probeHealthEndpoints(signal);
    const metricsPromise = this.scrapePrometheusMetrics(signal);
    const rpcStartedAt = performance.now();
    let rpcFailureLatencyMs: number | undefined;

    try {
      const rpcPromise = Promise.all([
        this.callReadOnly<{
          chain?: unknown;
          blocks?: unknown;
          headers?: unknown;
          estimatedheight?: unknown;
          verificationprogress?: unknown;
          consensus?: unknown;
          valuePools?: unknown;
        }>("getblockchaininfo", [], signal),
        this.callReadOnly<{ subversion?: unknown; connections?: unknown }>(
          "getnetworkinfo",
          [],
          signal,
        ),
        this.callReadOnly<{ size?: unknown }>("getmempoolinfo", [], signal),
      ]).then(
        (results) => ({
          results,
          rpcLatencyMs: Math.round(performance.now() - rpcStartedAt),
        }),
        (error) => {
          rpcFailureLatencyMs = Math.round(performance.now() - rpcStartedAt);
          throw error;
        },
      );

      const [
        {
          results: [chainInfo, netInfo, mempoolInfo],
          rpcLatencyMs,
        },
        healthProbe,
        metrics,
      ] = await Promise.all([rpcPromise, healthPromise, metricsPromise]);

      let connectivity: DaemonConnectivity = "online";
      if (healthProbe.healthy === false) {
        connectivity = "degraded";
      } else if (healthProbe.ready === false) {
        connectivity = "syncing";
      }

      const blocks = toFiniteNumber(chainInfo.blocks, 0);
      const headers = toFiniteNumber(chainInfo.headers, 0);
      const rawConsensus =
        typeof chainInfo.consensus === "object" &&
        chainInfo.consensus !== null &&
        !Array.isArray(chainInfo.consensus)
          ? (chainInfo.consensus as { chaintip?: unknown; nextblock?: unknown })
          : undefined;
      const consensusBranchId =
        typeof rawConsensus?.chaintip === "string" && rawConsensus.chaintip.trim().length > 0
          ? rawConsensus.chaintip.trim()
          : undefined;
      const nextBlockBranchId =
        typeof rawConsensus?.nextblock === "string" && rawConsensus.nextblock.trim().length > 0
          ? rawConsensus.nextblock.trim()
          : undefined;
      const valuePools = parseZebraValuePools(chainInfo.valuePools);
      const chain = typeof chainInfo.chain === "string" ? chainInfo.chain : "unknown";
      const subversion = typeof netInfo.subversion === "string" ? netInfo.subversion : "";
      const detectedClient = detectValidatorClient(subversion);
      const eos = evaluateNodeEosStatus({ subversion, chain, tipHeight: blocks });

      return {
        connectivity,
        chain,
        blocks,
        headers,
        estimatedHeight: toFiniteNumber(chainInfo.estimatedheight, headers),
        verificationProgress: toFiniteNumber(chainInfo.verificationprogress, 0),
        peerCount: toFiniteNumber(netInfo.connections, 0),
        mempoolTxCount: toFiniteNumber(mempoolInfo.size, 0),
        subversion,
        rpcLatencyMs,
        ...(detectedClient.kind !== "unknown" ? { clientKind: detectedClient.kind } : {}),
        ...(eos
          ? {
              eosHeight: eos.eosHeight,
              eosRemainingBlocks: eos.remainingBlocks,
              eosStatus: eos.status,
            }
          : {}),
        ...(consensusBranchId ? { consensusBranchId } : {}),
        ...(nextBlockBranchId ? { nextBlockBranchId } : {}),
        ...(valuePools ? { valuePools } : {}),
        ...(healthProbe.healthy !== undefined ? { healthy: healthProbe.healthy } : {}),
        ...(healthProbe.ready !== undefined ? { ready: healthProbe.ready } : {}),
        ...(Object.keys(metrics).length > 0 ? { metrics } : {}),
      };
    } catch (error) {
      const [healthProbe, metrics] = await Promise.all([healthPromise, metricsPromise]);
      const authErrorStatus =
        error instanceof ZebraHttpError && (error.status === 401 || error.status === 403)
          ? error.status
          : null;

      return {
        connectivity: authErrorStatus !== null ? "degraded" : "offline",
        chain: "unknown",
        blocks: 0,
        headers: 0,
        estimatedHeight: 0,
        verificationProgress: 0,
        peerCount: 0,
        mempoolTxCount: 0,
        subversion: "",
        rpcLatencyMs: rpcFailureLatencyMs ?? Math.round(performance.now() - rpcStartedAt),
        ...(healthProbe.healthy !== undefined ? { healthy: healthProbe.healthy } : {}),
        ...(healthProbe.ready !== undefined ? { ready: healthProbe.ready } : {}),
        ...(Object.keys(metrics).length > 0 ? { metrics } : {}),
        errorMessage:
          authErrorStatus === 403
            ? "Zebra RPC reachable, authorization forbidden (HTTP 403)"
            : authErrorStatus === 401
              ? "Zebra RPC reachable, authentication required (HTTP 401)"
              : sanitizeClientError(error),
      };
    }
  }
}

export function parsePrometheusCounters(rawText: string): Record<string, number> {
  const metrics: Record<string, number> = {};
  for (const rawLine of rawText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const nameMatch = /^([a-zA-Z_:][a-zA-Z0-9_:]*)/.exec(trimmed);
    if (!nameMatch) continue;
    const metricName = nameMatch[1];
    if (!metricName) continue;

    let cursor = metricName.length;
    let sawWhitespace = false;
    while (cursor < trimmed.length && (trimmed[cursor] === " " || trimmed[cursor] === "\t")) {
      sawWhitespace = true;
      cursor += 1;
    }

    let key = metricName;
    if (trimmed[cursor] === "{") {
      const labelStart = cursor;
      cursor += 1;
      let inQuotes = false;
      let escaped = false;
      let closed = false;
      while (cursor < trimmed.length) {
        const ch = trimmed[cursor];
        if (escaped) {
          escaped = false;
        } else if (ch === "\\" && inQuotes) {
          escaped = true;
        } else if (ch === '"') {
          inQuotes = !inQuotes;
        } else if (ch === "}" && !inQuotes) {
          cursor += 1;
          closed = true;
          break;
        }
        cursor += 1;
      }
      if (!closed) continue;
      key += trimmed.slice(labelStart, cursor);
      sawWhitespace = false;
      while (cursor < trimmed.length && (trimmed[cursor] === " " || trimmed[cursor] === "\t")) {
        sawWhitespace = true;
        cursor += 1;
      }
    }

    if (!sawWhitespace) continue;
    const rest = trimmed.slice(cursor);
    if (!rest) continue;

    const tokens = rest.trim().split(/\s+/);
    if (tokens.length === 0 || tokens.length > 2) continue;

    const valueToken = tokens[0];
    if (!valueToken) continue;

    const val = Number(valueToken);
    if (!Number.isFinite(val)) continue;

    if (tokens.length === 2) {
      const tsToken = tokens[1];
      if (!tsToken || !Number.isFinite(Number(tsToken))) continue;
    }

    metrics[key] = val;
  }
  return metrics;
}
