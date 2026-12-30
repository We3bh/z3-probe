import { type Dirent, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { STRICT_CSP_HEADER } from "../src/shared/contracts.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "..");

function walkDir(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...walkDir(full));
    else results.push(full);
  }
  return results;
}

function safeReadText(filePath: string): string | null {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function safeFileSize(filePath: string): number {
  try {
    return statSync(filePath).size;
  } catch {
    return 0;
  }
}

describe("Docker Compose Overlays, Bundle Assets & Runtime Image Layout", () => {
  it("docker-compose.probe.yml & build:binary configure external Z3 networks, read-only cookie volume, and standalone CLI target", () => {
    const compose = readFileSync(path.join(REPO_ROOT, "docker-compose.probe.yml"), "utf8");
    expect(compose).toContain("read_only: true");
    expect(compose).toContain("no-new-privileges:true");
    expect(compose).toContain("ALL");
    expect(compose).toContain("127.0.0.1:8088:8088");
    expect(compose).toContain("${Z3_NETWORK:-z3-mainnet}");
    expect(compose).toContain("${Z3_COOKIE_VOLUME:-z3-mainnet-cookie}");
    expect(compose).toContain("/var/run/auth:ro");
    expect(compose).toContain("/var/run/auth/.cookie");
    expect(compose).toContain("zaino:8137");
    expect(compose).toContain("ZAINO_RPC_URL:");
    expect(compose).toContain("zebra:8080");

    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts["build:binary"]).toContain("bun build --compile");
    expect(pkg.scripts["build:binary"]).toContain("import.meta.url");
  });

  it("docker-compose.demo-testnet.yml isolates Zebra/Zaino ports internally, sets TRUST_PROXY=true, and enables PUBLIC_READONLY_DEMO behind Caddy", () => {
    const demoCompose = readFileSync(
      path.join(REPO_ROOT, "docker-compose.demo-testnet.yml"),
      "utf8",
    );
    expect(demoCompose).toContain('PUBLIC_READONLY_DEMO: "true"');
    expect(demoCompose).toContain('TRUST_PROXY: "true"');
    expect(demoCompose).toContain("RATE_LIMIT_GET_MAX:");
    expect(demoCompose).toContain("RATE_LIMIT_POST_MAX:");
    expect(demoCompose).toContain('ZEBRA_RPC_URL: "http://zebra:18232"');
    expect(demoCompose).toContain('ZEBRA_HEALTH_URL: "http://zebra:8080"');
    expect(demoCompose).toContain('ZAINO_GRPC_TARGET: "zaino:8137"');
    expect(demoCompose).toContain('ZAINO_RPC_URL: "http://zaino:8237"');
    expect(demoCompose).toContain("/var/run/auth:ro");
    expect(demoCompose).toContain("z3-testnet");
    expect(demoCompose).toContain("read_only: true");
    // Only 80 and 443 published on Caddy; Zebra (18232) and Zaino (8137/18137) never published on host
    expect(demoCompose).not.toMatch(/["']18232:18232["']/);
    expect(demoCompose).not.toMatch(/["']18137:8137["']/);
    expect(demoCompose).not.toMatch(/["']0\.0\.0\.0:8088:8088["']/);
  });

  it("Caddyfile enforces 256KB body limit, exact STRICT_CSP_HEADER, nosniff, DENY, anti-spoof proxy headers, and unbuffered SSE", () => {
    const caddy = readFileSync(path.join(REPO_ROOT, "Caddyfile"), "utf8");
    expect(caddy).toContain("max_size 256KB");
    expect(caddy).toContain(STRICT_CSP_HEADER);
    expect(caddy).toContain('X-Content-Type-Options "nosniff"');
    expect(caddy).toContain('X-Frame-Options "DENY"');
    expect(caddy).toContain('Referrer-Policy "no-referrer"');
    expect(caddy).toContain("flush_interval -1");
    expect(caddy).toContain("/api/v1/stream");
    expect(caddy.match(/header_up X-Forwarded-For \{remote_host\}/g)?.length).toBe(2);
    expect(caddy.match(/header_up X-Real-IP \{remote_host\}/g)?.length).toBe(2);
  });

  it("frontend source files contain zero WebAssembly loaders, banned CDNs, or telemetry SDKs", () => {
    const webFiles = walkDir(path.join(REPO_ROOT, "src/web"));
    expect(webFiles.length).toBeGreaterThanOrEqual(8);

    const bannedTokens = [
      "fonts.googleapis.com",
      "fonts.gstatic.com",
      "unpkg.com",
      "cdn.jsdelivr.net",
      "cdnjs.cloudflare.com",
      "google-analytics.com",
      "googletagmanager.com",
      "sentry.io",
      "posthog.com",
      "mixpanel.com",
      "segment.com",
      "WebAssembly.instantiate",
      ".wasm",
    ];

    for (const file of webFiles) {
      const content = readFileSync(file, "utf8");
      for (const token of bannedTokens) {
        expect(
          content,
          `${path.relative(REPO_ROOT, file)} must not reference ${token}`,
        ).not.toContain(token);
      }
    }
  });

  it("built dist/web bundle (when present) emits local .woff2 fonts, zero data:font/ URIs, and zero external CDN URLs", () => {
    const distWeb = path.join(REPO_ROOT, "dist/web");
    const indexHtml = path.join(distWeb, "index.html");
    if (!existsSync(indexHtml)) return;

    const files = walkDir(distWeb);
    // If a concurrent `vite build` wiped dist/web mid-scan (emptyOutDir: true), skip cleanly
    if (!existsSync(indexHtml) || !files.some((f) => f.endsWith("index.html"))) return;
    expect(files.some((f) => f.endsWith(".woff2"))).toBe(true);
    expect(files.some((f) => f.endsWith(".map"))).toBe(false);

    const allowedJsHttps = [
      /^https:\/\/react\.dev\/errors\/?$/,
      /^https:\/\/json\.schemastore\.org\/sarif-2\.1\.0\.json$/,
    ];
    const allowedJsHttp = [
      /^http:\/\/www\.w3\.org\/(2000\/svg|1999\/xhtml|1998\/Math\/MathML|1999\/xlink|XML\/1998\/namespace)\/?$/,
      /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/,
    ];

    for (const file of files) {
      const ext = path.extname(file).toLowerCase();
      if (![".html", ".js", ".mjs", ".css", ".svg", ".json"].includes(ext)) continue;
      const raw = safeReadText(file);
      if (raw === null) continue;
      const isJs = ext === ".js" || ext === ".mjs";

      if (ext === ".css") {
        expect(raw).not.toContain("data:font/");
      }

      const scanText =
        ext === ".css"
          ? raw.replace(
              /\/\*!\s*tailwindcss\s+v[0-9.]+\s*\|\s*MIT License\s*\|\s*https:\/\/tailwindcss\.com\s*\*\//g,
              "",
            )
          : raw;

      for (const m of scanText.matchAll(/https:\/\/[^\s"'`<>\\)}\]]+/gi)) {
        expect(
          isJs && allowedJsHttps.some((re) => re.test(m[0])),
          `Unexpected https URL in ${path.relative(REPO_ROOT, file)}: ${m[0]}`,
        ).toBe(true);
      }

      for (const m of scanText.matchAll(/http:\/\/[^\s"'`<>\\)}\]]+/gi)) {
        const ok =
          (isJs && allowedJsHttp.some((re) => re.test(m[0]))) ||
          (ext === ".svg" && /^http:\/\/www\.w3\.org\/2000\/svg\/?$/.test(m[0]));
        expect(ok, `Unexpected http URL in ${path.relative(REPO_ROOT, file)}: ${m[0]}`).toBe(true);
      }
    }
  });

  it("Dockerfile strips browser-only packages after npm run build && npm prune --omit=dev so runtime /app footprint stays well under 60 MB", () => {
    const df = readFileSync(path.join(REPO_ROOT, "Dockerfile"), "utf8");
    const builderSection = df.split("FROM node:22-alpine AS runtime")[0] ?? "";
    const runtimeSection = df.split("FROM node:22-alpine AS runtime")[1] ?? "";

    // Must preserve exact E2E / license gate contract in builder stage and package.json
    expect(builderSection).toMatch(/npm run build\s*&&\s*npm prune --omit=dev/);
    const strippedBrowserPackages = [
      "node_modules/lucide-react",
      "node_modules/react-dom",
      "node_modules/react",
      "node_modules/scheduler",
      "node_modules/@fontsource-variable",
      "node_modules/uplot",
    ];
    for (const pkgPath of strippedBrowserPackages) {
      expect(
        builderSection,
        `Builder stage must strip unused browser-only ${pkgPath} before runtime COPY`,
      ).toContain(pkgPath);
    }

    expect(runtimeSection).toContain("COPY --from=builder /app/node_modules ./node_modules");

    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
    };
    for (const dep of [
      "@fontsource-variable/inter",
      "@fontsource-variable/jetbrains-mono",
      "@grpc/grpc-js",
      "@grpc/proto-loader",
      "@hono/node-server",
      "hono",
      "lucide-react",
      "react",
      "react-dom",
      "uplot",
      "zod",
    ]) {
      expect(pkg.dependencies[dep]).toBeTruthy();
    }

    // Measure actual non-dev runtime /app payload on disk minus stripped browser-only directories
    const lockPath = path.join(REPO_ROOT, "package-lock.json");
    if (existsSync(lockPath) && existsSync(path.join(REPO_ROOT, "node_modules"))) {
      const lock = JSON.parse(readFileSync(lockPath, "utf8")) as {
        packages?: Record<string, { dev?: boolean }>;
      };
      const sumOwnFiles = (dir: string): number => {
        if (!existsSync(dir)) return 0;
        let bytes = 0;
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.name === "node_modules") continue;
          const full = path.join(dir, entry.name);
          bytes += entry.isDirectory() ? sumOwnFiles(full) : statSync(full).size;
        }
        return bytes;
      };

      let runtimeNodeModulesBytes = 0;
      for (const [pkgKey, meta] of Object.entries(lock.packages ?? {})) {
        if (!pkgKey.startsWith("node_modules/") || meta.dev) continue;
        if (
          strippedBrowserPackages.some(
            (prefix) => pkgKey === prefix || pkgKey.startsWith(`${prefix}/`),
          )
        ) {
          continue;
        }
        runtimeNodeModulesBytes += sumOwnFiles(path.join(REPO_ROOT, pkgKey));
      }

      const standaloneHostBinary = path.join(REPO_ROOT, "dist", "z3-probe");
      const distBytes = walkDir(path.join(REPO_ROOT, "dist"))
        .filter((f) => f !== standaloneHostBinary && f !== `${standaloneHostBinary}.exe`)
        .reduce((acc, f) => acc + safeFileSize(f), 0);
      const protoBytes = walkDir(path.join(REPO_ROOT, "proto")).reduce(
        (acc, f) => acc + safeFileSize(f),
        0,
      );
      const totalRuntimeAppMb = (runtimeNodeModulesBytes + distBytes + protoBytes) / (1024 * 1024);
      // Stripping ~52 MB of browser-only packages reduces /app from ~68 MB to ~16 MB (< 25 MB, well under 60 MB target)
      expect(totalRuntimeAppMb).toBeLessThan(25);
    }
  });

  it(".dockerignore excludes node_modules, dist, .git, .env*, *.cookie, *.pem, *.key, and *.age (root and nested)", () => {
    const dockerignorePath = path.join(REPO_ROOT, ".dockerignore");
    expect(existsSync(dockerignorePath)).toBe(true);

    const raw = readFileSync(dockerignorePath, "utf8");
    const entries = raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"));

    for (const requiredPattern of [
      "node_modules",
      "dist",
      ".git",
      ".env*",
      "**/.env*",
      "*.cookie",
      "**/*.cookie",
      "*.pem",
      "**/*.pem",
      "*.key",
      "**/*.key",
      "*.age",
      "**/*.age",
    ]) {
      expect(entries, `.dockerignore must include ${requiredPattern}`).toContain(requiredPattern);
    }

    // Must NOT exclude files needed by Dockerfile build
    for (const buildRequired of [
      "package.json",
      "package-lock.json",
      "src",
      "proto",
      "index.html",
      "vite.config.ts",
      "tsconfig.json",
      "tsconfig.server.json",
    ]) {
      expect(entries).not.toContain(buildRequired);
    }
  });

  it("pins uplot to an exact version matching package-lock.json so pruneUplotPlugin anchors remain deterministic", () => {
    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
    };
    const lock = JSON.parse(readFileSync(path.join(REPO_ROOT, "package-lock.json"), "utf8")) as {
      packages?: Record<string, { version?: string; dependencies?: Record<string, string> }>;
    };
    expect(pkg.dependencies.uplot).toMatch(/^\d+\.\d+\.\d+$/);
    expect(lock.packages?.[""]?.dependencies?.uplot).toBe(pkg.dependencies.uplot);
    expect(lock.packages?.["node_modules/uplot"]?.version).toBe(pkg.dependencies.uplot);
  });
});
