/**
 * Bounded HTTP response reader and JSON-RPC / error body helpers shared across
 * Z3 daemon clients and AlertManager webhook delivery.
 * Dual-licensed under MIT OR Apache-2.0.
 */

export const MAX_RPC_RESPONSE_BYTES = 4 * 1024 * 1024;
export const MAX_METRICS_RESPONSE_BYTES = 2 * 1024 * 1024;
export const MAX_ERROR_BODY_BYTES = 4096;

export interface ParsedJsonRpcEnvelope<T> {
  result?: T;
  error?: { code?: unknown; message?: unknown } | null;
}

export function sanitizeClientError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/(https?:\/\/)([^:\s/@]+):([^@\s/]+)@/gi, "$1[REDACTED_CREDENTIALS]@")
    .replace(
      /(Authorization\s*[:=]\s*(?:Basic|Bearer)\s+)[A-Za-z0-9+/=._-]+/gi,
      "$1[REDACTED_AUTH]",
    )
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9+/=._-]{8,}/gi, "$1 [REDACTED_AUTH]")
    .replace(/__cookie__:[A-Za-z0-9+/=_-]+/g, "__cookie__:[REDACTED_COOKIE]")
    .replace(/AGE-SECRET-KEY-1[A-Za-z0-9]+/gi, "[REDACTED_AGE_KEY]")
    .replace(
      /\b(rpcpassword|password|pwhash|secret|token)(["']?\s*[:=]\s*["']?)[^\s,;'"&]+/gi,
      "$1$2[REDACTED_SECRET]",
    )
    .trim();
}

export async function cancelResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Ignore stream cancellation errors on already-closed or errored bodies
  }
}

export async function readResponseTextBounded(
  response: Response,
  maxBytes: number,
  label: string,
  options?: { truncateOnLimit?: boolean },
): Promise<string> {
  const truncateOnLimit = options?.truncateOnLimit === true;
  const rawContentLength = response.headers?.get?.("content-length");
  if (!truncateOnLimit && rawContentLength) {
    const declaredBytes = Number(rawContentLength.trim());
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      await cancelResponseBody(response);
      throw new Error(`${label} response exceeded ${maxBytes} byte limit`);
    }
  }

  if (!response.body) {
    if (typeof response.text === "function") {
      const text = await response.text();
      const byteLength = Buffer.byteLength(text, "utf8");
      if (byteLength > maxBytes) {
        if (truncateOnLimit) {
          return Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8");
        }
        throw new Error(`${label} response exceeded ${maxBytes} byte limit`);
      }
      return text;
    }
    return "";
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      if (totalBytes + value.byteLength > maxBytes) {
        if (truncateOnLimit) {
          const remaining = maxBytes - totalBytes;
          if (remaining > 0) {
            chunks.push(value.subarray(0, remaining));
            totalBytes += remaining;
          }
          await reader.cancel().catch(() => {});
          break;
        }
        await reader.cancel().catch(() => {});
        throw new Error(`${label} response exceeded ${maxBytes} byte limit`);
      }

      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore releaseLock errors when stream already errored
    }
  }

  if (totalBytes === 0) return "";
  const decoder = new TextDecoder("utf-8", { fatal: false });
  return chunks.length === 1 ? decoder.decode(chunks[0]) : decoder.decode(Buffer.concat(chunks));
}

function isLikelyHtmlPayload(contentType: string, trimmedBody: string): boolean {
  const lowerCt = contentType.toLowerCase();
  return (
    lowerCt.includes("text/html") ||
    lowerCt.includes("application/xhtml+xml") ||
    /^<(?:!doctype|html|head|body|title|h1|p|div|script|meta)\b/i.test(trimmedBody)
  );
}

export async function summarizeHttpErrorBody(response: Response, label: string): Promise<string> {
  if (response.status === 401 || response.status === 403) {
    await cancelResponseBody(response);
    return "";
  }

  let rawBody = "";
  try {
    rawBody = await readResponseTextBounded(response, MAX_ERROR_BODY_BYTES, label, {
      truncateOnLimit: true,
    });
  } catch {
    return "";
  }

  const trimmed = rawBody.trim();
  if (!trimmed) return "";

  const contentType = response.headers?.get?.("content-type") ?? "";
  if (isLikelyHtmlPayload(contentType, trimmed)) {
    const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(trimmed);
    const title = titleMatch?.[1]?.replace(/\s+/g, " ").trim();
    const safeTitle = title ? sanitizeClientError(title).slice(0, 120) : "";
    return safeTitle ? `non-JSON HTML response (${safeTitle})` : "non-JSON HTML response";
  }

  if (trimmed.startsWith("{") || contentType.toLowerCase().includes("application/json")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const errField = (parsed as { error?: unknown }).error;
        if (typeof errField === "object" && errField !== null && !Array.isArray(errField)) {
          const code = (errField as { code?: unknown }).code;
          const msg = (errField as { message?: unknown }).message;
          const safeMsg = typeof msg === "string" ? sanitizeClientError(msg).slice(0, 160) : "";
          if (code !== undefined && safeMsg) {
            return `RPC ${String(code)}: ${safeMsg}`;
          }
          if (safeMsg) return safeMsg;
        } else if (typeof errField === "string" && errField.trim()) {
          return sanitizeClientError(errField.trim()).slice(0, 160);
        }
      }
    } catch {
      // Fall through to plain-text snippet
    }
  }

  return sanitizeClientError(trimmed.replace(/\s+/g, " ")).slice(0, 160);
}

export async function parseJsonRpcResponse<T>(
  response: Response,
  maxBytes: number,
  label: string,
  method: string,
): Promise<ParsedJsonRpcEnvelope<T>> {
  const rawText = await readResponseTextBounded(response, maxBytes, label);
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error(`${label} HTTP ${response.status} returned empty body for ${method}`);
  }

  const contentType = (response.headers?.get?.("content-type") ?? "").trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    if (isLikelyHtmlPayload(contentType, trimmed)) {
      const safeCt = sanitizeClientError(contentType.split(";")[0]?.trim() || "text/html");
      throw new Error(
        `${label} HTTP ${response.status} returned non-JSON HTML response (${safeCt}) for ${method}`,
      );
    }
    const safeCt = contentType
      ? ` (${sanitizeClientError(contentType.split(";")[0]?.trim() ?? "")})`
      : "";
    throw new Error(
      `${label} HTTP ${response.status} returned non-JSON response${safeCt} for ${method}`,
    );
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      `${label} HTTP ${response.status} returned invalid JSON-RPC object for ${method}`,
    );
  }

  return parsed as ParsedJsonRpcEnvelope<T>;
}
