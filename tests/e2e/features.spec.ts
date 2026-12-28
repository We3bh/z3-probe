import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createTempWorkspace,
  REPO_ROOT,
  readSseFrames,
  runCli,
  runCommand,
  startCockpitProcess,
} from "./helpers/cockpitHarness.ts";
import {
  startMockZainoServer,
  startMockZalletServer,
  startMockZebraServer,
} from "./helpers/mockZ3Stack.ts";
import {
  callMethod,
  getExportedCtor,
  getExportedFn,
  loadOpaqueModule,
} from "./helpers/opaqueModules.ts";

const workspace = createTempWorkspace();
const activeCleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (activeCleanups.length > 0) {
    const fn = activeCleanups.pop();
    if (fn) {
      await fn();
    }
  }
  workspace.cleanupAll();
});

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

describe("Feature Coverage", () => {
  describe("Build & Font Dependencies", () => {
    it("package.json declares dual MIT OR Apache-2.0 license, Node >=22 engine, ESM type, and CLI bin", () => {
      const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
        license: string;
        type: string;
        engines: { node: string };
        bin: Record<string, string>;
      };
      expect(pkg.license).toBe("(MIT OR Apache-2.0)");
      expect(pkg.type).toBe("module");
      expect(pkg.engines.node).toContain("22");
      expect(pkg.bin["z3-probe"]).toBe("./dist/cli/index.js");
    });

    it("package.json includes offline fontsource, uplot, hono, grpc-js, and zod with zero telemetry SDKs", () => {
      const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
        dependencies: Record<string, string>;
      };
      expect(pkg.dependencies["@fontsource-variable/inter"]).toBeDefined();
      expect(pkg.dependencies["@fontsource-variable/jetbrains-mono"]).toBeDefined();
      expect(pkg.dependencies["uplot"]).toBeDefined();
      expect(pkg.dependencies["hono"]).toBeDefined();
      expect(pkg.dependencies["@hono/node-server"]).toBeDefined();
      expect(pkg.dependencies["@grpc/grpc-js"]).toBeDefined();
      expect(pkg.dependencies["zod"]).toBeDefined();

      const allDeps = Object.keys(pkg.dependencies).join(" ");
      for (const banned of ["sentry", "posthog", "mixpanel", "segment", "supabase", "firebase"]) {
        expect(allDeps).not.toContain(banned);
      }
    });

    it("package.json defines build:web, build:demo-static, build:server, typecheck, test, and +OFL-1.1 license check", () => {
      const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
        scripts: Record<string, string>;
      };
      expect(pkg.scripts["build:web"]).toBe("vite build");
      expect(pkg.scripts["build:demo-static"]).toContain("VITE_STATIC_DEMO=true");
      expect(pkg.scripts["build:server"]).toBe("tsc -p tsconfig.server.json");
      expect(pkg.scripts["typecheck"]).toBe("tsc --noEmit");
      expect(pkg.scripts["test"]).toBe("vitest run");
      expect(pkg.scripts["check:licenses"]).toContain("OFL-1.1");
    });

    it("package-lock.json exists and records resolved dependencies", () => {
      const lockPath = path.join(REPO_ROOT, "package-lock.json");
      expect(existsSync(lockPath)).toBe(true);
      const lock = JSON.parse(readFileSync(lockPath, "utf8")) as {
        lockfileVersion?: number;
        packages?: object;
      };
      expect(lock.lockfileVersion).toBeGreaterThanOrEqual(2);
      expect(lock.packages).toBeDefined();
    });

    it("npm run check:licenses exits 0 permitting only allowed OSS licenses", async () => {
      const res = await runCommand("npm", ["run", "check:licenses"], { timeoutMs: 30_000 });
      expect(res.exitCode).toBe(0);
    });
  });

  describe("Server TypeScript Config", () => {
    it("tsconfig.server.json sets rootDir=src, outDir=dist, noEmit=false, and rewriteRelativeImportExtensions=true", () => {
      const cfg = JSON.parse(
        readFileSync(path.join(REPO_ROOT, "tsconfig.server.json"), "utf8"),
      ) as {
        compilerOptions: Record<string, unknown>;
        include: string[];
      };
      expect(cfg.compilerOptions.rootDir).toBe("src");
      expect(cfg.compilerOptions.outDir).toBe("dist");
      expect(cfg.compilerOptions.noEmit).toBe(false);
      expect(cfg.compilerOptions.rewriteRelativeImportExtensions).toBe(true);
      expect(cfg.include).toEqual(["src/shared/**/*", "src/server/**/*", "src/cli/**/*"]);
    });

    it("npm run build:server emits dist/server/index.js, dist/cli/index.js, and dist/shared/contracts.js", async () => {
      const res = await runCommand("npm", ["run", "build:server"], { timeoutMs: 25_000 });
      expect(res.exitCode).toBe(0);
      expect(existsSync(path.join(REPO_ROOT, "dist/server/index.js"))).toBe(true);
      expect(existsSync(path.join(REPO_ROOT, "dist/cli/index.js"))).toBe(true);
      expect(existsSync(path.join(REPO_ROOT, "dist/shared/contracts.js"))).toBe(true);
    });

    it("compiled dist/cli/index.js rewrites relative imports to .js extensions", async () => {
      const cliJs = readFileSync(path.join(REPO_ROOT, "dist/cli/index.js"), "utf8");
      expect(cliJs).toMatch(/from\s+["']\.\.\/server\/.*\.js["']/);
      expect(cliJs).not.toMatch(/from\s+["']\.\.\/server\/.*\.ts["']/);
    });

    it("compiled dist/cli/index.js executes directly under Node without strip-types flag", async () => {
      const dir = workspace.createDir();
      const sample = path.join(dir, "clean.sh");
      writeFileSync(sample, "#!/usr/bin/env bash\necho ok\n", "utf8");
      const res = await runCli(["check", sample], { useCompiled: true });
      expect(res.exitCode).toBe(0);
    });

    it("npm run typecheck exits 0 across src and tests", async () => {
      const res = await runCommand("npm", ["run", "typecheck"], { timeoutMs: 25_000 });
      expect(res.exitCode).toBe(0);
    });
  });

  describe("Vite Web Build & Shell", () => {
    it("vite.config.ts sets base='./' and outDir='dist/web'", () => {
      const raw = readFileSync(path.join(REPO_ROOT, "vite.config.ts"), "utf8");
      expect(raw).toContain('base: "./"');
      expect(raw).toContain('"dist/web"');
    });

    it("src/web/main.tsx and styles.css import local fontsource, uplot CSS, and tailwindcss", () => {
      const mainTsx = readFileSync(path.join(REPO_ROOT, "src/web/main.tsx"), "utf8");
      const stylesCss = readFileSync(path.join(REPO_ROOT, "src/web/styles.css"), "utf8");
      expect(mainTsx).toContain("@fontsource-variable/inter");
      expect(mainTsx).toContain("@fontsource-variable/jetbrains-mono");
      expect(mainTsx).toContain("uplot/dist/uPlot.min.css");
      expect(stylesCss).toContain('@import "tailwindcss"');
    });

    it("npm run build:web emits dist/web/index.html with relative ./ asset references and local .woff2 fonts", async () => {
      const res = await runCommand("npm", ["run", "build:web"], { timeoutMs: 30_000 });
      expect(res.exitCode).toBe(0);
      const html = readFileSync(path.join(REPO_ROOT, "dist/web/index.html"), "utf8");
      expect(html).toContain("./assets/");
      const files = walkFiles(path.join(REPO_ROOT, "dist/web"));
      expect(files.some((f) => f.endsWith(".woff2"))).toBe(true);
    });

    it("npm run build:demo-static emits dist/web with offline static demo banner baked in", async () => {
      const res = await runCommand("npm", ["run", "build:demo-static"], { timeoutMs: 30_000 });
      expect(res.exitCode).toBe(0);
      const jsFiles = walkFiles(path.join(REPO_ROOT, "dist/web")).filter((f) => f.endsWith(".js"));
      const combined = jsFiles.map((f) => readFileSync(f, "utf8")).join("\n");
      expect(combined).toContain("Static Demo Mode (Offline)");
    });

    it("src/web/App.tsx preserves summarizeHealthBanner and buildHealthBannerState exports", async () => {
      const appMod = await loadOpaqueModule("src/web/App.tsx");
      const summarize = getExportedFn(appMod, "summarizeHealthBanner");
      const buildState = getExportedFn(appMod, "buildHealthBannerState");
      expect(String(summarize(null))).toContain("Waiting for initial Z3 telemetry tick");
      const demoState = buildState(null, true) as {
        tone: string;
        isStaticDemo: boolean;
        message: string;
      };
      expect(demoState.tone).toBe("healthy");
      expect(demoState.isStaticDemo).toBe(true);
    });
  });

  describe("Vitest Configuration", () => {
    it("vitest.config.ts sets environment='node' and includes tests/**/*.test.{ts,tsx}", () => {
      const cfg = readFileSync(path.join(REPO_ROOT, "vitest.config.ts"), "utf8");
      expect(cfg).toContain('environment: "node"');
      expect(cfg).toContain("tests/**/*.test.{ts,tsx}");
    });

    it("tests/core.test.ts imports from vitest and has zero node:test references", () => {
      const core = readFileSync(path.join(REPO_ROOT, "tests/core.test.ts"), "utf8");
      expect(core).toContain('from "vitest"');
      expect(core).not.toContain("node:test");
    });

    it("npm test runs vitest cleanly and exits 0", async () => {
      const res = await runCommand("npm", ["test"], { timeoutMs: 30_000 });
      expect(res.exitCode).toBe(0);
    });

    it("npx vitest run tests/core.test.ts passes all core assertions", async () => {
      const res = await runCommand("npx", ["vitest", "run", "tests/core.test.ts"], {
        timeoutMs: 30_000,
      });
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("passed");
    });

    it("vitest.config.ts test glob isolates .spec.ts E2E files from npm test", async () => {
      const res = await runCommand("npx", ["vitest", "list"], { timeoutMs: 20_000 });
      expect(res.exitCode).toBe(0);
      expect(res.stdout).not.toContain(".spec.ts");
    });
  });

  describe("Multi-Stage Dockerfile Prune", () => {
    it("Dockerfile uses multi-stage node:22-alpine builder and runtime images", () => {
      const df = readFileSync(path.join(REPO_ROOT, "Dockerfile"), "utf8");
      expect(df).toContain("FROM node:22-alpine AS builder");
      expect(df).toContain("FROM node:22-alpine AS runtime");
    });

    it("Dockerfile runs npm run build && npm prune --omit=dev in builder stage", () => {
      const df = readFileSync(path.join(REPO_ROOT, "Dockerfile"), "utf8");
      expect(df).toMatch(/npm run build\s*&&\s*npm prune --omit=dev/);
    });

    it("Dockerfile drops privileges to USER node and exposes 8088", () => {
      const df = readFileSync(path.join(REPO_ROOT, "Dockerfile"), "utf8");
      expect(df).toContain("USER node");
      expect(df).toContain("EXPOSE 8088");
      expect(df).toContain('CMD ["node", "dist/server/index.js"]');
    });

    it("Dockerfile copies only runtime package.json, node_modules, dist, and proto", () => {
      const df = readFileSync(path.join(REPO_ROOT, "Dockerfile"), "utf8");
      const runtimeSection = df.split("AS runtime")[1] ?? "";
      expect(runtimeSection).toContain("COPY --from=builder /app/package.json");
      expect(runtimeSection).toContain("COPY --from=builder /app/node_modules");
      expect(runtimeSection).toContain("COPY --from=builder /app/dist");
      expect(runtimeSection).toContain("COPY --from=builder /app/proto");
    });

    it("docker-compose.probe.yml enforces read_only, cap_drop ALL, and localhost port binding", () => {
      const compose = readFileSync(path.join(REPO_ROOT, "docker-compose.probe.yml"), "utf8");
      expect(compose).toContain("read_only: true");
      expect(compose).toContain("ALL");
      expect(compose).toContain("no-new-privileges:true");
      expect(compose).toContain("127.0.0.1:8088:8088");
    });
  });

  describe("Repository Secret Scanner", () => {
    it("scripts/check-secrets.sh passes with exit 0 on the repository", async () => {
      const res = await runCommand("bash", ["scripts/check-secrets.sh"]);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("All repository secret and host-path checks passed");
    });

    it("scripts/check-secrets.sh handles a clean git repo with unset HEAD without error", async () => {
      const dir = workspace.createDir();
      await runCommand("git", ["init"], { cwd: dir });
      mkdirSync(path.join(dir, "scripts"), { recursive: true });
      writeFileSync(
        path.join(dir, "scripts/check-secrets.sh"),
        readFileSync(path.join(REPO_ROOT, "scripts/check-secrets.sh"), "utf8"),
        { mode: 0o755 },
      );
      writeFileSync(path.join(dir, "README.md"), "# Clean\n", "utf8");
      const res = await runCommand("bash", ["scripts/check-secrets.sh"], { cwd: dir });
      expect(res.exitCode).toBe(0);
    });

    it(".gitignore excludes node_modules, dist, .env*, and local credential artifacts", () => {
      const gi = readFileSync(path.join(REPO_ROOT, ".gitignore"), "utf8");
      expect(gi).toContain("node_modules");
      expect(gi).toContain("dist");
      expect(gi).toContain(".env");
    });

    it("scripts/check-secrets.sh ignores synthetic fixtures under tests/", () => {
      const script = readFileSync(path.join(REPO_ROOT, "scripts/check-secrets.sh"), "utf8");
      expect(script).toContain("tests/*");
    });

    it("scripts/check-secrets.sh is executable and uses strict bash error flags", () => {
      const script = readFileSync(path.join(REPO_ROOT, "scripts/check-secrets.sh"), "utf8");
      expect(script).toContain("set -euo pipefail");
      const mode = statSync(path.join(REPO_ROOT, "scripts/check-secrets.sh")).mode;
      expect(mode & 0o111).toBeGreaterThan(0);
    });
  });

  describe("GitHub Actions CI Workflow", () => {
    it(".github/workflows/ci.yml includes secret, license, typecheck, test, build, and static demo steps", () => {
      const ci = readFileSync(path.join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8");
      expect(ci).toContain("npm run check:secrets");
      expect(ci).toContain("npm run check:licenses");
      expect(ci).toContain("npm run typecheck");
      expect(ci).toContain("npm test");
      expect(ci).toContain("npm run build");
      expect(ci).toContain("npm run build:demo-static");
    });

    it("dist/web assets contain zero banned CDN or telemetry domain strings", () => {
      const files = walkFiles(path.join(REPO_ROOT, "dist/web"));
      const banned = [
        "fonts.googleapis.com",
        "fonts.gstatic.com",
        "unpkg.com",
        "cdn.jsdelivr.net",
        "sentry.io",
        "posthog.com",
      ];
      for (const file of files) {
        if (!/\.(html|js|css|svg|json)$/i.test(file)) continue;
        const body = readFileSync(file, "utf8");
        for (const domain of banned) {
          expect(body).not.toContain(domain);
        }
      }
    });

    it("dist/web HTML and CSS contain zero external https:// asset URLs", () => {
      const files = walkFiles(path.join(REPO_ROOT, "dist/web"));
      for (const file of files) {
        if (!file.endsWith(".html") && !file.endsWith(".css")) continue;
        let body = readFileSync(file, "utf8");
        if (file.endsWith(".css")) {
          body = body.replace(/\/\*![\s\S]*?https:\/\/tailwindcss\.com[\s\S]*?\*\//g, "");
        }
        expect(body).not.toMatch(/https:\/\//i);
      }
    });

    it("dist/web CSS assets contain zero data:font/ URIs", () => {
      const cssFiles = walkFiles(path.join(REPO_ROOT, "dist/web")).filter((f) =>
        f.endsWith(".css"),
      );
      expect(cssFiles.length).toBeGreaterThan(0);
      for (const file of cssFiles) {
        expect(readFileSync(file, "utf8")).not.toContain("data:font/");
      }
    });

    it("dist/web index.html contains zero protocol-relative // external asset links", () => {
      const html = readFileSync(path.join(REPO_ROOT, "dist/web/index.html"), "utf8");
      expect(html).not.toMatch(/(?:src|href)\s*=\s*["']\s*\/\//i);
    });
  });

  describe("Shared Contracts & Read-Only Guards", () => {
    it("READ_ONLY_ZALLET_METHODS uses getwalletstatus and excludes spend or key-export RPCs", async () => {
      const contracts = await loadOpaqueModule("src/shared/contracts.ts");
      const zalletMethods = contracts.READ_ONLY_ZALLET_METHODS as readonly string[];
      expect(Array.isArray(zalletMethods)).toBe(true);
      expect(zalletMethods).toContain("getwalletstatus");
      for (const dangerous of [
        "z_sendmany",
        "sendtoaddress",
        "dumpprivkey",
        "z_exportkey",
        "z_exportwallet",
        "getinfo",
      ]) {
        expect(zalletMethods).not.toContain(dangerous);
      }
    });

    it("READ_ONLY_ZAINO_RPC_METHODS is exported and strictly read-only", async () => {
      const contracts = await loadOpaqueModule("src/shared/contracts.ts");
      const zainoRpc = contracts.READ_ONLY_ZAINO_RPC_METHODS as readonly string[] | undefined;
      expect(Array.isArray(zainoRpc)).toBe(true);
      expect(zainoRpc!.length).toBeGreaterThan(0);
      for (const dangerous of ["sendrawtransaction", "z_sendmany", "dumpprivkey"]) {
        expect(zainoRpc).not.toContain(dangerous);
      }
    });

    it("READ_ONLY_ZEBRA_METHODS covers diagnostic RPCs without write/wallet RPCs", async () => {
      const contracts = await loadOpaqueModule("src/shared/contracts.ts");
      const zebraMethods = contracts.READ_ONLY_ZEBRA_METHODS as readonly string[];
      expect(zebraMethods).toContain("getblockchaininfo");
      expect(zebraMethods).toContain("getnetworkinfo");
      expect(zebraMethods).toContain("getmempoolinfo");
      expect(zebraMethods).not.toContain("sendrawtransaction");
      expect(zebraMethods).not.toContain("submitblock");
    });

    it("assertReadOnlyMethod permits allowlisted methods and throws SECURITY_READ_ONLY_VIOLATION otherwise", async () => {
      const contracts = await loadOpaqueModule("src/shared/contracts.ts");
      const assertFn = getExportedFn(contracts, "assertReadOnlyMethod");
      const zebraMethods = contracts.READ_ONLY_ZEBRA_METHODS as readonly string[];
      expect(() => assertFn("getblockchaininfo", zebraMethods, "Zebra")).not.toThrow();
      expect(() => assertFn("z_sendmany", zebraMethods, "Zebra")).toThrow(
        /SECURITY_READ_ONLY_VIOLATION/,
      );
    });

    it("STRICT_CSP_HEADER matches exact offline CSP directive", async () => {
      const contracts = await loadOpaqueModule("src/shared/contracts.ts");
      expect(contracts.STRICT_CSP_HEADER).toBe(
        "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self'; object-src 'none'; frame-ancestors 'none'",
      );
    });
  });

  describe("Zaino gRPC & JSON-RPC Client", () => {
    it("ZainoGrpcClient works with embedded descriptor from an isolated /tmp cwd without ./proto/service.proto", async () => {
      const zainoSrv = await startMockZainoServer({ blockHeight: 3_620_510, version: "0.3.1" });
      activeCleanups.push(() => zainoSrv.close());
      const tmpCwd = workspace.createDir();
      const origCwd = process.cwd();
      process.chdir(tmpCwd);
      try {
        const mod = await loadOpaqueModule("src/server/clients/zainoClient.ts");
        const ZainoGrpcClient = getExportedCtor(mod, "ZainoGrpcClient");
        const client = new ZainoGrpcClient({ grpcTarget: zainoSrv.grpcTarget });
        const status = await callMethod<Promise<Record<string, unknown>>>(client, "pollStatus");
        expect(status.connectivity).toBe("online");
        expect(status.indexedHeight).toBe(3_620_510);
        if (typeof client.close === "function") callMethod(client, "close");
      } finally {
        process.chdir(origCwd);
      }
    });

    it("ZainoGrpcClient connects over @grpc/grpc-js and records GetLightdInfo and GetLatestBlock", async () => {
      const zainoSrv = await startMockZainoServer({
        blockHeight: 2_800_123,
        consensusBranchId: "nu6.3",
        vendor: "Zaino",
      });
      activeCleanups.push(() => zainoSrv.close());
      const mod = await loadOpaqueModule("src/server/clients/zainoClient.ts");
      const ZainoGrpcClient = getExportedCtor(mod, "ZainoGrpcClient");
      const client = new ZainoGrpcClient({ grpcTarget: zainoSrv.grpcTarget });
      const status = await callMethod<Promise<Record<string, unknown>>>(client, "pollStatus");
      expect(status.connectivity).toBe("online");
      expect(status.consensusBranchId).toBe("nu6.3");
      expect(zainoSrv.recordedGrpcMethods).toContain("GetLightdInfo");
      expect(zainoSrv.recordedGrpcMethods).toContain("GetLatestBlock");
      if (typeof client.close === "function") callMethod(client, "close");
    });

    it("ZainoGrpcClient decodes uint64 blockHeight as JS number (longs: Number) above 32-bit range", async () => {
      const largeHeight = 5_000_000_123;
      const zainoSrv = await startMockZainoServer({ blockHeight: largeHeight });
      activeCleanups.push(() => zainoSrv.close());
      const mod = await loadOpaqueModule("src/server/clients/zainoClient.ts");
      const ZainoGrpcClient = getExportedCtor(mod, "ZainoGrpcClient");
      const client = new ZainoGrpcClient({ grpcTarget: zainoSrv.grpcTarget });
      const status = await callMethod<Promise<Record<string, unknown>>>(client, "pollStatus");
      expect(typeof status.indexedHeight).toBe("number");
      expect(status.indexedHeight).toBe(largeHeight);
      if (typeof client.close === "function") callMethod(client, "close");
    });

    it("ZainoGrpcClient checks optional JSON-RPC endpoint and reports rpcReachable and rpcLatencyMs", async () => {
      const zainoSrv = await startMockZainoServer({ blockHeight: 1200, enableJsonRpc: true });
      activeCleanups.push(() => zainoSrv.close());
      const mod = await loadOpaqueModule("src/server/clients/zainoClient.ts");
      const ZainoGrpcClient = getExportedCtor(mod, "ZainoGrpcClient");
      const client = new ZainoGrpcClient({
        grpcTarget: zainoSrv.grpcTarget,
        rpcUrl: zainoSrv.rpcUrl,
      });
      const status = await callMethod<Promise<Record<string, unknown>>>(client, "pollStatus");
      expect(status.rpcReachable).toBe(true);
      expect(typeof status.rpcLatencyMs).toBe("number");
      expect(zainoSrv.recordedRpcMethods.length).toBeGreaterThan(0);
      if (typeof client.close === "function") callMethod(client, "close");
    });

    it("ZainoGrpcClient exposes close() method for clean channel shutdown", async () => {
      const zainoSrv = await startMockZainoServer({ blockHeight: 10 });
      activeCleanups.push(() => zainoSrv.close());
      const mod = await loadOpaqueModule("src/server/clients/zainoClient.ts");
      const ZainoGrpcClient = getExportedCtor(mod, "ZainoGrpcClient");
      const client = new ZainoGrpcClient({ grpcTarget: zainoSrv.grpcTarget });
      await callMethod<Promise<unknown>>(client, "pollStatus");
      expect(typeof client.close).toBe("function");
      expect(() => callMethod(client, "close")).not.toThrow();
    });
  });

  describe("Zebra RPC, Cookie, Health & Metrics", () => {
    it("ZebraRpcClient reads ZEBRA_COOKIE_PATH .cookie and authenticates via Basic Auth", async () => {
      const dir = workspace.createDir();
      const cookieVal = "__cookie__:syntheticZebraCookieToken01";
      const cookiePath = path.join(dir, ".cookie");
      writeFileSync(cookiePath, `${cookieVal}\n`, "utf8");
      const expectedHeader = `Basic ${Buffer.from(cookieVal, "utf8").toString("base64")}`;

      const zebraSrv = await startMockZebraServer({
        expectedAuthHeader: expectedHeader,
        blocks: 999,
      });
      activeCleanups.push(() => zebraSrv.close());

      const mod = await loadOpaqueModule("src/server/clients/zebraClient.ts");
      const ZebraRpcClient = getExportedCtor(mod, "ZebraRpcClient");
      const client = new ZebraRpcClient({ rpcUrl: zebraSrv.rpcUrl, cookiePath });
      const status = await callMethod<Promise<Record<string, unknown>>>(client, "pollStatus");
      expect(status.connectivity).toBe("online");
      expect(status.blocks).toBe(999);
      expect(zebraSrv.recordedAuthHeaders).toContain(expectedHeader);
    });

    it("ZebraRpcClient supports HTTP Basic Auth rpcUser and rpcPassword", async () => {
      const expectedHeader = `Basic ${Buffer.from("zebra_ops:synthetic_pass_99", "utf8").toString("base64")}`;
      const zebraSrv = await startMockZebraServer({
        expectedAuthHeader: expectedHeader,
        blocks: 4242,
      });
      activeCleanups.push(() => zebraSrv.close());

      const mod = await loadOpaqueModule("src/server/clients/zebraClient.ts");
      const ZebraRpcClient = getExportedCtor(mod, "ZebraRpcClient");
      const client = new ZebraRpcClient({
        rpcUrl: zebraSrv.rpcUrl,
        rpcUser: "zebra_ops",
        rpcPassword: "synthetic_pass_99",
      });
      const status = await callMethod<Promise<Record<string, unknown>>>(client, "pollStatus");
      expect(status.connectivity).toBe("online");
      expect(status.blocks).toBe(4242);
    });

    it("ZebraRpcClient probes :8080/healthy and :8080/ready and populates healthy and ready", async () => {
      const zebraSrv = await startMockZebraServer({ healthyOk: true, readyOk: false });
      activeCleanups.push(() => zebraSrv.close());

      const mod = await loadOpaqueModule("src/server/clients/zebraClient.ts");
      const ZebraRpcClient = getExportedCtor(mod, "ZebraRpcClient");
      const client = new ZebraRpcClient({
        rpcUrl: zebraSrv.rpcUrl,
        healthUrl: zebraSrv.healthUrl,
        readyUrl: zebraSrv.readyUrl,
      });
      const status = await callMethod<Promise<Record<string, unknown>>>(client, "pollStatus");
      expect(status.healthy).toBe(true);
      expect(status.ready).toBe(false);
    });

    it("parsePrometheusCounters ignores trailing Prometheus epoch timestamps", async () => {
      const mod = await loadOpaqueModule("src/server/clients/zebraClient.ts");
      const parse = getExportedFn(mod, "parsePrometheusCounters");
      const raw = [
        "# HELP zebra_sync_blocks Current synced block height",
        "zebra_sync_blocks 3620500 1735689600000",
        'zebra_rpc_requests_total{method="getblockchaininfo"} 42 1735689600123',
      ].join("\n");
      const parsed = parse(raw) as Record<string, number>;
      expect(parsed["zebra_sync_blocks"]).toBe(3620500);
      expect(parsed['zebra_rpc_requests_total{method="getblockchaininfo"}']).toBe(42);
    });

    it("ZebraRpcClient pollStatus integrates scraped Prometheus metrics into status.metrics", async () => {
      const zebraSrv = await startMockZebraServer({
        metricsBody: "zebra_sync_blocks 3620500 1735689600000\nzebra_mempool_txs 12\n",
      });
      activeCleanups.push(() => zebraSrv.close());

      const mod = await loadOpaqueModule("src/server/clients/zebraClient.ts");
      const ZebraRpcClient = getExportedCtor(mod, "ZebraRpcClient");
      const client = new ZebraRpcClient({
        rpcUrl: zebraSrv.rpcUrl,
        metricsUrl: zebraSrv.metricsUrl,
      });
      const status = await callMethod<Promise<Record<string, unknown>>>(client, "pollStatus");
      const metrics = status.metrics as Record<string, number> | undefined;
      expect(metrics).toBeDefined();
      expect(metrics!["zebra_sync_blocks"]).toBe(3620500);
      expect(metrics!["zebra_mempool_txs"]).toBe(12);
    });
  });

  describe("Zallet RPC & Auth Hardening", () => {
    it("ZalletRpcClient calls getwalletstatus rather than getinfo", async () => {
      const zalletSrv = await startMockZalletServer({
        version: "0.1.0-beta.3",
        scannedHeight: 5500,
      });
      activeCleanups.push(() => zalletSrv.close());

      const mod = await loadOpaqueModule("src/server/clients/zalletClient.ts");
      const ZalletRpcClient = getExportedCtor(mod, "ZalletRpcClient");
      const client = new ZalletRpcClient({ rpcUrl: zalletSrv.rpcUrl });
      const status = await callMethod<Promise<Record<string, unknown>>>(client, "pollStatus");
      expect(status.connectivity).toBe("online");
      expect(zalletSrv.recordedMethods).toEqual(["getwalletstatus"]);
    });

    it("ZalletRpcClient authenticates using HTTP Basic Auth credentials", async () => {
      const expectedHeader = `Basic ${Buffer.from("zallet_reader:synthetic_secret", "utf8").toString("base64")}`;
      const zalletSrv = await startMockZalletServer({
        expectedAuthHeader: expectedHeader,
        scannedHeight: 7777,
      });
      activeCleanups.push(() => zalletSrv.close());

      const mod = await loadOpaqueModule("src/server/clients/zalletClient.ts");
      const ZalletRpcClient = getExportedCtor(mod, "ZalletRpcClient");
      const client = new ZalletRpcClient({
        rpcUrl: zalletSrv.rpcUrl,
        rpcUser: "zallet_reader",
        rpcPassword: "synthetic_secret",
      });
      const status = await callMethod<Promise<Record<string, unknown>>>(client, "pollStatus");
      expect(status.connectivity).toBe("online");
      expect(status.scannedHeight).toBe(7777);
    });

    it("ZalletRpcClient authenticates using .cookie file", async () => {
      const dir = workspace.createDir();
      const cookieVal = "__cookie__:zalletSyntheticCookieToken02";
      const cookiePath = path.join(dir, ".cookie");
      writeFileSync(cookiePath, cookieVal, "utf8");
      const expectedHeader = `Basic ${Buffer.from(cookieVal, "utf8").toString("base64")}`;

      const zalletSrv = await startMockZalletServer({ expectedAuthHeader: expectedHeader });
      activeCleanups.push(() => zalletSrv.close());

      const mod = await loadOpaqueModule("src/server/clients/zalletClient.ts");
      const ZalletRpcClient = getExportedCtor(mod, "ZalletRpcClient");
      const client = new ZalletRpcClient({ rpcUrl: zalletSrv.rpcUrl, cookiePath });
      const status = await callMethod<Promise<Record<string, unknown>>>(client, "pollStatus");
      expect(status.connectivity).toBe("online");
    });

    it("ZalletRpcClient maps HTTP 401 auth failure to connectivity 'degraded'", async () => {
      const expectedHeader = `Basic ${Buffer.from("valid:pass", "utf8").toString("base64")}`;
      const zalletSrv = await startMockZalletServer({ expectedAuthHeader: expectedHeader });
      activeCleanups.push(() => zalletSrv.close());

      const mod = await loadOpaqueModule("src/server/clients/zalletClient.ts");
      const ZalletRpcClient = getExportedCtor(mod, "ZalletRpcClient");
      const client = new ZalletRpcClient({ rpcUrl: zalletSrv.rpcUrl });
      const status = await callMethod<Promise<Record<string, unknown>>>(client, "pollStatus");
      expect(status.connectivity).toBe("degraded");
    });

    it("ZalletRpcClient reports online status with version and scannedHeight", async () => {
      const zalletSrv = await startMockZalletServer({
        version: "0.1.0-beta.3",
        scannedHeight: 3_620_400,
      });
      activeCleanups.push(() => zalletSrv.close());

      const mod = await loadOpaqueModule("src/server/clients/zalletClient.ts");
      const ZalletRpcClient = getExportedCtor(mod, "ZalletRpcClient");
      const client = new ZalletRpcClient({ rpcUrl: zalletSrv.rpcUrl });
      const status = await callMethod<Promise<Record<string, unknown>>>(client, "pollStatus");
      expect(status.connectivity).toBe("online");
      expect(status.version).toBe("0.1.0-beta.3");
      expect(status.scannedHeight).toBe(3_620_400);
    });
  });

  describe("RingBufferStore & Serialized Z3Poller", () => {
    it("computeIndexerLag returns zebraBlocks when zebraBlocks > 0 and zainoHeight === 0", async () => {
      const mod = await loadOpaqueModule("src/server/store/ringBufferStore.ts");
      const computeLag = getExportedFn(mod, "computeIndexerLag");
      expect(computeLag(1500, 0)).toBe(1500);
    });

    it("Z3Poller computes non-zero lag when Zebra has blocks and Zaino reports height 0", async () => {
      const zebraSrv = await startMockZebraServer({ blocks: 2500, headers: 2500 });
      const zainoSrv = await startMockZainoServer({ blockHeight: 0 });
      activeCleanups.push(
        () => zebraSrv.close(),
        () => zainoSrv.close(),
      );

      const zebraMod = await loadOpaqueModule("src/server/clients/zebraClient.ts");
      const zainoMod = await loadOpaqueModule("src/server/clients/zainoClient.ts");
      const zalletMod = await loadOpaqueModule("src/server/clients/zalletClient.ts");
      const storeMod = await loadOpaqueModule("src/server/store/ringBufferStore.ts");
      const pollerMod = await loadOpaqueModule("src/server/poller/z3Poller.ts");

      const zebra = new (getExportedCtor(zebraMod, "ZebraRpcClient"))({ rpcUrl: zebraSrv.rpcUrl });
      const zaino = new (getExportedCtor(zainoMod, "ZainoGrpcClient"))({
        grpcTarget: zainoSrv.grpcTarget,
      });
      const zallet = new (getExportedCtor(zalletMod, "ZalletRpcClient"))({ rpcUrl: "" });
      const store = new (getExportedCtor(storeMod, "RingBufferStore"))(16);
      const poller = new (getExportedCtor(pollerMod, "Z3Poller"))({
        zebra,
        zaino,
        zallet,
        store,
        demoMode: false,
      });

      const snap = await callMethod<Promise<Record<string, unknown>>>(poller, "pollOnce");
      expect(snap.indexerLagBlocks).toBe(2500);
      if (typeof zaino.close === "function") callMethod(zaino, "close");
    });

    it("Z3Poller emits monotonic Unix-second timestampSec values across consecutive polls", async () => {
      const zebraMod = await loadOpaqueModule("src/server/clients/zebraClient.ts");
      const zainoMod = await loadOpaqueModule("src/server/clients/zainoClient.ts");
      const zalletMod = await loadOpaqueModule("src/server/clients/zalletClient.ts");
      const storeMod = await loadOpaqueModule("src/server/store/ringBufferStore.ts");
      const pollerMod = await loadOpaqueModule("src/server/poller/z3Poller.ts");

      const poller = new (getExportedCtor(pollerMod, "Z3Poller"))({
        zebra: new (getExportedCtor(zebraMod, "ZebraRpcClient"))({
          rpcUrl: "http://127.0.0.1:18232",
        }),
        zaino: new (getExportedCtor(zainoMod, "ZainoGrpcClient"))({ grpcTarget: "" }),
        zallet: new (getExportedCtor(zalletMod, "ZalletRpcClient"))({ rpcUrl: "" }),
        store: new (getExportedCtor(storeMod, "RingBufferStore"))(16),
        demoMode: true,
      });

      const s1 = await callMethod<Promise<Record<string, unknown>>>(poller, "pollOnce");
      const s2 = await callMethod<Promise<Record<string, unknown>>>(poller, "pollOnce");
      const s3 = await callMethod<Promise<Record<string, unknown>>>(poller, "pollOnce");
      expect(typeof s1.timestampSec).toBe("number");
      expect(Number(s2.timestampSec)).toBeGreaterThanOrEqual(Number(s1.timestampSec));
      expect(Number(s3.timestampSec)).toBeGreaterThanOrEqual(Number(s2.timestampSec));
      expect(Number(s3.timestampSec)).toBeLessThan(10_000_000_000);
    });

    it("Z3Poller uses serialized setTimeout scheduling so slow polls never overlap", async () => {
      const zebraSrv = await startMockZebraServer({ delayMs: 80 });
      const zainoSrv = await startMockZainoServer({ blockHeight: 3_620_500, delayMs: 80 });
      activeCleanups.push(
        () => zebraSrv.close(),
        () => zainoSrv.close(),
      );

      const zebraMod = await loadOpaqueModule("src/server/clients/zebraClient.ts");
      const zainoMod = await loadOpaqueModule("src/server/clients/zainoClient.ts");
      const zalletMod = await loadOpaqueModule("src/server/clients/zalletClient.ts");
      const storeMod = await loadOpaqueModule("src/server/store/ringBufferStore.ts");
      const pollerMod = await loadOpaqueModule("src/server/poller/z3Poller.ts");

      const store = new (getExportedCtor(storeMod, "RingBufferStore"))(32);
      const zaino = new (getExportedCtor(zainoMod, "ZainoGrpcClient"))({
        grpcTarget: zainoSrv.grpcTarget,
      });
      const poller = new (getExportedCtor(pollerMod, "Z3Poller"))({
        zebra: new (getExportedCtor(zebraMod, "ZebraRpcClient"))({ rpcUrl: zebraSrv.rpcUrl }),
        zaino,
        zallet: new (getExportedCtor(zalletMod, "ZalletRpcClient"))({ rpcUrl: "" }),
        store,
        demoMode: false,
        intervalMs: 25,
      });

      callMethod(poller, "start");
      await new Promise((r) => setTimeout(r, 230));
      callMethod(poller, "stop");
      const count = callMethod<number>(store, "size");
      // If setInterval(25ms) overlapped on 80ms polls, >=8 calls would fire; serialized <=4.
      expect(count).toBeGreaterThanOrEqual(1);
      expect(count).toBeLessThanOrEqual(4);
      if (typeof zaino.close === "function") callMethod(zaino, "close");
    });

    it("RingBufferStore returns columnar uPlot history for 15m/1h/6h/24h and p50/p95 latencies", async () => {
      const cockpit = await startCockpitProcess({ DEMO_MODE: "true", POLL_INTERVAL_MS: "50" });
      activeCleanups.push(() => cockpit.stop());
      await new Promise((r) => setTimeout(r, 150));

      for (const window of ["15m", "1h", "6h", "24h"]) {
        const res = await fetch(`${cockpit.baseUrl}/api/v1/history?window=${window}`);
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          window: string;
          timestamps: number[];
          zebraHeight: unknown[];
          zainoHeight: unknown[];
          lagBlocks: unknown[];
          latencies: { zebra: { p50: number | null; p95: number | null } };
        };
        expect(body.window).toBe(window);
        expect(Array.isArray(body.timestamps)).toBe(true);
        expect(body.timestamps.length).toBeGreaterThan(0);
        expect(body.zebraHeight.length).toBe(body.timestamps.length);
        expect(body.zainoHeight.length).toBe(body.timestamps.length);
        expect(body.lagBlocks.length).toBe(body.timestamps.length);
        expect(body.latencies.zebra).toHaveProperty("p50");
        expect(body.latencies.zebra).toHaveProperty("p95");
      }
    });
  });

  describe("Sanitized Z3 Fixtures & Environment Defaults", () => {
    it(".env.example documents ZEBRA_COOKIE_PATH, ZEBRA_HEALTH_URL, and zaino:8137 defaults", () => {
      const envExample = readFileSync(path.join(REPO_ROOT, ".env.example"), "utf8");
      expect(envExample).toContain("ZEBRA_COOKIE_PATH");
      expect(envExample).toContain("ZEBRA_HEALTH_URL");
      expect(envExample).toContain("8137");
    });

    it("tests/fixtures contains recorded z3-*.json fixture files", () => {
      const fixturesDir = path.join(REPO_ROOT, "tests/fixtures");
      expect(existsSync(fixturesDir)).toBe(true);
      const z3Files = readdirSync(fixturesDir).filter(
        (f) => f.startsWith("z3-") && f.endsWith(".json"),
      );
      expect(z3Files.length).toBeGreaterThanOrEqual(1);
    });

    it("recorded z3-*.json fixtures parse as valid JSON objects", () => {
      const fixturesDir = path.join(REPO_ROOT, "tests/fixtures");
      const z3Files = existsSync(fixturesDir)
        ? readdirSync(fixturesDir).filter((f) => f.startsWith("z3-") && f.endsWith(".json"))
        : [];
      expect(z3Files.length).toBeGreaterThan(0);
      for (const file of z3Files) {
        const parsed = JSON.parse(readFileSync(path.join(fixturesDir, file), "utf8")) as unknown;
        expect(parsed).toBeTypeOf("object");
        expect(parsed).not.toBeNull();
      }
    });

    it("recorded z3-*.json fixtures contain zero real credentials or workstation paths", () => {
      const fixturesDir = path.join(REPO_ROOT, "tests/fixtures");
      const z3Files = existsSync(fixturesDir)
        ? readdirSync(fixturesDir).filter((f) => f.startsWith("z3-") && f.endsWith(".json"))
        : [];
      expect(z3Files.length).toBeGreaterThan(0);
      for (const file of z3Files) {
        const raw = readFileSync(path.join(fixturesDir, file), "utf8");
        expect(raw).not.toContain("AGE-SECRET-KEY-1");
        expect(raw).not.toContain("__cookie__:");
      }
    });

    it("recorded z3-*.json fixtures include Zebra, Zaino, and Zallet responses", () => {
      const fixturesDir = path.join(REPO_ROOT, "tests/fixtures");
      const z3Files = existsSync(fixturesDir)
        ? readdirSync(fixturesDir).filter((f) => f.startsWith("z3-") && f.endsWith(".json"))
        : [];
      expect(z3Files.length).toBeGreaterThan(0);
      const combined = z3Files
        .map((f) => readFileSync(path.join(fixturesDir, f), "utf8"))
        .join("\n");
      expect(combined.toLowerCase()).toContain("zebra");
      expect(combined.toLowerCase()).toContain("zaino");
      expect(combined.toLowerCase()).toContain("zallet");
    });
  });

  describe("Hono HTTP/SSE API & Static Serving", () => {
    it("GET /api/v1/health returns 200 Z3HealthSnapshot with STRICT_CSP_HEADER", async () => {
      const cockpit = await startCockpitProcess({ DEMO_MODE: "true" });
      activeCleanups.push(() => cockpit.stop());

      const res = await fetch(`${cockpit.baseUrl}/api/v1/health`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      const snap = (await res.json()) as {
        timestampSec?: number;
        zebra?: unknown;
        overallStatus?: string;
      };
      expect(typeof snap.timestampSec).toBe("number");
      expect(snap.zebra).toBeDefined();
      expect(snap.overallStatus).toBeDefined();
    });

    it("GET /api/v1/history?window=15m returns columnar uPlot series", async () => {
      const cockpit = await startCockpitProcess({ DEMO_MODE: "true", POLL_INTERVAL_MS: "50" });
      activeCleanups.push(() => cockpit.stop());
      await new Promise((r) => setTimeout(r, 120));

      const res = await fetch(`${cockpit.baseUrl}/api/v1/history?window=15m`);
      expect(res.status).toBe(200);
      const data = (await res.json()) as { timestamps: number[]; zebraHeight: number[] };
      expect(Array.isArray(data.timestamps)).toBe(true);
      expect(Array.isArray(data.zebraHeight)).toBe(true);
    });

    it("GET /api/v1/stream pushes an immediate initial snapshot SSE frame", async () => {
      const cockpit = await startCockpitProcess({ DEMO_MODE: "true", POLL_INTERVAL_MS: "500" });
      activeCleanups.push(() => cockpit.stop());

      const sse = await readSseFrames(`${cockpit.baseUrl}/api/v1/stream`, {
        maxFrames: 1,
        timeoutMs: 2500,
      });
      expect(sse.status).toBe(200);
      expect(sse.frames.length).toBeGreaterThanOrEqual(1);
      const first = sse.frames[0];
      expect(first?.event).toBe("snapshot");
      const parsed = JSON.parse(first?.data ?? "{}") as { zebra?: unknown };
      expect(parsed.zebra).toBeDefined();
    });

    it("GET /api/v1/migration/catalog and POST /api/v1/migration/check return catalog and report", async () => {
      const cockpit = await startCockpitProcess({ DEMO_MODE: "true" });
      activeCleanups.push(() => cockpit.stop());

      const catRes = await fetch(`${cockpit.baseUrl}/api/v1/migration/catalog`);
      expect(catRes.status).toBe(200);
      const cat = (await catRes.json()) as { total: number; rules: unknown[] };
      expect(cat.total).toBeGreaterThanOrEqual(154);

      const chkRes = await fetch(`${cockpit.baseUrl}/api/v1/migration/check`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceText: "zcash-cli z_sendmany", fileName: "pay.sh" }),
      });
      expect(chkRes.status).toBe(200);
      const report = (await chkRes.json()) as { findings: unknown[] };
      expect(report.findings.length).toBeGreaterThanOrEqual(1);
    });

    it("POST /api/v1/bundle returns sanitized bundle and GET / serves built dist/web under CSP", async () => {
      const cockpit = await startCockpitProcess({ DEMO_MODE: "true" });
      activeCleanups.push(() => cockpit.stop());

      const bundleRes = await fetch(`${cockpit.baseUrl}/api/v1/bundle`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          configFiles: [{ name: "zallet.toml", content: 'password = "my secret pass"' }],
          redactNetworkAddresses: true,
        }),
      });
      expect(bundleRes.status).toBe(200);
      const bundleText = await bundleRes.text();
      expect(bundleText).not.toContain("my secret pass");

      const webRes = await fetch(`${cockpit.baseUrl}/`);
      expect(webRes.status).toBe(200);
      expect(webRes.headers.get("content-security-policy")).toContain("default-src 'self'");
      const html = await webRes.text();
      expect(html).toContain('<div id="root">');
    });
  });

  describe("Public Read-Only Mode & Target Pinning", () => {
    it("PUBLIC_READONLY_DEMO=true exposes publicDemoMode=true on /api/v1/health", async () => {
      const cockpit = await startCockpitProcess({
        DEMO_MODE: "true",
        PUBLIC_READONLY_DEMO: "true",
      });
      activeCleanups.push(() => cockpit.stop());

      const res = await fetch(`${cockpit.baseUrl}/api/v1/health`);
      expect(res.status).toBe(200);
      const snap = (await res.json()) as { publicDemoMode?: boolean };
      expect(snap.publicDemoMode).toBe(true);
    });

    it("PUBLIC_READONLY_DEMO=true permits normal migration check requests", async () => {
      const cockpit = await startCockpitProcess({
        DEMO_MODE: "true",
        PUBLIC_READONLY_DEMO: "true",
      });
      activeCleanups.push(() => cockpit.stop());

      const res = await fetch(`${cockpit.baseUrl}/api/v1/migration/check`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceText: "zcash-cli getblockchaininfo" }),
      });
      expect(res.status).toBe(200);
    });

    it("PUBLIC_READONLY_DEMO=true rate-limits burst POST requests with HTTP 429", async () => {
      const cockpit = await startCockpitProcess({
        DEMO_MODE: "true",
        PUBLIC_READONLY_DEMO: "true",
        PUBLIC_DEMO_POST_LIMIT: "5",
      });
      activeCleanups.push(() => cockpit.stop());

      const statuses: number[] = [];
      for (let i = 0; i < 40; i += 1) {
        const res = await fetch(`${cockpit.baseUrl}/api/v1/migration/check`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sourceText: "zcash-cli getblockchaininfo" }),
        });
        statuses.push(res.status);
        if (res.status === 429) break;
      }
      expect(statuses).toContain(429);
    });

    it("PUBLIC_READONLY_DEMO=true enforces concurrent SSE client cap on /api/v1/stream", async () => {
      const cockpit = await startCockpitProcess({
        DEMO_MODE: "true",
        PUBLIC_READONLY_DEMO: "true",
        PUBLIC_DEMO_MAX_SSE_CLIENTS: "2",
      });
      activeCleanups.push(() => cockpit.stop());

      const controllers: AbortController[] = [];
      activeCleanups.push(() => {
        for (const c of controllers) c.abort();
      });

      const openStatuses: number[] = [];
      for (let i = 0; i < 12; i += 1) {
        const ctrl = new AbortController();
        controllers.push(ctrl);
        const res = await fetch(`${cockpit.baseUrl}/api/v1/stream`, { signal: ctrl.signal });
        openStatuses.push(res.status);
        if (res.status === 429 || res.status === 503) break;
      }
      expect(openStatuses.some((s) => s === 429 || s === 503)).toBe(true);
    });

    it("PUBLIC_READONLY_DEMO=true blocks external SSRF target URLs on smoke-test requests", async () => {
      const cockpit = await startCockpitProcess({
        DEMO_MODE: "true",
        PUBLIC_READONLY_DEMO: "true",
      });
      activeCleanups.push(() => cockpit.stop());

      const res = await fetch(`${cockpit.baseUrl}/api/v1/migration/check`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceText: "zcash-cli getblockchaininfo",
          smokeTest: true,
          targetUrl: "http://169.254.169.254/latest/meta-data/",
        }),
      });
      expect([400, 403]).toContain(res.status);
    });
  });

  describe("RPC Migration Catalog", () => {
    it("rpcCatalog encodes all 135 zcashd 6.20.0 RPCs plus 5 Zebra and 14 Zallet new RPCs", async () => {
      const mod = await loadOpaqueModule("src/server/migration/rpcCatalog.ts");
      const catalog = mod.RPC_MIGRATION_CATALOG as Array<Record<string, unknown>>;
      expect(Array.isArray(catalog)).toBe(true);
      expect(catalog.length).toBeGreaterThanOrEqual(154);

      const legacyRpcs = catalog.filter(
        (r) =>
          !["zmq_topic", "rest_endpoint", "notify_hook", "zebra_new", "zallet_new"].includes(
            String(r.entryKind ?? ""),
          ),
      );
      expect(legacyRpcs.length).toBe(135);
    });

    it("rpcCatalog encodes 4 ZMQ topics, /rest/*, and 4 notify hooks", async () => {
      const mod = await loadOpaqueModule("src/server/migration/rpcCatalog.ts");
      const catalog = mod.RPC_MIGRATION_CATALOG as Array<Record<string, unknown>>;
      const methods = new Set(catalog.map((r) => String(r.legacyMethod)));
      for (const expected of [
        "zmqpubhashblock",
        "zmqpubrawblock",
        "zmqpubhashtx",
        "zmqpubrawtx",
        "/rest/",
        "-blocknotify",
        "-walletnotify",
        "-txexpirynotify",
        "-alertnotify",
      ]) {
        expect(methods.has(expected)).toBe(true);
      }
    });

    it("rpcCatalog includes zcashdCompat markers (pool_restricted, excluded, supported) and sinceVersion", async () => {
      const mod = await loadOpaqueModule("src/server/migration/rpcCatalog.ts");
      const catalog = mod.RPC_MIGRATION_CATALOG as Array<Record<string, unknown>>;
      const byName = new Map(catalog.map((r) => [String(r.legacyMethod), r]));

      expect(byName.get("z_sendmany")?.zcashdCompat).toBe("pool_restricted");
      expect(byName.get("z_mergetoaddress")?.zcashdCompat).toBe("pool_restricted");
      expect(byName.get("z_shieldcoinbase")?.zcashdCompat).toBe("pool_restricted");
      expect(byName.get("getblocktemplate")?.zcashdCompat).toBe("excluded");
      expect(byName.get("addnode")?.zcashdCompat).toBe("excluded");
      expect(typeof byName.get("getblockchaininfo")?.sinceVersion).toBe("string");
    });

    it("rpcCatalog fixes z_getbalance replacement to z_getbalanceforaccount", async () => {
      const mod = await loadOpaqueModule("src/server/migration/rpcCatalog.ts");
      const catalog = mod.RPC_MIGRATION_CATALOG as Array<Record<string, unknown>>;
      const rule = catalog.find((r) => r.legacyMethod === "z_getbalance");
      expect(rule).toBeDefined();
      expect(String(rule?.replacementExample)).toContain("z_getbalanceforaccount");
      expect(String(rule?.replacementExample)).not.toContain("z_getbalanceforviewingkey");
    });

    it("rpcCatalog provides Partial field-diff warnings on getblock, getrawtransaction, and getblockchaininfo", async () => {
      const mod = await loadOpaqueModule("src/server/migration/rpcCatalog.ts");
      const catalog = mod.RPC_MIGRATION_CATALOG as Array<Record<string, unknown>>;
      for (const method of ["getblock", "getrawtransaction", "getblockchaininfo"]) {
        const rule = catalog.find((r) => r.legacyMethod === method);
        expect(rule).toBeDefined();
        const warnings = rule?.partialWarnings as unknown[] | undefined;
        expect(Array.isArray(warnings)).toBe(true);
        expect(warnings!.length).toBeGreaterThan(0);
      }
    });
  });

  describe("Multi-Language Migration Analyzer", () => {
    it("MigrationAnalyzer detects legacy zcash-cli and curl /rest/ calls in shell scripts", async () => {
      const mod = await loadOpaqueModule("src/server/migration/migrationAnalyzer.ts");
      const Analyzer = getExportedCtor(mod, "MigrationAnalyzer");
      const analyzer = new Analyzer();
      const script = readFileSync(
        path.join(REPO_ROOT, "tests/fixtures/e2e/legacy-node-app/scripts/sync.sh"),
        "utf8",
      );
      const report = callMethod<Record<string, unknown>>(analyzer, "analyzeLegacyInput", script);
      const findings = report.findings as Array<{ token: string }>;
      const tokens = findings.map((f) => f.token);
      expect(tokens).toContain("getblockchaininfo");
      expect(tokens).toContain("z_getbalance");
      expect(tokens).toContain("z_sendmany");
      expect(tokens).toContain("/rest/");
    });

    it("MigrationAnalyzer detects RPC calls in TypeScript/JavaScript and Python", async () => {
      const mod = await loadOpaqueModule("src/server/migration/migrationAnalyzer.ts");
      const Analyzer = getExportedCtor(mod, "MigrationAnalyzer");
      const analyzer = new Analyzer();

      const tsCode = readFileSync(
        path.join(REPO_ROOT, "tests/fixtures/e2e/legacy-node-app/src/wallet.ts"),
        "utf8",
      );
      const pyCode = readFileSync(
        path.join(REPO_ROOT, "tests/fixtures/e2e/legacy-node-app/scripts/payout.py"),
        "utf8",
      );

      const tsReport = callMethod<Record<string, unknown>>(analyzer, "analyzeLegacyInput", tsCode);
      const pyReport = callMethod<Record<string, unknown>>(analyzer, "analyzeLegacyInput", pyCode);
      const tsTokens = (tsReport.findings as Array<{ token: string }>).map((f) => f.token);
      const pyTokens = (pyReport.findings as Array<{ token: string }>).map((f) => f.token);
      expect(tsTokens).toContain("getblock");
      expect(tsTokens).toContain("z_shieldcoinbase");
      expect(pyTokens).toContain("z_listunspent");
      expect(pyTokens).toContain("getaddressdeltas");
    });

    it("MigrationAnalyzer detects RPC calls in Go and Rust", async () => {
      const mod = await loadOpaqueModule("src/server/migration/migrationAnalyzer.ts");
      const Analyzer = getExportedCtor(mod, "MigrationAnalyzer");
      const analyzer = new Analyzer();

      const goCode = readFileSync(
        path.join(REPO_ROOT, "tests/fixtures/e2e/legacy-node-app/cmd/watcher/main.go"),
        "utf8",
      );
      const rsCode = readFileSync(
        path.join(REPO_ROOT, "tests/fixtures/e2e/legacy-node-app/src/lib.rs"),
        "utf8",
      );

      const goTokens = (
        callMethod<Record<string, unknown>>(analyzer, "analyzeLegacyInput", goCode)
          .findings as Array<{ token: string }>
      ).map((f) => f.token);
      const rsTokens = (
        callMethod<Record<string, unknown>>(analyzer, "analyzeLegacyInput", rsCode)
          .findings as Array<{ token: string }>
      ).map((f) => f.token);
      expect(goTokens).toContain("getpeerinfo");
      expect(rsTokens).toContain("getmempoolinfo");
      expect(rsTokens).toContain("dumpprivkey");
    });

    it("MigrationAnalyzer detects zcash.conf ZMQ and notify hook directives", async () => {
      const mod = await loadOpaqueModule("src/server/migration/migrationAnalyzer.ts");
      const Analyzer = getExportedCtor(mod, "MigrationAnalyzer");
      const analyzer = new Analyzer();
      const conf = readFileSync(
        path.join(REPO_ROOT, "tests/fixtures/e2e/legacy-node-app/zcash.conf"),
        "utf8",
      );
      const report = callMethod<Record<string, unknown>>(analyzer, "analyzeLegacyInput", conf);
      const tokens = (report.findings as Array<{ token: string }>).map((f) => f.token);
      expect(tokens).toContain("zmqpubhashblock");
      expect(tokens.some((t) => t.includes("blocknotify"))).toBe(true);
      expect(tokens.some((t) => t.includes("walletnotify"))).toBe(true);
    });

    it("MigrationAnalyzer flags parameter-level hazards on getblock boolean verbosity and z_shieldcoinbase '*'", async () => {
      const mod = await loadOpaqueModule("src/server/migration/migrationAnalyzer.ts");
      const Analyzer = getExportedCtor(mod, "MigrationAnalyzer");
      const analyzer = new Analyzer();
      const tsCode = readFileSync(
        path.join(REPO_ROOT, "tests/fixtures/e2e/legacy-node-app/src/wallet.ts"),
        "utf8",
      );
      const report = callMethod<Record<string, unknown>>(analyzer, "analyzeLegacyInput", tsCode);
      expect(Number(report.hazardCount ?? 0)).toBeGreaterThanOrEqual(2);
    });
  });

  describe("CLI Directory Scan, SARIF & Smoke Test", () => {
    it("CLI check <file> --format md outputs Markdown migration report", async () => {
      const file = path.join(REPO_ROOT, "tests/fixtures/e2e/legacy-node-app/scripts/sync.sh");
      const res = await runCli(["check", file, "--format", "md"]);
      expect(res.exitCode).toBe(1);
      expect(res.stdout).toContain("Migration Audit Report");
      expect(res.stdout).toContain("z_sendmany");
    });

    it("CLI check <dir> --format json recursively scans directory and outputs valid JSON", async () => {
      const dir = path.join(REPO_ROOT, "tests/fixtures/e2e/legacy-node-app");
      const res = await runCli(["check", dir, "--format", "json"]);
      expect(res.exitCode).toBe(1);
      const parsed = JSON.parse(res.stdout) as {
        scannedFiles?: number;
        totalFindings?: number;
        findings?: unknown[];
      };
      expect(parsed.scannedFiles).toBeGreaterThanOrEqual(6);
      expect(parsed.totalFindings).toBeGreaterThanOrEqual(8);
    });

    it("CLI check <dir> --format sarif outputs valid SARIF v2.1.0 with artifact locations", async () => {
      const dir = path.join(REPO_ROOT, "tests/fixtures/e2e/legacy-node-app");
      const res = await runCli(["check", dir, "--format", "sarif"]);
      expect(res.exitCode).toBe(1);
      const sarif = JSON.parse(res.stdout) as {
        version: string;
        runs: Array<{
          tool: { driver: { rules: unknown[] } };
          results: Array<{ locations: unknown[] }>;
        }>;
      };
      expect(sarif.version).toBe("2.1.0");
      expect(sarif.runs[0]?.tool.driver.rules.length).toBeGreaterThan(0);
      expect(sarif.runs[0]?.results.length).toBeGreaterThan(0);
      expect(sarif.runs[0]?.results[0]?.locations.length).toBeGreaterThan(0);
    });

    it("CLI check exits 0 when no removed RPCs are found", async () => {
      const dir = workspace.createDir();
      const cleanFile = path.join(dir, "healthy.sh");
      writeFileSync(cleanFile, "zcash-cli getblockchaininfo\n", "utf8");
      const res = await runCli(["check", cleanFile, "--format", "json"]);
      expect(res.exitCode).toBe(0);
    });

    it("CLI check --smoke-test probes live read-only Z3 endpoints using allowlisted methods only", async () => {
      const zebraSrv = await startMockZebraServer({ blocks: 1234 });
      const zainoSrv = await startMockZainoServer({ blockHeight: 1234 });
      const zalletSrv = await startMockZalletServer({ scannedHeight: 1234 });
      activeCleanups.push(
        () => zebraSrv.close(),
        () => zainoSrv.close(),
        () => zalletSrv.close(),
      );

      const dir = workspace.createDir();
      const file = path.join(dir, "probe.sh");
      writeFileSync(file, "zcash-cli getblockchaininfo\n", "utf8");

      const res = await runCli([
        "check",
        file,
        "--format",
        "json",
        "--smoke-test",
        "--zebra-url",
        zebraSrv.rpcUrl,
        "--zaino-target",
        zainoSrv.grpcTarget,
        "--zallet-url",
        zalletSrv.rpcUrl,
      ]);
      expect(res.exitCode).toBe(0);
      expect(zebraSrv.recordedMethods).toContain("getblockchaininfo");
      expect(zainoSrv.recordedGrpcMethods).toContain("GetLightdInfo");
      expect(zalletSrv.recordedMethods).toEqual(["getwalletstatus"]);
    });
  });

  describe("Z3-Aware BundleSanitizer", () => {
    it("BundleSanitizer scrubs AGE-SECRET-KEY-1 identities and zip32seedfp1 fingerprints", async () => {
      const mod = await loadOpaqueModule("src/server/bundle/bundleSanitizer.ts");
      const storeMod = await loadOpaqueModule("src/server/store/ringBufferStore.ts");
      const sanitizer = new (getExportedCtor(mod, "BundleSanitizer"))();
      const store = new (getExportedCtor(storeMod, "RingBufferStore"))(4);

      const sample = [
        'encryption_identity = "AGE-SECRET-KEY-1EXAMPLE000000000000000000000000000000000000000000000000000"',
        'legacy_pool_seed_fingerprint = "zip32seedfp1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq"',
      ].join("\n");
      const bundle = callMethod<Record<string, unknown>>(
        sanitizer,
        "generateSupportBundle",
        store,
        {
          "zallet.toml": sample,
        },
      );
      const out = (bundle.sanitizedConfigs as Record<string, string>)["zallet.toml"] ?? "";
      expect(out).not.toContain("AGE-SECRET-KEY-1EXAMPLE");
      expect(out).not.toContain("zip32seedfp1qqqq");
    });

    it("BundleSanitizer scrubs [[rpc.auth]] pwhash, password, user, rpcauth, and quoted whitespace secrets", async () => {
      const mod = await loadOpaqueModule("src/server/bundle/bundleSanitizer.ts");
      const storeMod = await loadOpaqueModule("src/server/store/ringBufferStore.ts");
      const sanitizer = new (getExportedCtor(mod, "BundleSanitizer"))();
      const store = new (getExportedCtor(storeMod, "RingBufferStore"))(4);

      const sample = [
        "[[rpc.auth]]",
        'user = "operator_admin"',
        'pwhash = "salt1234$hmac567890abcdef"',
        'password = "correct horse battery staple"',
        "rpcauth=alice:7d8e9f0a1b2c$deadbeef",
      ].join("\n");
      const bundle = callMethod<Record<string, unknown>>(
        sanitizer,
        "generateSupportBundle",
        store,
        {
          "zallet.toml": sample,
        },
      );
      const out = (bundle.sanitizedConfigs as Record<string, string>)["zallet.toml"] ?? "";
      expect(out).not.toContain("operator_admin");
      expect(out).not.toContain("hmac567890abcdef");
      expect(out).not.toContain("correct horse battery staple");
      expect(out).not.toContain("battery");
      expect(out).not.toContain("deadbeef");
    });

    it("BundleSanitizer scrubs mainnet, testnet, and regtest Zcash keys and addresses", async () => {
      const mod = await loadOpaqueModule("src/server/bundle/bundleSanitizer.ts");
      const storeMod = await loadOpaqueModule("src/server/store/ringBufferStore.ts");
      const sanitizer = new (getExportedCtor(mod, "BundleSanitizer"))();
      const store = new (getExportedCtor(storeMod, "RingBufferStore"))(4);

      const sample = [
        "u_main = u1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
        "u_test = utest1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
        "u_reg = uregtest1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
        "z_main = zs1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
        "z_test = ztestsapling1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
        "vk = uviewregtest1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
        "sk = secret-extended-key-regtest1qqqqqqqqqqqqqqqqqqqq",
      ].join("\n");
      const bundle = callMethod<Record<string, unknown>>(
        sanitizer,
        "generateSupportBundle",
        store,
        {
          "keys.txt": sample,
        },
      );
      const out = (bundle.sanitizedConfigs as Record<string, string>)["keys.txt"] ?? "";
      for (const leak of [
        "u1qqq",
        "utest1qqq",
        "uregtest1qqq",
        "zs1qqq",
        "ztestsapling1qqq",
        "uviewregtest1qqq",
        "secret-extended-key-regtest1qqq",
      ]) {
        expect(out).not.toContain(leak);
      }
    });

    it("BundleSanitizer scrubs PEM blocks, BIP-39 mnemonics, .onion endpoints, and IPv6 addresses", async () => {
      const mod = await loadOpaqueModule("src/server/bundle/bundleSanitizer.ts");
      const storeMod = await loadOpaqueModule("src/server/store/ringBufferStore.ts");
      const sanitizer = new (getExportedCtor(mod, "BundleSanitizer"))({
        redactNetworkAddresses: true,
      });
      const store = new (getExportedCtor(storeMod, "RingBufferStore"))(4);

      const sample = [
        "-----BEGIN AGE ENCRYPTED FILE-----",
        "YWdlLWVuY3J5cHRpb24ub3JnL3YxCi0+IFgyNTUxOSB4eXp3",
        "-----END AGE ENCRYPTED FILE-----",
        'mnemonic = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"',
        "tor = z3cockpitexampleaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.onion:8233",
        "peer = [2001:db8:85a3::8a2e:370:7334]:8233",
      ].join("\n");
      const bundle = callMethod<Record<string, unknown>>(
        sanitizer,
        "generateSupportBundle",
        store,
        {
          "notes.txt": sample,
        },
      );
      const out = (bundle.sanitizedConfigs as Record<string, string>)["notes.txt"] ?? "";
      expect(out).not.toContain("YWdlLWVuY3J5cHRpb24");
      expect(out).not.toContain("abandon abandon abandon");
      expect(out).not.toContain(".onion");
      expect(out).not.toContain("2001:db8:85a3");
    });

    it("BundleSanitizer scrubs snapshot errorMessage secrets without mutating RingBufferStore", async () => {
      const mod = await loadOpaqueModule("src/server/bundle/bundleSanitizer.ts");
      const storeMod = await loadOpaqueModule("src/server/store/ringBufferStore.ts");
      const sanitizer = new (getExportedCtor(mod, "BundleSanitizer"))({
        redactNetworkAddresses: true,
      });
      const store = new (getExportedCtor(storeMod, "RingBufferStore"))(4);

      const snapshot = {
        timestampMs: Date.now(),
        timestampSec: Math.floor(Date.now() / 1000),
        demoMode: false,
        zebra: {
          connectivity: "offline",
          chain: "unknown",
          blocks: 0,
          headers: 0,
          estimatedHeight: 0,
          verificationProgress: 0,
          peerCount: 0,
          mempoolTxCount: 0,
          subversion: "",
          rpcLatencyMs: 10,
          errorMessage:
            "Failed http://user:topsecret@198.51.100.12:8232 Authorization: Basic dXNlcjpwYXNz",
        },
        zaino: {
          connectivity: "offline",
          version: "",
          vendor: "Zaino",
          chainName: "",
          indexedHeight: 0,
          consensusBranchId: "",
          grpcLatencyMs: 5,
          errorMessage: "Dial __cookie__:secretCookie99 failed",
        },
        zallet: {
          connectivity: "degraded",
          errorMessage:
            "Auth rejected for AGE-SECRET-KEY-1EXAMPLE000000000000000000000000000000000000000000000000000",
        },
        indexerLagBlocks: 0,
      };
      callMethod(store, "push", snapshot);

      const bundle = callMethod<Record<string, unknown>>(
        sanitizer,
        "generateSupportBundle",
        store,
        {},
      );
      const outSnap = bundle.latestSnapshot as {
        zebra: { errorMessage?: string };
        zaino: { errorMessage?: string };
        zallet: { errorMessage?: string };
      };
      expect(outSnap.zebra.errorMessage).not.toContain("topsecret");
      expect(outSnap.zebra.errorMessage).not.toContain("dXNlcjpwYXNz");
      expect(outSnap.zaino.errorMessage).not.toContain("secretCookie99");
      expect(outSnap.zallet.errorMessage).not.toContain("AGE-SECRET-KEY-1EXAMPLE");
      // Original stored snapshot must remain unmutated
      expect(snapshot.zebra.errorMessage).toContain("topsecret");
    });
  });

  describe("TOML Corpus Fixtures & Tests", () => {
    it("tests/fixtures/zallet.toml.example exists and sanitizes cleanly", async () => {
      const fixturePath = path.join(REPO_ROOT, "tests/fixtures/zallet.toml.example");
      expect(existsSync(fixturePath)).toBe(true);
      const raw = readFileSync(fixturePath, "utf8");
      const mod = await loadOpaqueModule("src/server/bundle/bundleSanitizer.ts");
      const storeMod = await loadOpaqueModule("src/server/store/ringBufferStore.ts");
      const sanitizer = new (getExportedCtor(mod, "BundleSanitizer"))({
        redactNetworkAddresses: true,
      });
      const store = new (getExportedCtor(storeMod, "RingBufferStore"))(4);
      const bundle = callMethod<Record<string, unknown>>(
        sanitizer,
        "generateSupportBundle",
        store,
        {
          "zallet.toml": raw,
        },
      );
      expect(Number(bundle.redactedFieldCount)).toBeGreaterThan(0);
      const cleaned = (bundle.sanitizedConfigs as Record<string, string>)["zallet.toml"] ?? "";
      expect(cleaned).not.toMatch(/AGE-SECRET-KEY-1[A-Z0-9]{10,}/);
    });

    it("tests/fixtures/zaino.toml.example exists and sanitizes cleanly", async () => {
      const fixturePath = path.join(REPO_ROOT, "tests/fixtures/zaino.toml.example");
      expect(existsSync(fixturePath)).toBe(true);
      const raw = readFileSync(fixturePath, "utf8");
      const mod = await loadOpaqueModule("src/server/bundle/bundleSanitizer.ts");
      const storeMod = await loadOpaqueModule("src/server/store/ringBufferStore.ts");
      const sanitizer = new (getExportedCtor(mod, "BundleSanitizer"))({
        redactNetworkAddresses: true,
      });
      const store = new (getExportedCtor(storeMod, "RingBufferStore"))(4);
      const bundle = callMethod<Record<string, unknown>>(
        sanitizer,
        "generateSupportBundle",
        store,
        {
          "zaino.toml": raw,
        },
      );
      const cleaned = (bundle.sanitizedConfigs as Record<string, string>)["zaino.toml"] ?? "";
      expect(cleaned.length).toBeGreaterThan(0);
      expect(cleaned).not.toMatch(/198\.51\.100\.\d+/);
    });

    it("tests/fixtures/zebrad.toml exists and sanitizes cleanly", async () => {
      const fixturePath = path.join(REPO_ROOT, "tests/fixtures/zebrad.toml");
      expect(existsSync(fixturePath)).toBe(true);
      const raw = readFileSync(fixturePath, "utf8");
      const mod = await loadOpaqueModule("src/server/bundle/bundleSanitizer.ts");
      const storeMod = await loadOpaqueModule("src/server/store/ringBufferStore.ts");
      const sanitizer = new (getExportedCtor(mod, "BundleSanitizer"))({
        redactNetworkAddresses: true,
      });
      const store = new (getExportedCtor(storeMod, "RingBufferStore"))(4);
      const bundle = callMethod<Record<string, unknown>>(
        sanitizer,
        "generateSupportBundle",
        store,
        {
          "zebrad.toml": raw,
        },
      );
      const cleaned = (bundle.sanitizedConfigs as Record<string, string>)["zebrad.toml"] ?? "";
      expect(cleaned.length).toBeGreaterThan(0);
      expect(cleaned).not.toMatch(/203\.0\.113\.\d+/);
    });

    it("BundleSanitizer preserves TOML section headers and loopback addresses on sample E2E TOMLs", async () => {
      const zalletRaw = readFileSync(
        path.join(REPO_ROOT, "tests/fixtures/e2e/sample-zallet.toml"),
        "utf8",
      );
      const mod = await loadOpaqueModule("src/server/bundle/bundleSanitizer.ts");
      const storeMod = await loadOpaqueModule("src/server/store/ringBufferStore.ts");
      const sanitizer = new (getExportedCtor(mod, "BundleSanitizer"))({
        redactNetworkAddresses: true,
      });
      const store = new (getExportedCtor(storeMod, "RingBufferStore"))(4);
      const bundle = callMethod<Record<string, unknown>>(
        sanitizer,
        "generateSupportBundle",
        store,
        {
          "sample-zallet.toml": zalletRaw,
        },
      );
      const cleaned =
        (bundle.sanitizedConfigs as Record<string, string>)["sample-zallet.toml"] ?? "";
      expect(cleaned).toContain("[keystore]");
      expect(cleaned).toContain("127.0.0.1:28232");
      expect(cleaned).not.toContain("correct horse battery staple");
      expect(cleaned).not.toContain("198.51.100.24");
      expect(cleaned).not.toContain(".onion");
    });

    it("POST /api/v1/bundle accepts and scrubs all three Z3 TOML fixtures over HTTP", async () => {
      const cockpit = await startCockpitProcess({ DEMO_MODE: "true" });
      activeCleanups.push(() => cockpit.stop());

      const res = await fetch(`${cockpit.baseUrl}/api/v1/bundle`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          configFiles: [
            {
              name: "zallet.toml",
              content: readFileSync(
                path.join(REPO_ROOT, "tests/fixtures/e2e/sample-zallet.toml"),
                "utf8",
              ),
            },
            {
              name: "zaino.toml",
              content: readFileSync(
                path.join(REPO_ROOT, "tests/fixtures/e2e/sample-zaino.toml"),
                "utf8",
              ),
            },
            {
              name: "zebrad.toml",
              content: readFileSync(
                path.join(REPO_ROOT, "tests/fixtures/e2e/sample-zebrad.toml"),
                "utf8",
              ),
            },
          ],
          redactNetworkAddresses: true,
        }),
      });
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).not.toContain("AGE-SECRET-KEY-1EXAMPLE");
      expect(body).not.toContain("synthetic validator secret phrase");
      expect(body).not.toContain("198.51.100.77");
      expect(body).not.toContain(".onion");
    });
  });
});
