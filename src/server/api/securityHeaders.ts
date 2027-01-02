import type { Context } from "hono";
import { STRICT_CSP_HEADER } from "../../shared/contracts.ts";

/**
 * Applies strict offline CSP and anti-clickjacking / anti-MIME-sniffing headers
 * to every HTTP response (API, SSE, static SPA, 4xx, and 5xx).
 */
export function applySecurityHeaders(c: Context): void {
  const isApi = c.req.path === "/api" || c.req.path.startsWith("/api/");
  const apply = (headers: Headers): void => {
    headers.set("Content-Security-Policy", STRICT_CSP_HEADER);
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("X-Frame-Options", "DENY");
    headers.set("Referrer-Policy", "no-referrer");
    headers.delete("X-Powered-By");
    if (isApi) {
      headers.set("Cache-Control", "no-store");
    }
  };

  try {
    apply(c.res.headers);
  } catch {
    const clonedHeaders = new Headers(c.res.headers);
    apply(clonedHeaders);
    c.res = new Response(c.res.body, {
      status: c.res.status,
      statusText: c.res.statusText,
      headers: clonedHeaders,
    });
  }
}
