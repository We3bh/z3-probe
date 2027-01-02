import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import type { Context } from "hono";
import { getMimeType } from "hono/utils/mime";

function toUint8ArrayCopy(buf: Buffer): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(buf.byteLength);
  out.set(buf);
  return out;
}

export function hasUnsafeRawPath(rawUrl: string): boolean {
  const qIdx = rawUrl.indexOf("?");
  const pathPart = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
  return (
    pathPart.includes("\0") ||
    pathPart.includes("\\") ||
    /%2e/i.test(pathPart) ||
    /%5c/i.test(pathPart) ||
    /(?:^|\/)\.\.(?:\/|$)/.test(pathPart)
  );
}

const HASHED_ASSET_PATTERN = /^assets\/.*-[A-Za-z0-9_-]{6,}\.[^.]+$/;

function stripWeakPrefix(tag: string): string {
  const trimmed = tag.trim();
  return trimmed.startsWith("W/") || trimmed.startsWith("w/") ? trimmed.slice(2).trim() : trimmed;
}

function matchesIfNoneMatch(headerValue: string | undefined, currentEtag: string): boolean {
  if (!headerValue) return false;
  const trimmed = headerValue.trim();
  if (!trimmed) return false;
  if (trimmed === "*") return true;

  const currentOpaque = stripWeakPrefix(currentEtag);
  for (const candidate of trimmed.split(",")) {
    const normalized = candidate.trim();
    if (normalized === "*") return true;
    if (stripWeakPrefix(normalized) === currentOpaque) {
      return true;
    }
  }
  return false;
}

/**
 * Serves built offline assets from `staticDir` with strict `realpath` confinement
 * against path traversal and SPA `index.html` fallback for non-asset routes.
 */
export async function tryServeStaticSpa(c: Context, staticDir: string): Promise<Response | null> {
  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    return null;
  }

  if (hasUnsafeRawPath(c.req.url)) {
    return c.json({ error: "Invalid path", code: "INVALID_PATH" }, 400);
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(c.req.path);
  } catch {
    return c.json({ error: "Malformed URL encoding", code: "INVALID_PATH" }, 400);
  }

  if (
    decodedPath.includes("\0") ||
    decodedPath.includes("\\") ||
    /(?:^|\/)\.\.(?:\/|$)/.test(decodedPath)
  ) {
    return c.json({ error: "Path traversal denied", code: "PATH_TRAVERSAL" }, 400);
  }

  if (decodedPath.split("/").some((segment) => segment.startsWith("."))) {
    return c.req.method === "HEAD"
      ? c.body(null, 404)
      : c.json({ error: "Not Found", code: "NOT_FOUND" }, 404);
  }

  let realRoot: string;
  try {
    realRoot = await realpath(staticDir);
  } catch {
    return null;
  }

  const relativePath = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
  const candidate = path.resolve(realRoot, relativePath);

  if (candidate !== realRoot && !candidate.startsWith(`${realRoot}${path.sep}`)) {
    return c.json({ error: "Path traversal denied", code: "PATH_TRAVERSAL" }, 400);
  }

  const serveFile = async (filePath: string): Promise<Response | null> => {
    try {
      const realTarget = await realpath(filePath);
      if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${path.sep}`)) {
        return c.json({ error: "Path traversal denied", code: "PATH_TRAVERSAL" }, 400);
      }
      const stats = await lstat(realTarget, { bigint: true });
      if (!stats.isFile()) return null;

      const etag = `W/"${stats.size.toString(16)}-${stats.mtimeNs.toString(16)}"`;
      const relTarget = path.relative(realRoot, realTarget).split(path.sep).join("/");
      const cacheControl = HASHED_ASSET_PATTERN.test(relTarget)
        ? "public, max-age=31536000, immutable"
        : "no-cache";

      c.header("ETag", etag);
      c.header("Cache-Control", cacheControl);

      if (matchesIfNoneMatch(c.req.header("if-none-match"), etag)) {
        return c.body(null, 304);
      }

      const mime = getMimeType(realTarget) ?? "application/octet-stream";
      c.header("Content-Type", mime);
      c.header("Content-Length", stats.size.toString());

      if (c.req.method === "HEAD") {
        return c.body(null, 200);
      }
      const data = await readFile(realTarget);
      return c.body(toUint8ArrayCopy(data), 200);
    } catch {
      return null;
    }
  };

  const direct = await serveFile(candidate);
  if (direct) return direct;

  // Missing asset files with explicit extensions (other than .html) must return 404, not index.html.
  const ext = path.extname(relativePath);
  if (relativePath.startsWith("assets/") || (ext && ext !== ".html")) {
    return null;
  }

  return serveFile(path.join(realRoot, "index.html"));
}
