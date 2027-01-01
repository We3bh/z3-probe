import { readFile } from "node:fs/promises";
import {
  type AllowedZalletMethod,
  assertReadOnlyMethod,
  READ_ONLY_ZALLET_METHODS,
  type ZalletWalletStatus,
} from "../../shared/contracts.ts";
import {
  cancelResponseBody,
  MAX_RPC_RESPONSE_BYTES,
  parseJsonRpcResponse,
  sanitizeClientError,
  summarizeHttpErrorBody,
} from "./httpResponse.ts";

export interface ZalletClientConfig {
  rpcUrl?: string;
  cookiePath?: string;
  rpcUser?: string;
  rpcPassword?: string;
  timeoutMs?: number;
}

interface ZalletGetWalletStatusResponse {
  version?: string;
  synced_height?: number | null;
  scanned_height?: number | null;
  scannedHeight?: number | null;
  blocks?: number | null;
  chain_tip_height?: number | null;
  syncing?: boolean;
}

export class ZalletHttpError extends Error {
  public readonly status: number;

  constructor(status: number, detail?: string) {
    super(detail ? `Zallet HTTP ${status}: ${detail}` : `Zallet HTTP ${status}`);
    this.name = "ZalletHttpError";
    this.status = status;
  }
}

export class ZalletRpcError extends Error {
  public readonly code: number;

  constructor(code: number, rpcMessage: string) {
    super(`Zallet RPC ${code}: ${rpcMessage}`);
    this.name = "ZalletRpcError";
    this.code = code;
  }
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

export class ZalletRpcClient {
  private readonly rpcUrl: string;
  private readonly cookiePath?: string;
  private readonly rpcUser?: string;
  private readonly rpcPassword?: string;
  private readonly timeoutMs: number;
  private cachedCookieAuth?: string;

  constructor(config: ZalletClientConfig) {
    this.rpcUrl = (config.rpcUrl ?? "").trim();
    this.cookiePath = config.cookiePath?.trim() || undefined;
    this.rpcUser = config.rpcUser;
    this.rpcPassword = config.rpcPassword;
    this.timeoutMs = config.timeoutMs ?? 3000;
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
    method: AllowedZalletMethod,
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
    method: AllowedZalletMethod,
    params: unknown[] = [],
    signal?: AbortSignal,
  ): Promise<T> {
    assertReadOnlyMethod(method, READ_ONLY_ZALLET_METHODS, "Zallet");
    if (!this.rpcUrl) {
      throw new Error("Zallet RPC URL is not configured");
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
      const detail = await summarizeHttpErrorBody(response, "Zallet RPC");
      throw new ZalletHttpError(response.status, detail);
    }

    const payload = await parseJsonRpcResponse<T>(
      response,
      MAX_RPC_RESPONSE_BYTES,
      "Zallet RPC",
      method,
    );
    if (payload.error !== undefined && payload.error !== null) {
      if (typeof payload.error === "object" && !Array.isArray(payload.error)) {
        const code = typeof payload.error.code === "number" ? payload.error.code : -32000;
        const msg =
          typeof payload.error.message === "string"
            ? payload.error.message
            : String(payload.error.message ?? "Unknown JSON-RPC error");
        throw new ZalletRpcError(code, msg);
      }
      throw new Error(`Zallet RPC error for ${method}: ${String(payload.error)}`);
    }
    if (payload.result === undefined) {
      throw new Error("Zallet empty response");
    }
    return payload.result;
  }

  public async discoverOpenRpc(signal?: AbortSignal): Promise<unknown> {
    return this.callReadOnly("rpc.discover", [], signal);
  }

  public async pollStatus(options?: { signal?: AbortSignal }): Promise<ZalletWalletStatus> {
    if (!this.rpcUrl) {
      return { connectivity: "not_configured" };
    }

    const startedAt = performance.now();
    try {
      const status = await this.callReadOnly<ZalletGetWalletStatusResponse>(
        "getwalletstatus",
        [],
        options?.signal,
      );
      const rawHeight =
        status.scanned_height ?? status.scannedHeight ?? status.synced_height ?? status.blocks;
      const scannedHeight =
        typeof rawHeight === "number" && Number.isFinite(rawHeight) ? rawHeight : undefined;
      const isSyncing =
        status.syncing === true ||
        (typeof status.chain_tip_height === "number" &&
          scannedHeight !== undefined &&
          scannedHeight < status.chain_tip_height);

      return {
        connectivity: isSyncing ? "syncing" : "online",
        version: status.version ?? "zallet",
        ...(scannedHeight !== undefined ? { scannedHeight } : {}),
        rpcLatencyMs: Math.round(performance.now() - startedAt),
      };
    } catch (error) {
      const rpcLatencyMs = Math.round(performance.now() - startedAt);
      if (error instanceof ZalletHttpError && (error.status === 401 || error.status === 403)) {
        return {
          connectivity: "degraded",
          rpcLatencyMs,
          errorMessage:
            error.status === 403
              ? "Zallet RPC reachable, authorization forbidden (HTTP 403)"
              : "Zallet RPC reachable, authentication required (HTTP 401)",
        };
      }
      return {
        connectivity: "offline",
        rpcLatencyMs,
        errorMessage: sanitizeClientError(error),
      };
    }
  }
}
