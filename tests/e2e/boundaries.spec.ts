import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createTempWorkspace,
  REPO_ROOT,
  runCli,
  runCommand,
  startCockpitProcess,
} from "./helpers/cockpitHarness.ts";
import {
  allocateFreePort,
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

describe("Boundary and Negative Cases", () => {
  describe("Build & Font Dependencies (Boundaries)", () => {
    it("package.json rejects copyleft/proprietary license declarations", () => {
      const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
        license: string;
      };
      expect(pkg.license).not.toMatch(/GPL|AGPL|SSPL|BSL|UNLICENSED/i);
    });

    it("check:licenses command fails when an isolated project declares GPL-3.0 dependency", async () => {
      const dir = workspace.createDir();
      writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({ name: "bad-lic", version: "1.0.0", license: "GPL-3.0" }),
        "utf8",
      );
      const res = await runCommand(
        "npx",
        [
          "license-checker-rseidelsohn",
          "--production",
          "--onlyAllow",
          "MIT;Apache-2.0;ISC;BSD-2-Clause;BSD-3-Clause;0BSD;CC0-1.0;Unlicense;OFL-1.1",
        ],
        { cwd: dir, timeoutMs: 20_000 },
      );
      expect(res.exitCode).not.toBe(0);
    });

    it("fontsource OFL-1.1 requirement is explicitly included in check:licenses script", () => {
      const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
        scripts: Record<string, string>;
      };
      const script = pkg.scripts["check:licenses"] ?? "";
      expect(script).toContain("OFL-1.1");
      expect(script).toContain("--production");
    });

    it("Node runtime version satisfies engines.node >= 22", () => {
      const major = Number(process.versions.node.split(".")[0]);
      expect(major).toBeGreaterThanOrEqual(22);
    });

    it("package.json declares private: false for public npm CLI distribution", () => {
      const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
        private: boolean;
      };
      expect(pkg.private).toBe(false);
    });
  });

  describe("Server TypeScript Config (Boundaries)", () => {
    it("tsconfig.server.json excludes src/web React files from dist/web compilation", () => {
      const cfg = JSON.parse(
        readFileSync(path.join(REPO_ROOT, "tsconfig.server.json"), "utf8"),
      ) as {
        include: string[];
      };
      expect(cfg.include.some((p) => p.includes("src/web"))).toBe(false);
      expect(existsSync(path.join(REPO_ROOT, "dist/web/App.js"))).toBe(false);
    });

    it("strict + noUncheckedIndexedAccess flags unsafe indexed access on temp TS file", async () => {
      const dir = workspace.createDir();
      writeFileSync(
        path.join(dir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            target: "ES2023",
            module: "ESNext",
            moduleResolution: "Bundler",
            strict: true,
            noUncheckedIndexedAccess: true,
            noEmit: true,
          },
          include: ["./bad.ts"],
        }),
        "utf8",
      );
      writeFileSync(
        path.join(dir, "bad.ts"),
        "const arr: string[] = ['a'];\nexport const len: number = arr[0].length;\n",
        "utf8",
      );
      const res = await runCommand(
        path.join(REPO_ROOT, "node_modules/.bin/tsc"),
        ["-p", path.join(dir, "tsconfig.json")],
        {
          cwd: dir,
        },
      );
      expect(res.exitCode).not.toBe(0);
    });

    it("tsconfig.server.json disables declaration and sourceMap generation", () => {
      const cfg = JSON.parse(
        readFileSync(path.join(REPO_ROOT, "tsconfig.server.json"), "utf8"),
      ) as {
        compilerOptions: Record<string, unknown>;
      };
      expect(cfg.compilerOptions.declaration).toBe(false);
      expect(cfg.compilerOptions.sourceMap).toBe(false);
    });

    it("compiled dist/server/index.js uses .js relative imports exclusively", () => {
      const srvJs = readFileSync(path.join(REPO_ROOT, "dist/server/index.js"), "utf8");
      expect(srvJs).not.toMatch(/from\s+["']\.\/.*\.ts["']/);
    });

    it("compiled dist/server files contain zero CommonJS require() calls", () => {
      const srvJs = readFileSync(path.join(REPO_ROOT, "dist/server/index.js"), "utf8");
      expect(srvJs).not.toMatch(/\brequire\s*\(/);
    });
  });

  describe("Vite Web Build & Shell (Boundaries)", () => {
    it("buildHealthBannerState returns error tone when Zebra connectivity is offline", async () => {
      const appMod = await loadOpaqueModule("src/web/App.tsx");
      const buildState = getExportedFn(appMod, "buildHealthBannerState");
      const state = buildState(
        {
          timestampMs: 1,
          demoMode: false,
          zebra: { connectivity: "offline", blocks: 0, errorMessage: "ECONNREFUSED" },
          zaino: { connectivity: "offline" },
          zallet: { connectivity: "not_configured" },
          indexerLagBlocks: 0,
        },
        false,
      ) as { tone: string; message: string };
      expect(state.tone).toBe("error");
      expect(state.message).toContain("ECONNREFUSED");
    });

    it("buildHealthBannerState treats indexerLagBlocks === 2 as healthy and 3 as warning", async () => {
      const appMod = await loadOpaqueModule("src/web/App.tsx");
      const buildState = getExportedFn(appMod, "buildHealthBannerState");
      const makeSnap = (lag: number) => ({
        timestampMs: 1,
        demoMode: false,
        zebra: { connectivity: "online", blocks: 100 },
        zaino: { connectivity: "online" },
        zallet: { connectivity: "not_configured" },
        indexerLagBlocks: lag,
      });
      expect((buildState(makeSnap(2), false) as { tone: string }).tone).toBe("healthy");
      expect((buildState(makeSnap(3), false) as { tone: string }).tone).toBe("warning");
    });

    it("buildHealthBannerState(null, false) returns neutral tone", async () => {
      const appMod = await loadOpaqueModule("src/web/App.tsx");
      const buildState = getExportedFn(appMod, "buildHealthBannerState");
      const state = buildState(null, false) as { tone: string; isStaticDemo: boolean };
      expect(state.tone).toBe("neutral");
      expect(state.isStaticDemo).toBe(false);
    });

    it("index.html uses inline data:image/svg+xml favicon and zero external links", () => {
      const html = readFileSync(path.join(REPO_ROOT, "index.html"), "utf8");
      expect(html).toContain("data:image/svg+xml");
      const withoutSvgNs = html.replace(/http:\/\/www\.w3\.org\/2000\/svg/g, "");
      expect(withoutSvgNs).not.toMatch(/https?:\/\//i);
    });

    it("vite.config.ts disables sourcemaps and emits zero .map files in dist/web", () => {
      const cfg = readFileSync(path.join(REPO_ROOT, "vite.config.ts"), "utf8");
      expect(cfg).toContain("sourcemap: false");
      const webAssets = existsSync(path.join(REPO_ROOT, "dist/web/assets"))
        ? readdirSync(path.join(REPO_ROOT, "dist/web/assets"))
        : [];
      expect(webAssets.some((f) => f.endsWith(".map"))).toBe(false);
    });
  });

  describe("Vitest Configuration (Boundaries)", () => {
    it("vitest run fails with non-zero exit code on missing test target", async () => {
      const res = await runCommand("npx", [
        "vitest",
        "run",
        "tests/does-not-exist-anywhere.test.ts",
      ]);
      expect(res.exitCode).not.toBe(0);
    });

    it("vitest.config.ts does not include .spec.ts files", () => {
      const cfg = readFileSync(path.join(REPO_ROOT, "vitest.config.ts"), "utf8");
      expect(cfg).not.toContain(".spec.");
    });

    it("running vitest on tests/core.test.ts twice consecutively yields consistent pass", async () => {
      const r1 = await runCommand("npx", ["vitest", "run", "tests/core.test.ts"]);
      const r2 = await runCommand("npx", ["vitest", "run", "tests/core.test.ts"]);
      expect(r1.exitCode).toBe(0);
      expect(r2.exitCode).toBe(0);
    });

    it("tests/core.test.ts contains zero node:assert imports", () => {
      const core = readFileSync(path.join(REPO_ROOT, "tests/core.test.ts"), "utf8");
      expect(core).not.toContain("node:assert");
    });

    it("tests/e2e/vitest.config.ts uses isolated forks pool", () => {
      const cfg = readFileSync(path.join(REPO_ROOT, "tests/e2e/vitest.config.ts"), "utf8");
      expect(cfg).toContain('pool: "forks"');
    });
  });

  describe("Multi-Stage Dockerfile Prune (Boundaries)", () => {
    it("Dockerfile contains zero hardcoded passwords or tokens", () => {
      const df = readFileSync(path.join(REPO_ROOT, "Dockerfile"), "utf8");
      expect(df).not.toMatch(/password|secret|token|cookie/i);
    });

    it("Dockerfile sets NODE_ENV=production and COCKPIT_HOST=0.0.0.0", () => {
      const df = readFileSync(path.join(REPO_ROOT, "Dockerfile"), "utf8");
      expect(df).toContain("ENV NODE_ENV=production");
      expect(df).toContain("ENV COCKPIT_HOST=0.0.0.0");
    });

    it("Dockerfile COCKPIT_PORT matches EXPOSE 8088", () => {
      const df = readFileSync(path.join(REPO_ROOT, "Dockerfile"), "utf8");
      expect(df).toContain("ENV COCKPIT_PORT=8088");
      expect(df).toContain("EXPOSE 8088");
    });

    it("docker-compose.probe.yml restricts writable scratch to tmpfs /tmp and binds localhost only", () => {
      const compose = readFileSync(path.join(REPO_ROOT, "docker-compose.probe.yml"), "utf8");
      expect(compose).toContain("tmpfs:");
      expect(compose).toContain("- /tmp");
      expect(compose).toContain("127.0.0.1:8088:8088");
    });

    it("docker-compose.probe.yml never enables privileged mode", () => {
      const compose = readFileSync(path.join(REPO_ROOT, "docker-compose.probe.yml"), "utf8");
      expect(compose).not.toContain("privileged: true");
    });
  });

  describe("Repository Secret Scanner (Boundaries)", () => {
    it("check-secrets.sh fails when a tracked file contains a workstation path", async () => {
      const dir = workspace.createDir();
      await runCommand("git", ["init"], { cwd: dir });
      mkdirSync(path.join(dir, "scripts"), { recursive: true });
      writeFileSync(
        path.join(dir, "scripts/check-secrets.sh"),
        readFileSync(path.join(REPO_ROOT, "scripts/check-secrets.sh"), "utf8"),
        { mode: 0o755 },
      );
      const sampleHostPath = ["", "home", "operator_box", "zebrad.toml"].join("/");
      writeFileSync(path.join(dir, "leak.txt"), `path=${sampleHostPath}\n`, "utf8");
      const res = await runCommand("bash", ["scripts/check-secrets.sh"], { cwd: dir });
      expect(res.exitCode).not.toBe(0);
    });

    it("check-secrets.sh fails when a tracked file contains a third-party API token", async () => {
      const dir = workspace.createDir();
      await runCommand("git", ["init"], { cwd: dir });
      mkdirSync(path.join(dir, "scripts"), { recursive: true });
      writeFileSync(
        path.join(dir, "scripts/check-secrets.sh"),
        readFileSync(path.join(REPO_ROOT, "scripts/check-secrets.sh"), "utf8"),
        { mode: 0o755 },
      );
      const sampleToken = `ghp_${"a1b2c3d4".repeat(4)}`;
      writeFileSync(path.join(dir, "token.txt"), `${sampleToken}\n`, "utf8");
      const res = await runCommand("bash", ["scripts/check-secrets.sh"], { cwd: dir });
      expect(res.exitCode).not.toBe(0);
    });

    it("check-secrets.sh fails when src/ contains an AGE-SECRET-KEY-1 credential", async () => {
      const dir = workspace.createDir();
      await runCommand("git", ["init"], { cwd: dir });
      mkdirSync(path.join(dir, "scripts"), { recursive: true });
      mkdirSync(path.join(dir, "src"), { recursive: true });
      writeFileSync(
        path.join(dir, "scripts/check-secrets.sh"),
        readFileSync(path.join(REPO_ROOT, "scripts/check-secrets.sh"), "utf8"),
        { mode: 0o755 },
      );
      writeFileSync(
        path.join(dir, "src/leaked.ts"),
        'export const k = "AGE-SECRET-KEY-1EXAMPLE0000000000000000000000";\n',
        "utf8",
      );
      const res = await runCommand("bash", ["scripts/check-secrets.sh"], { cwd: dir });
      expect(res.exitCode).not.toBe(0);
    });

    it("check-secrets.sh fails when src/ contains a PEM private key header", async () => {
      const dir = workspace.createDir();
      await runCommand("git", ["init"], { cwd: dir });
      mkdirSync(path.join(dir, "scripts"), { recursive: true });
      mkdirSync(path.join(dir, "src"), { recursive: true });
      writeFileSync(
        path.join(dir, "scripts/check-secrets.sh"),
        readFileSync(path.join(REPO_ROOT, "scripts/check-secrets.sh"), "utf8"),
        { mode: 0o755 },
      );
      writeFileSync(
        path.join(dir, "src/key.pem"),
        "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg==\n-----END PRIVATE KEY-----\n",
        "utf8",
      );
      const res = await runCommand("bash", ["scripts/check-secrets.sh"], { cwd: dir });
      expect(res.exitCode).not.toBe(0);
    });

    it("check-secrets.sh fails when a root config contains an unredacted rpcpassword", async () => {
      const dir = workspace.createDir();
      await runCommand("git", ["init"], { cwd: dir });
      mkdirSync(path.join(dir, "scripts"), { recursive: true });
      writeFileSync(
        path.join(dir, "scripts/check-secrets.sh"),
        readFileSync(path.join(REPO_ROOT, "scripts/check-secrets.sh"), "utf8"),
        { mode: 0o755 },
      );
      writeFileSync(path.join(dir, "zcash.conf"), "rpcpassword=supersecretvalue123\n", "utf8");
      const res = await runCommand("bash", ["scripts/check-secrets.sh"], { cwd: dir });
      expect(res.exitCode).not.toBe(0);
    });
  });

  describe("GitHub Actions CI Gates (Boundaries)", () => {
    const scanScript = `
      import fs from "node:fs";
      import path from "node:path";
      const root = process.argv[1];
      const textExts = new Set([".html", ".js", ".mjs", ".css", ".svg", ".json", ".webmanifest"]);
      const allowedJsHttps = [/^https:\\/\\/react\\.dev\\/errors\\/?$/];
      const allowedJsHttp = [/^http:\\/\\/www\\.w3\\.org\\//, /^http:\\/\\/(127\\.0\\.0\\.1|localhost)(:\\d+)?(\\/|$)/];
      const bannedDomains = ["fonts.googleapis.com", "fonts.gstatic.com", "unpkg.com", "cdn.jsdelivr.net"];
      const violations = [];
      for (const name of fs.readdirSync(root)) {
        const file = path.join(root, name);
        const ext = path.extname(file).toLowerCase();
        if (!textExts.has(ext)) continue;
        const content = fs.readFileSync(file, "utf8");
        const isJs = ext === ".js" || ext === ".mjs";
        for (const d of bannedDomains) if (content.includes(d)) violations.push(d);
        if (ext === ".html" && /(?:src|href)\\s*=\\s*["']\\s*\\/\\//i.test(content)) violations.push("proto-rel");
        if (ext === ".css" && content.includes("data:font/")) violations.push("data:font/");
        for (const m of content.matchAll(/https:\\/\\/[^\\s"'\`<>\\\\)}\\]]+/gi)) {
          if (!isJs || !allowedJsHttps.some((r) => r.test(m[0]))) violations.push(m[0]);
        }
        for (const m of content.matchAll(/http:\\/\\/[^\\s"'\`<>\\\\)}\\]]+/gi)) {
          if (isJs && allowedJsHttp.some((r) => r.test(m[0]))) continue;
          violations.push(m[0]);
        }
      }
      if (violations.length) { console.error(violations.join(",")); process.exit(1); }
    `;

    it("CI scanner rejects HTML referencing fonts.googleapis.com", async () => {
      const dir = workspace.createDir();
      writeFileSync(
        path.join(dir, "index.html"),
        '<link href="https://fonts.googleapis.com/css2?family=Inter" />',
        "utf8",
      );
      const res = await runCommand(process.execPath, [
        "--input-type=module",
        "-e",
        scanScript,
        dir,
      ]);
      expect(res.exitCode).toBe(1);
    });

    it("CI scanner rejects CSS containing inlined data:font/ URI", async () => {
      const dir = workspace.createDir();
      writeFileSync(
        path.join(dir, "app.css"),
        '@font-face { src: url("data:font/woff2;base64,AAAA"); }',
        "utf8",
      );
      const res = await runCommand(process.execPath, [
        "--input-type=module",
        "-e",
        scanScript,
        dir,
      ]);
      expect(res.exitCode).toBe(1);
    });

    it("CI scanner rejects HTML with protocol-relative //cdn link", async () => {
      const dir = workspace.createDir();
      writeFileSync(
        path.join(dir, "index.html"),
        '<script src="//cdn.example.net/app.js"></script>',
        "utf8",
      );
      const res = await runCommand(process.execPath, [
        "--input-type=module",
        "-e",
        scanScript,
        dir,
      ]);
      expect(res.exitCode).toBe(1);
    });

    it("CI scanner allows react.dev/errors and localhost URLs inside JS bundles", async () => {
      const dir = workspace.createDir();
      writeFileSync(
        path.join(dir, "bundle.js"),
        'const r="https://react.dev/errors/"; const l="http://127.0.0.1:8088";',
        "utf8",
      );
      const res = await runCommand(process.execPath, [
        "--input-type=module",
        "-e",
        scanScript,
        dir,
      ]);
      expect(res.exitCode).toBe(0);
    });

    it("CI scanner rejects external http:// telemetry endpoint inside JS bundle", async () => {
      const dir = workspace.createDir();
      writeFileSync(
        path.join(dir, "bundle.js"),
        'fetch("http://telemetry.example.com/collect");',
        "utf8",
      );
      const res = await runCommand(process.execPath, [
        "--input-type=module",
        "-e",
        scanScript,
        dir,
      ]);
      expect(res.exitCode).toBe(1);
    });
  });

  describe("Shared Contracts & Read-Only Guards (Boundaries)", () => {
    it("assertReadOnlyMethod rejects empty and whitespace-only methods", async () => {
      const contracts = await loadOpaqueModule("src/shared/contracts.ts");
      const assertFn = getExportedFn(contracts, "assertReadOnlyMethod");
      const zebraMethods = contracts.READ_ONLY_ZEBRA_METHODS as readonly string[];
      expect(() => assertFn("", zebraMethods, "Zebra")).toThrow(/SECURITY_READ_ONLY_VIOLATION/);
      expect(() => assertFn("   ", zebraMethods, "Zebra")).toThrow(/SECURITY_READ_ONLY_VIOLATION/);
    });

    it("assertReadOnlyMethod is case-sensitive and rejects GETBLOCKCHAININFO", async () => {
      const contracts = await loadOpaqueModule("src/shared/contracts.ts");
      const assertFn = getExportedFn(contracts, "assertReadOnlyMethod");
      const zebraMethods = contracts.READ_ONLY_ZEBRA_METHODS as readonly string[];
      expect(() => assertFn("GETBLOCKCHAININFO", zebraMethods, "Zebra")).toThrow(
        /SECURITY_READ_ONLY_VIOLATION/,
      );
    });

    it("assertReadOnlyMethod rejects prototype chain property names", async () => {
      const contracts = await loadOpaqueModule("src/shared/contracts.ts");
      const assertFn = getExportedFn(contracts, "assertReadOnlyMethod");
      const zebraMethods = contracts.READ_ONLY_ZEBRA_METHODS as readonly string[];
      for (const protoKey of ["toString", "constructor", "__proto__", "valueOf"]) {
        expect(() => assertFn(protoKey, zebraMethods, "Zebra")).toThrow(
          /SECURITY_READ_ONLY_VIOLATION/,
        );
      }
    });

    it("assertReadOnlyMethod rejects getinfo and z_sendmany on READ_ONLY_ZALLET_METHODS", async () => {
      const contracts = await loadOpaqueModule("src/shared/contracts.ts");
      const assertFn = getExportedFn(contracts, "assertReadOnlyMethod");
      const zalletMethods = contracts.READ_ONLY_ZALLET_METHODS as readonly string[];
      expect(() => assertFn("getinfo", zalletMethods, "Zallet")).toThrow(
        /SECURITY_READ_ONLY_VIOLATION/,
      );
      expect(() => assertFn("z_sendmany", zalletMethods, "Zallet")).toThrow(
        /SECURITY_READ_ONLY_VIOLATION/,
      );
    });

    it("assertReadOnlyMethod rejects write methods on READ_ONLY_ZAINO_METHODS", async () => {
      const contracts = await loadOpaqueModule("src/shared/contracts.ts");
      const assertFn = getExportedFn(contracts, "assertReadOnlyMethod");
      const zainoMethods = contracts.READ_ONLY_ZAINO_METHODS as readonly string[];
      expect(() => assertFn("SendTransaction", zainoMethods, "Zaino")).toThrow(
        /SECURITY_READ_ONLY_VIOLATION/,
      );
    });
  });

  describe("Zaino gRPC & JSON-RPC Client (Boundaries)", () => {
    it("ZainoGrpcClient returns not_configured when grpcTarget is empty", async () => {
      const mod = await loadOpaqueModule("src/server/clients/zainoClient.ts");
      const client = new (getExportedCtor(mod, "ZainoGrpcClient"))({ grpcTarget: "" });
      const status = await callMethod<Promise<Record<string, unknown>>>(client, "pollStatus");
      expect(status.connectivity).toBe("not_configured");
      expect(status.indexedHeight).toBe(0);
    });

    it("ZainoGrpcClient maps unreachable port to offline with errorMessage", async () => {
      const deadPort = await allocateFreePort();
      const mod = await loadOpaqueModule("src/server/clients/zainoClient.ts");
      const client = new (getExportedCtor(mod, "ZainoGrpcClient"))({
        grpcTarget: `127.0.0.1:${deadPort}`,
        timeoutMs: 500,
      });
      const status = await callMethod<Promise<Record<string, unknown>>>(client, "pollStatus");
      expect(status.connectivity).toBe("offline");
      expect(typeof status.errorMessage).toBe("string");
      if (typeof client.close === "function") callMethod(client, "close");
    });

    it("ZainoGrpcClient maps gRPC deadline exceeded to offline", async () => {
      const zainoSrv = await startMockZainoServer({ blockHeight: 100, delayMs: 600 });
      activeCleanups.push(() => zainoSrv.close());
      const mod = await loadOpaqueModule("src/server/clients/zainoClient.ts");
      const client = new (getExportedCtor(mod, "ZainoGrpcClient"))({
        grpcTarget: zainoSrv.grpcTarget,
        timeoutMs: 120,
      });
      const status = await callMethod<Promise<Record<string, unknown>>>(client, "pollStatus");
      expect(status.connectivity).toBe("offline");
      if (typeof client.close === "function") callMethod(client, "close");
    });

    it("ZainoGrpcClient maps gRPC INTERNAL error status to offline", async () => {
      const zainoSrv = await startMockZainoServer({
        grpcErrorCode: 13,
        grpcErrorMessage: "Internal indexer panic",
      });
      activeCleanups.push(() => zainoSrv.close());
      const mod = await loadOpaqueModule("src/server/clients/zainoClient.ts");
      const client = new (getExportedCtor(mod, "ZainoGrpcClient"))({
        grpcTarget: zainoSrv.grpcTarget,
      });
      const status = await callMethod<Promise<Record<string, unknown>>>(client, "pollStatus");
      expect(status.connectivity).toBe("offline");
      expect(String(status.errorMessage)).toContain("Internal indexer panic");
      if (typeof client.close === "function") callMethod(client, "close");
    });

    it("ZainoGrpcClient invokeReadOnly rejects non-allowlisted gRPC methods", async () => {
      const zainoSrv = await startMockZainoServer({ blockHeight: 100 });
      activeCleanups.push(() => zainoSrv.close());
      const mod = await loadOpaqueModule("src/server/clients/zainoClient.ts");
      const client = new (getExportedCtor(mod, "ZainoGrpcClient"))({
        grpcTarget: zainoSrv.grpcTarget,
      });
      await expect(
        callMethod<Promise<unknown>>(client, "invokeReadOnly", "SendTransaction"),
      ).rejects.toThrow(/SECURITY_READ_ONLY_VIOLATION/);
      if (typeof client.close === "function") callMethod(client, "close");
    });
  });

  describe("Zebra RPC, Cookie, Health & Metrics (Boundaries)", () => {
    it("ZebraRpcClient handles missing ZEBRA_COOKIE_PATH cleanly without crashing", async () => {
      const zebraSrv = await startMockZebraServer({ expectedAuthHeader: "Basic dGVzdDp0ZXN0" });
      activeCleanups.push(() => zebraSrv.close());
      const mod = await loadOpaqueModule("src/server/clients/zebraClient.ts");
      const client = new (getExportedCtor(mod, "ZebraRpcClient"))({
        rpcUrl: zebraSrv.rpcUrl,
        cookiePath: path.join(workspace.createDir(), "missing.cookie"),
      });
      const status = await callMethod<Promise<Record<string, unknown>>>(client, "pollStatus");
      expect(["offline", "degraded"]).toContain(status.connectivity);
    });

    it("ZebraRpcClient picks up rotated .cookie file on subsequent polls", async () => {
      const dir = workspace.createDir();
      const cookiePath = path.join(dir, ".cookie");
      const c1 = "__cookie__:firstToken111";
      const c2 = "__cookie__:secondToken222";
      writeFileSync(cookiePath, c1, "utf8");

      const zebraSrv = await startMockZebraServer({
        expectedAuthHeader: `Basic ${Buffer.from(c1).toString("base64")}`,
        blocks: 101,
      });
      activeCleanups.push(() => zebraSrv.close());

      const mod = await loadOpaqueModule("src/server/clients/zebraClient.ts");
      const client = new (getExportedCtor(mod, "ZebraRpcClient"))({
        rpcUrl: zebraSrv.rpcUrl,
        cookiePath,
      });

      const s1 = await callMethod<Promise<Record<string, unknown>>>(client, "pollStatus");
      expect(s1.connectivity).toBe("online");

      writeFileSync(cookiePath, c2, "utf8");
      zebraSrv.update({
        expectedAuthHeader: `Basic ${Buffer.from(c2).toString("base64")}`,
        blocks: 102,
      });

      const s2 = await callMethod<Promise<Record<string, unknown>>>(client, "pollStatus");
      expect(s2.connectivity).toBe("online");
      expect(s2.blocks).toBe(102);
    });

    it("ZebraRpcClient maps HTTP 500 RPC response to offline", async () => {
      const zebraSrv = await startMockZebraServer({ rpcStatusOverride: 500 });
      activeCleanups.push(() => zebraSrv.close());
      const mod = await loadOpaqueModule("src/server/clients/zebraClient.ts");
      const client = new (getExportedCtor(mod, "ZebraRpcClient"))({ rpcUrl: zebraSrv.rpcUrl });
      const status = await callMethod<Promise<Record<string, unknown>>>(client, "pollStatus");
      expect(status.connectivity).toBe("offline");
    });

    it("parsePrometheusCounters ignores malformed lines, comments, and NaN tokens", async () => {
      const mod = await loadOpaqueModule("src/server/clients/zebraClient.ts");
      const parse = getExportedFn(mod, "parsePrometheusCounters");
      const raw = [
        "# TYPE x counter",
        "",
        "broken_line_without_value",
        "not_a_number NaN 1735689600000",
        "valid_scientific 1.5e3 1735689600000",
      ].join("\n");
      const parsed = parse(raw) as Record<string, number>;
      expect(parsed["broken_line_without_value"]).toBeUndefined();
      expect(parsed["not_a_number"]).toBeUndefined();
      expect(parsed["valid_scientific"]).toBe(1500);
    });

    it("ZebraRpcClient callReadOnly rejects sendtoaddress before HTTP dispatch", async () => {
      const zebraSrv = await startMockZebraServer();
      activeCleanups.push(() => zebraSrv.close());
      const mod = await loadOpaqueModule("src/server/clients/zebraClient.ts");
      const client = new (getExportedCtor(mod, "ZebraRpcClient"))({ rpcUrl: zebraSrv.rpcUrl });
      await expect(
        callMethod<Promise<unknown>>(client, "callReadOnly", "sendtoaddress"),
      ).rejects.toThrow(/SECURITY_READ_ONLY_VIOLATION/);
      expect(zebraSrv.recordedMethods.length).toBe(0);
    });
  });

  describe("Zallet RPC & Auth Hardening (Boundaries)", () => {
    it("ZalletRpcClient returns not_configured when rpcUrl is empty or whitespace", async () => {
      const mod = await loadOpaqueModule("src/server/clients/zalletClient.ts");
      const client = new (getExportedCtor(mod, "ZalletRpcClient"))({ rpcUrl: "   " });
      const status = await callMethod<Promise<Record<string, unknown>>>(client, "pollStatus");
      expect(status.connectivity).toBe("not_configured");
    });

    it("ZalletRpcClient maps HTTP 403 forbidden response to degraded", async () => {
      const zalletSrv = await startMockZalletServer({ httpStatusOverride: 403 });
      activeCleanups.push(() => zalletSrv.close());
      const mod = await loadOpaqueModule("src/server/clients/zalletClient.ts");
      const client = new (getExportedCtor(mod, "ZalletRpcClient"))({ rpcUrl: zalletSrv.rpcUrl });
      const status = await callMethod<Promise<Record<string, unknown>>>(client, "pollStatus");
      expect(["degraded", "offline"]).toContain(status.connectivity);
      expect(status.connectivity).toBe("degraded");
    });

    it("ZalletRpcClient maps HTTP 500 or connection refused to offline", async () => {
      const deadPort = await allocateFreePort();
      const mod = await loadOpaqueModule("src/server/clients/zalletClient.ts");
      const client = new (getExportedCtor(mod, "ZalletRpcClient"))({
        rpcUrl: `http://127.0.0.1:${deadPort}`,
        timeoutMs: 300,
      });
      const status = await callMethod<Promise<Record<string, unknown>>>(client, "pollStatus");
      expect(status.connectivity).toBe("offline");
    });

    it("ZalletRpcClient scrubs embedded credentials or cookie tokens from errorMessage", async () => {
      const mod = await loadOpaqueModule("src/server/clients/zalletClient.ts");
      const client = new (getExportedCtor(mod, "ZalletRpcClient"))({
        rpcUrl: "http://zalletuser:superSecretZalletPass@127.0.0.1:1/rpc",
        timeoutMs: 300,
      });
      const status = await callMethod<Promise<Record<string, unknown>>>(client, "pollStatus");
      expect(String(status.errorMessage ?? "")).not.toContain("superSecretZalletPass");
    });

    it("ZalletRpcClient callReadOnly rejects getinfo and z_sendmany", async () => {
      const zalletSrv = await startMockZalletServer();
      activeCleanups.push(() => zalletSrv.close());
      const mod = await loadOpaqueModule("src/server/clients/zalletClient.ts");
      const client = new (getExportedCtor(mod, "ZalletRpcClient"))({ rpcUrl: zalletSrv.rpcUrl });
      await expect(callMethod<Promise<unknown>>(client, "callReadOnly", "getinfo")).rejects.toThrow(
        /SECURITY_READ_ONLY_VIOLATION/,
      );
      await expect(
        callMethod<Promise<unknown>>(client, "callReadOnly", "z_sendmany"),
      ).rejects.toThrow(/SECURITY_READ_ONLY_VIOLATION/);
      expect(zalletSrv.recordedMethods.length).toBe(0);
    });
  });

  describe("RingBufferStore & Serialized Z3Poller (Boundaries)", () => {
    it("computeIndexerLag returns 0 when zebraBlocks <= 0", async () => {
      const mod = await loadOpaqueModule("src/server/store/ringBufferStore.ts");
      const computeLag = getExportedFn(mod, "computeIndexerLag");
      expect(computeLag(0, 0)).toBe(0);
      expect(computeLag(-10, 50)).toBe(0);
    });

    it("computeIndexerLag clamps to 0 when zainoHeight > zebraBlocks", async () => {
      const mod = await loadOpaqueModule("src/server/store/ringBufferStore.ts");
      const computeLag = getExportedFn(mod, "computeIndexerLag");
      expect(computeLag(100, 105)).toBe(0);
    });

    it("RingBufferStore throws on non-positive capacity", async () => {
      const mod = await loadOpaqueModule("src/server/store/ringBufferStore.ts");
      const Store = getExportedCtor(mod, "RingBufferStore");
      expect(() => new Store(0)).toThrow();
      expect(() => new Store(-5)).toThrow();
    });

    it("RingBufferStore overwrites oldest snapshots when exceeding capacity", async () => {
      const mod = await loadOpaqueModule("src/server/store/ringBufferStore.ts");
      const Store = getExportedCtor(mod, "RingBufferStore");
      const store = new Store(3);
      for (let i = 1; i <= 5; i += 1) {
        callMethod(store, "push", {
          timestampMs: i * 1000,
          timestampSec: i,
          demoMode: true,
          zebra: { connectivity: "online", blocks: i, rpcLatencyMs: i },
          zaino: { connectivity: "online", indexedHeight: i, grpcLatencyMs: i },
          zallet: { connectivity: "not_configured" },
          indexerLagBlocks: 0,
        });
      }
      expect(callMethod<number>(store, "size")).toBe(3);
      const recent = callMethod<Array<{ timestampSec: number }>>(store, "recent", 10);
      expect(recent.map((r) => r.timestampSec)).toEqual([3, 4, 5]);
    });

    it("Z3Poller stop() halts further polling immediately", async () => {
      const zebraMod = await loadOpaqueModule("src/server/clients/zebraClient.ts");
      const zainoMod = await loadOpaqueModule("src/server/clients/zainoClient.ts");
      const zalletMod = await loadOpaqueModule("src/server/clients/zalletClient.ts");
      const storeMod = await loadOpaqueModule("src/server/store/ringBufferStore.ts");
      const pollerMod = await loadOpaqueModule("src/server/poller/z3Poller.ts");

      const store = new (getExportedCtor(storeMod, "RingBufferStore"))(16);
      const poller = new (getExportedCtor(pollerMod, "Z3Poller"))({
        zebra: new (getExportedCtor(zebraMod, "ZebraRpcClient"))({
          rpcUrl: "http://127.0.0.1:18232",
        }),
        zaino: new (getExportedCtor(zainoMod, "ZainoGrpcClient"))({ grpcTarget: "" }),
        zallet: new (getExportedCtor(zalletMod, "ZalletRpcClient"))({ rpcUrl: "" }),
        store,
        demoMode: true,
        intervalMs: 25,
      });

      callMethod(poller, "start");
      await new Promise((r) => setTimeout(r, 80));
      callMethod(poller, "stop");
      const sizeAtStop = callMethod<number>(store, "size");
      await new Promise((r) => setTimeout(r, 120));
      expect(callMethod<number>(store, "size")).toBe(sizeAtStop);
    });
  });

  describe("Sanitized Z3 Fixtures & Environment Defaults (Boundaries)", () => {
    const getZ3FixtureFiles = (): string[] => {
      const dir = path.join(REPO_ROOT, "tests/fixtures");
      if (!existsSync(dir)) return [];
      return readdirSync(dir)
        .filter((f) => f.startsWith("z3-") && f.endsWith(".json"))
        .map((f) => path.join(dir, f));
    };

    it("z3-*.json fixtures contain zero viewing keys or age private keys", () => {
      const files = getZ3FixtureFiles();
      expect(files.length).toBeGreaterThan(0);
      for (const file of files) {
        const raw = readFileSync(file, "utf8");
        expect(raw).not.toMatch(/uview1|zxviews1|secret-extended-key|AGE-SECRET-KEY-1/);
      }
    });

    it("z3-*.json fixtures contain no negative heights or negative latencies", () => {
      const files = getZ3FixtureFiles();
      expect(files.length).toBeGreaterThan(0);
      for (const file of files) {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
        const walkNums = (obj: unknown) => {
          if (Array.isArray(obj)) obj.forEach(walkNums);
          else if (obj && typeof obj === "object") {
            for (const [k, v] of Object.entries(obj)) {
              if (typeof v === "number" && /height|blocks|latency|lag/i.test(k)) {
                expect(v).toBeGreaterThanOrEqual(0);
              }
              walkNums(v);
            }
          }
        };
        walkNums(parsed);
      }
    });

    it("z3-*.json fixtures use only valid DaemonConnectivity enum values", () => {
      const files = getZ3FixtureFiles();
      expect(files.length).toBeGreaterThan(0);
      const valid = new Set(["online", "syncing", "degraded", "offline", "not_configured"]);
      for (const file of files) {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
        const checkConn = (obj: unknown) => {
          if (Array.isArray(obj)) obj.forEach(checkConn);
          else if (obj && typeof obj === "object") {
            for (const [k, v] of Object.entries(obj)) {
              if (k === "connectivity" && typeof v === "string") {
                expect(valid.has(v)).toBe(true);
              }
              checkConn(v);
            }
          }
        };
        checkConn(parsed);
      }
    });

    it(".env.example leaves secret cookie/RPC auth overrides empty by default", () => {
      const envExample = readFileSync(path.join(REPO_ROOT, ".env.example"), "utf8");
      expect(envExample).not.toMatch(/__cookie__:[A-Za-z0-9]+/);
      expect(envExample).not.toMatch(/password=.+/i);
    });

    it("z3-*.json fixtures contain no trailing parse errors or NaN strings", () => {
      const files = getZ3FixtureFiles();
      expect(files.length).toBeGreaterThan(0);
      for (const file of files) {
        const raw = readFileSync(file, "utf8");
        expect(raw).not.toContain("NaN");
        expect(raw).not.toContain("Infinity");
      }
    });
  });

  describe("Hono HTTP/SSE API & Static Serving (Boundaries)", () => {
    it("GET /api/v1/history?window=invalid returns HTTP 400", async () => {
      const cockpit = await startCockpitProcess({ DEMO_MODE: "true" });
      activeCleanups.push(() => cockpit.stop());
      const res = await fetch(`${cockpit.baseUrl}/api/v1/history?window=99d`);
      expect(res.status).toBe(400);
    });

    it("POST /api/v1/migration/check rejects malformed JSON with HTTP 400", async () => {
      const cockpit = await startCockpitProcess({ DEMO_MODE: "true" });
      activeCleanups.push(() => cockpit.stop());
      const res = await fetch(`${cockpit.baseUrl}/api/v1/migration/check`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{bad-json",
      });
      expect(res.status).toBe(400);
    });

    it("POST /api/v1/bundle rejects malformed JSON with HTTP 400", async () => {
      const cockpit = await startCockpitProcess({ DEMO_MODE: "true" });
      activeCleanups.push(() => cockpit.stop());
      const res = await fetch(`${cockpit.baseUrl}/api/v1/bundle`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{bad-json",
      });
      expect(res.status).toBe(400);
    });

    it("GET /api/v1/unknown-route returns 404 while preserving STRICT_CSP_HEADER", async () => {
      const cockpit = await startCockpitProcess({ DEMO_MODE: "true" });
      activeCleanups.push(() => cockpit.stop());
      const res = await fetch(`${cockpit.baseUrl}/api/v1/unknown-route`);
      expect(res.status).toBe(404);
      expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
    });

    it("POST /api/v1/migration/check rejects oversized payload (>512 KB)", async () => {
      const cockpit = await startCockpitProcess({ DEMO_MODE: "true" });
      activeCleanups.push(() => cockpit.stop());
      const huge = "zcash-cli getblockchaininfo\n".repeat(25_000);
      const res = await fetch(`${cockpit.baseUrl}/api/v1/migration/check`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceText: huge }),
      });
      expect([400, 413]).toContain(res.status);
    });
  });

  describe("Public Read-Only Mode & Target Pinning (Boundaries)", () => {
    it("PUBLIC_READONLY_DEMO=true releases SSE connection slots after client abort", async () => {
      const cockpit = await startCockpitProcess({
        DEMO_MODE: "true",
        PUBLIC_READONLY_DEMO: "true",
        PUBLIC_DEMO_MAX_SSE_CLIENTS: "2",
      });
      activeCleanups.push(() => cockpit.stop());

      for (let round = 0; round < 3; round += 1) {
        const ctrl = new AbortController();
        const res = await fetch(`${cockpit.baseUrl}/api/v1/stream`, { signal: ctrl.signal });
        expect(res.status).toBe(200);
        ctrl.abort();
        await new Promise((r) => setTimeout(r, 60));
      }
    });

    it("PUBLIC_READONLY_DEMO=true isolates POST rate limiting per X-Forwarded-For IP", async () => {
      const cockpit = await startCockpitProcess({
        DEMO_MODE: "true",
        PUBLIC_READONLY_DEMO: "true",
        PUBLIC_DEMO_POST_LIMIT: "3",
      });
      activeCleanups.push(() => cockpit.stop());

      for (let i = 0; i < 10; i += 1) {
        await fetch(`${cockpit.baseUrl}/api/v1/migration/check`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.10" },
          body: JSON.stringify({ sourceText: "getblockchaininfo" }),
        });
      }
      const otherIpRes = await fetch(`${cockpit.baseUrl}/api/v1/migration/check`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.20" },
        body: JSON.stringify({ sourceText: "getblockchaininfo" }),
      });
      expect(otherIpRes.status).toBe(200);
    });

    it("PUBLIC_READONLY_DEMO=true blocks RFC1918 private LAN target override on smoke-test", async () => {
      const cockpit = await startCockpitProcess({
        DEMO_MODE: "true",
        PUBLIC_READONLY_DEMO: "true",
      });
      activeCleanups.push(() => cockpit.stop());
      const res = await fetch(`${cockpit.baseUrl}/api/v1/migration/check`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceText: "getblockchaininfo",
          smokeTest: true,
          zebraUrl: "http://10.0.0.1:8232",
        }),
      });
      expect([400, 403]).toContain(res.status);
    });

    it("PUBLIC_READONLY_DEMO=true blocks arbitrary external hostname override on smoke-test", async () => {
      const cockpit = await startCockpitProcess({
        DEMO_MODE: "true",
        PUBLIC_READONLY_DEMO: "true",
      });
      activeCleanups.push(() => cockpit.stop());
      const res = await fetch(`${cockpit.baseUrl}/api/v1/migration/check`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceText: "getblockchaininfo",
          smokeTest: true,
          zainoTarget: "evil.example.org:8137",
        }),
      });
      expect([400, 403]).toContain(res.status);
    });

    it("GET /api/v1/health stays 200 even after POST rate limit triggers 429", async () => {
      const cockpit = await startCockpitProcess({
        DEMO_MODE: "true",
        PUBLIC_READONLY_DEMO: "true",
        PUBLIC_DEMO_POST_LIMIT: "2",
      });
      activeCleanups.push(() => cockpit.stop());
      for (let i = 0; i < 15; i += 1) {
        await fetch(`${cockpit.baseUrl}/api/v1/bundle`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ configFiles: [] }),
        });
      }
      const healthRes = await fetch(`${cockpit.baseUrl}/api/v1/health`);
      expect(healthRes.status).toBe(200);
    });
  });

  describe("RPC Migration Catalog (Boundaries)", () => {
    it("every rule in RPC_MIGRATION_CATALOG has a unique id including Zebra and Zallet rpc.discover", async () => {
      const mod = await loadOpaqueModule("src/server/migration/rpcCatalog.ts");
      const catalog = mod.RPC_MIGRATION_CATALOG as Array<Record<string, unknown>>;
      const ids = catalog.map((r) => String(r.id));
      expect(new Set(ids).size).toBe(catalog.length);
      const discoverEntries = catalog.filter((r) => r.legacyMethod === "rpc.discover");
      expect(discoverEntries.length).toBe(2);
    });

    it("upstreamStatus taxonomy counts across 135 zcashd RPCs sum to exactly 135", async () => {
      const mod = await loadOpaqueModule("src/server/migration/rpcCatalog.ts");
      const catalog = mod.RPC_MIGRATION_CATALOG as Array<Record<string, unknown>>;
      const legacy = catalog.filter(
        (r) =>
          !["zmq_topic", "rest_endpoint", "notify_hook", "zebra_new", "zallet_new"].includes(
            String(r.entryKind ?? ""),
          ),
      );
      expect(legacy.length).toBe(135);
      const counts = new Map<string, number>();
      for (const r of legacy) {
        const s = String(r.upstreamStatus ?? "");
        counts.set(s, (counts.get(s) ?? 0) + 1);
      }
      const total = Array.from(counts.values()).reduce((a, b) => a + b, 0);
      expect(total).toBe(135);
      expect(counts.get("Retired")).toBe(25);
      expect(counts.get("Replaced")).toBe(21);
      expect(counts.get("Planned")).toBe(18);
      expect(counts.get("Deferred")).toBe(6);
      expect(counts.get("Undecided")).toBe(2);
    });

    it("every catalog entry defines non-empty summary, replacementExample, owner, and sinceVersion", async () => {
      const mod = await loadOpaqueModule("src/server/migration/rpcCatalog.ts");
      const catalog = mod.RPC_MIGRATION_CATALOG as Array<Record<string, unknown>>;
      for (const r of catalog) {
        expect(String(r.summary ?? "").length).toBeGreaterThan(3);
        expect(String(r.replacementExample ?? "").length).toBeGreaterThan(3);
        expect(["zebra", "zallet", "zaino", "none"]).toContain(r.owner);
        expect(String(r.sinceVersion ?? "").length).toBeGreaterThan(0);
      }
    });

    it("GET /api/v1/migration/catalog filters by status and owner accurately", async () => {
      const cockpit = await startCockpitProcess({ DEMO_MODE: "true" });
      activeCleanups.push(() => cockpit.stop());
      const res = await fetch(`${cockpit.baseUrl}/api/v1/migration/catalog?owner=zallet`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { rules: Array<{ owner: string }> };
      expect(body.rules.length).toBeGreaterThan(0);
      expect(body.rules.every((r) => r.owner === "zallet")).toBe(true);
    });

    it("GET /api/v1/migration/catalog?q=nonexistent_rpc_xyz returns 0 rules cleanly", async () => {
      const cockpit = await startCockpitProcess({ DEMO_MODE: "true" });
      activeCleanups.push(() => cockpit.stop());
      const res = await fetch(`${cockpit.baseUrl}/api/v1/migration/catalog?q=nonexistent_rpc_xyz`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { total: number; rules: unknown[] };
      expect(body.rules.length).toBe(0);
    });
  });

  describe("Multi-Language Migration Analyzer (Boundaries)", () => {
    it("MigrationAnalyzer ignores #, //, and -- commented RPC lines", async () => {
      const mod = await loadOpaqueModule("src/server/migration/migrationAnalyzer.ts");
      const Analyzer = getExportedCtor(mod, "MigrationAnalyzer");
      const analyzer = new Analyzer();
      const input = [
        "# zcash-cli z_sendmany",
        "// rpcCall('dumpprivkey')",
        "-- z_exportwallet",
      ].join("\n");
      const report = callMethod<Record<string, unknown>>(analyzer, "analyzeLegacyInput", input);
      expect(report.totalFindings).toBe(0);
    });

    it("MigrationAnalyzer ignores multi-line /* ... */ block comments", async () => {
      const mod = await loadOpaqueModule("src/server/migration/migrationAnalyzer.ts");
      const Analyzer = getExportedCtor(mod, "MigrationAnalyzer");
      const analyzer = new Analyzer();
      const input = [
        "/*",
        " * zcash-cli z_sendmany",
        " * curl http://127.0.0.1:8232/rest/block/1.json",
        " */",
        "const ok = 1;",
      ].join("\n");
      const report = callMethod<Record<string, unknown>>(analyzer, "analyzeLegacyInput", input);
      expect(report.totalFindings).toBe(0);
    });

    it("MigrationAnalyzer avoids prose false positives on stop, help, ping, and generate", async () => {
      const mod = await loadOpaqueModule("src/server/migration/migrationAnalyzer.ts");
      const Analyzer = getExportedCtor(mod, "MigrationAnalyzer");
      const analyzer = new Analyzer();
      const prose = [
        "Please stop the service if you need help to generate a ping report.",
        "This documentation explains how operators validate blocks.",
      ].join("\n");
      const report = callMethod<Record<string, unknown>>(analyzer, "analyzeLegacyInput", prose);
      expect(report.totalFindings).toBe(0);
    });

    it("MigrationAnalyzer returns zero findings on empty string", async () => {
      const mod = await loadOpaqueModule("src/server/migration/migrationAnalyzer.ts");
      const Analyzer = getExportedCtor(mod, "MigrationAnalyzer");
      const analyzer = new Analyzer();
      const report = callMethod<Record<string, unknown>>(analyzer, "analyzeLegacyInput", "");
      expect(report.totalFindings).toBe(0);
      expect(report.scannedLines).toBe(1);
    });

    it("MigrationAnalyzer tracks exact line numbers with CRLF line endings", async () => {
      const mod = await loadOpaqueModule("src/server/migration/migrationAnalyzer.ts");
      const Analyzer = getExportedCtor(mod, "MigrationAnalyzer");
      const analyzer = new Analyzer();
      const crlf = "echo line1\r\necho line2\r\nzcash-cli dumpprivkey\r\n";
      const report = callMethod<Record<string, unknown>>(analyzer, "analyzeLegacyInput", crlf);
      const findings = report.findings as Array<{ lineNumber: number; token: string }>;
      expect(findings.length).toBe(1);
      expect(findings[0]?.lineNumber).toBe(3);
    });
  });

  describe("CLI Directory Scan, SARIF & Smoke Test (Boundaries)", () => {
    it("CLI check with missing target path exits 2 with usage text", async () => {
      const res = await runCli(["check"]);
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain("Usage:");
    });

    it("CLI check on non-existent file exits non-zero cleanly", async () => {
      const res = await runCli(["check", path.join(workspace.createDir(), "nope.sh")]);
      expect(res.exitCode).not.toBe(0);
    });

    it("CLI check rejects unsupported --format xml with exit code 2", async () => {
      const dir = workspace.createDir();
      const file = path.join(dir, "a.sh");
      writeFileSync(file, "echo hi\n", "utf8");
      const res = await runCli(["check", file, "--format", "xml"]);
      expect(res.exitCode).toBe(2);
    });

    it("CLI check <dir> skips node_modules and .git directories", async () => {
      const dir = workspace.createDir();
      mkdirSync(path.join(dir, "node_modules/pkg"), { recursive: true });
      mkdirSync(path.join(dir, ".git/hooks"), { recursive: true });
      writeFileSync(path.join(dir, "node_modules/pkg/bad.sh"), "zcash-cli dumpprivkey\n", "utf8");
      writeFileSync(path.join(dir, ".git/hooks/bad.sh"), "zcash-cli dumpprivkey\n", "utf8");
      writeFileSync(path.join(dir, "clean.sh"), "zcash-cli getblockchaininfo\n", "utf8");

      const res = await runCli(["check", dir, "--format", "json"]);
      expect(res.exitCode).toBe(0);
      const parsed = JSON.parse(res.stdout) as { countsByStatus: { removed: number } };
      expect(parsed.countsByStatus.removed).toBe(0);
    });

    it("CLI check on empty directory returns 0 findings and exit code 0", async () => {
      const emptyDir = workspace.createDir();
      const res = await runCli(["check", emptyDir, "--format", "json"]);
      expect(res.exitCode).toBe(0);
      const parsed = JSON.parse(res.stdout) as { totalFindings: number };
      expect(parsed.totalFindings).toBe(0);
    });
  });

  describe("Z3-Aware BundleSanitizer (Boundaries)", () => {
    it("BundleSanitizer preserves 127.0.0.1, ::1, and 0.0.0.0 when redactNetworkAddresses=true", async () => {
      const mod = await loadOpaqueModule("src/server/bundle/bundleSanitizer.ts");
      const storeMod = await loadOpaqueModule("src/server/store/ringBufferStore.ts");
      const sanitizer = new (getExportedCtor(mod, "BundleSanitizer"))({
        redactNetworkAddresses: true,
      });
      const store = new (getExportedCtor(storeMod, "RingBufferStore"))(4);
      const sample =
        "rpc=127.0.0.1:8232\nv6=[::1]:8137\nbind=0.0.0.0:8233\npeer=198.51.100.55:8233";
      const bundle = callMethod<Record<string, unknown>>(
        sanitizer,
        "generateSupportBundle",
        store,
        { "a.toml": sample },
      );
      const out = (bundle.sanitizedConfigs as Record<string, string>)["a.toml"] ?? "";
      expect(out).toContain("127.0.0.1:8232");
      expect(out).toContain("[::1]:8137");
      expect(out).toContain("0.0.0.0:8233");
      expect(out).not.toContain("198.51.100.55");
    });

    it("BundleSanitizer with redactNetworkAddresses=false preserves external IPs while scrubbing secrets", async () => {
      const mod = await loadOpaqueModule("src/server/bundle/bundleSanitizer.ts");
      const storeMod = await loadOpaqueModule("src/server/store/ringBufferStore.ts");
      const sanitizer = new (getExportedCtor(mod, "BundleSanitizer"))({
        redactNetworkAddresses: false,
      });
      const store = new (getExportedCtor(storeMod, "RingBufferStore"))(4);
      const sample = 'peer="198.51.100.55:8233"\nrpcpassword="my secret password"';
      const bundle = callMethod<Record<string, unknown>>(
        sanitizer,
        "generateSupportBundle",
        store,
        { "a.toml": sample },
      );
      const out = (bundle.sanitizedConfigs as Record<string, string>)["a.toml"] ?? "";
      expect(out).toContain("198.51.100.55");
      expect(out).not.toContain("my secret password");
    });

    it("BundleSanitizer scrubs user:pass@ credentials embedded in URLs", async () => {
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
          "u.toml": 'url = "http://admin_op:secretPass99@127.0.0.1:8232/rpc"',
        },
      );
      const out = (bundle.sanitizedConfigs as Record<string, string>)["u.toml"] ?? "";
      expect(out).not.toContain("secretPass99");
      expect(out).not.toContain("admin_op");
    });

    it("BundleSanitizer produces identical deterministic output across repeated calls (no global regex lastIndex bug)", async () => {
      const mod = await loadOpaqueModule("src/server/bundle/bundleSanitizer.ts");
      const sanitizer = new (getExportedCtor(mod, "BundleSanitizer"))({
        redactNetworkAddresses: true,
      });
      const input = 'password = "secret one"\nkey = uview1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq';
      const r1 = callMethod<{ sanitizedText: string }>(sanitizer, "sanitizeConfigText", input);
      const r2 = callMethod<{ sanitizedText: string }>(sanitizer, "sanitizeConfigText", input);
      const r3 = callMethod<{ sanitizedText: string }>(sanitizer, "sanitizeConfigText", input);
      expect(r1.sanitizedText).toBe(r2.sanitizedText);
      expect(r2.sanitizedText).toBe(r3.sanitizedText);
    });

    it("BundleSanitizer scrubs multi-line RSA/EC/PGP private key blocks", async () => {
      const mod = await loadOpaqueModule("src/server/bundle/bundleSanitizer.ts");
      const storeMod = await loadOpaqueModule("src/server/store/ringBufferStore.ts");
      const sanitizer = new (getExportedCtor(mod, "BundleSanitizer"))();
      const store = new (getExportedCtor(storeMod, "RingBufferStore"))(4);
      const pem = [
        "-----BEGIN PRIVATE KEY-----",
        "MIIBVQIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEA",
        "-----END PRIVATE KEY-----",
      ].join("\n");
      const bundle = callMethod<Record<string, unknown>>(
        sanitizer,
        "generateSupportBundle",
        store,
        { "cert.pem": pem },
      );
      const out = (bundle.sanitizedConfigs as Record<string, string>)["cert.pem"] ?? "";
      expect(out).not.toContain("MIIBVQIBADAN");
    });
  });

  describe("TOML Corpus Fixtures & Tests (Boundaries)", () => {
    it("BundleSanitizer handles empty and comment-only TOML files with 0 redactions", async () => {
      const mod = await loadOpaqueModule("src/server/bundle/bundleSanitizer.ts");
      const storeMod = await loadOpaqueModule("src/server/store/ringBufferStore.ts");
      const sanitizer = new (getExportedCtor(mod, "BundleSanitizer"))();
      const store = new (getExportedCtor(storeMod, "RingBufferStore"))(4);
      const bundle = callMethod<Record<string, unknown>>(
        sanitizer,
        "generateSupportBundle",
        store,
        {
          "empty.toml": "",
          "comments.toml": "# Comment only\n# No secrets here\n",
        },
      );
      expect(bundle.redactedFieldCount).toBe(0);
    });

    it("BundleSanitizer scrubs CRLF-formatted TOML secrets cleanly", async () => {
      const mod = await loadOpaqueModule("src/server/bundle/bundleSanitizer.ts");
      const storeMod = await loadOpaqueModule("src/server/store/ringBufferStore.ts");
      const sanitizer = new (getExportedCtor(mod, "BundleSanitizer"))();
      const store = new (getExportedCtor(storeMod, "RingBufferStore"))(4);
      const crlfToml = '[rpc]\r\npassword = "space secret crlf"\r\npwhash = "salt$hashvalue"\r\n';
      const bundle = callMethod<Record<string, unknown>>(
        sanitizer,
        "generateSupportBundle",
        store,
        {
          "crlf.toml": crlfToml,
        },
      );
      const out = (bundle.sanitizedConfigs as Record<string, string>)["crlf.toml"] ?? "";
      expect(out).not.toContain("space secret crlf");
      expect(out).not.toContain("hashvalue");
    });

    it("BundleSanitizer scrubs multiple [[rpc.auth]] blocks in a single zallet.toml", async () => {
      const mod = await loadOpaqueModule("src/server/bundle/bundleSanitizer.ts");
      const storeMod = await loadOpaqueModule("src/server/store/ringBufferStore.ts");
      const sanitizer = new (getExportedCtor(mod, "BundleSanitizer"))();
      const store = new (getExportedCtor(storeMod, "RingBufferStore"))(4);
      const multiAuth = [
        "[[rpc.auth]]",
        'user = "op_alpha"',
        'pwhash = "s1$hashalpha"',
        "[[rpc.auth]]",
        'user = "op_beta"',
        'pwhash = "s2$hashbeta"',
      ].join("\n");
      const bundle = callMethod<Record<string, unknown>>(
        sanitizer,
        "generateSupportBundle",
        store,
        {
          "zallet.toml": multiAuth,
        },
      );
      const out = (bundle.sanitizedConfigs as Record<string, string>)["zallet.toml"] ?? "";
      expect(out).not.toContain("op_alpha");
      expect(out).not.toContain("hashalpha");
      expect(out).not.toContain("op_beta");
      expect(out).not.toContain("hashbeta");
    });

    it("POST /api/v1/bundle respects redactNetworkAddresses: false on TOML corpus", async () => {
      const cockpit = await startCockpitProcess({ DEMO_MODE: "true" });
      activeCleanups.push(() => cockpit.stop());
      const res = await fetch(`${cockpit.baseUrl}/api/v1/bundle`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          configFiles: [
            {
              name: "zebrad.toml",
              content: readFileSync(
                path.join(REPO_ROOT, "tests/fixtures/e2e/sample-zebrad.toml"),
                "utf8",
              ),
            },
          ],
          redactNetworkAddresses: false,
        }),
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as {
        ipAddressesRedacted: boolean;
        sanitizedConfigs: Record<string, string>;
      };
      expect(json.ipAddressesRedacted).toBe(false);
      expect(json.sanitizedConfigs["zebrad.toml"]).toContain("198.51.100.77");
    });

    it("BundleSanitizer handles Unicode comments in TOML alongside secrets", async () => {
      const mod = await loadOpaqueModule("src/server/bundle/bundleSanitizer.ts");
      const storeMod = await loadOpaqueModule("src/server/store/ringBufferStore.ts");
      const sanitizer = new (getExportedCtor(mod, "BundleSanitizer"))();
      const store = new (getExportedCtor(storeMod, "RingBufferStore"))(4);
      const raw =
        '# Z3 Nœud Konfiguration ⚡\nencryption_identity = "AGE-SECRET-KEY-1UNICODE0000000000000000000000000"\n';
      const bundle = callMethod<Record<string, unknown>>(
        sanitizer,
        "generateSupportBundle",
        store,
        {
          "uni.toml": raw,
        },
      );
      const out = (bundle.sanitizedConfigs as Record<string, string>)["uni.toml"] ?? "";
      expect(out).toContain("Nœud Konfiguration");
      expect(out).not.toContain("AGE-SECRET-KEY-1UNICODE");
    });
  });
});
