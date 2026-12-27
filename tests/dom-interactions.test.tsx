// @vitest-environment happy-dom
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import type { Context } from "hono";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  extractClientIp,
  isLoopbackSocketAddress,
  resolveTrustProxyMode,
} from "../src/server/api/rateLimiter.ts";
import { BundleSanitizer } from "../src/server/bundle/bundleSanitizer.ts";
import { MigrationAnalyzer } from "../src/server/migration/migrationAnalyzer.ts";
import { RPC_MIGRATION_CATALOG } from "../src/server/migration/rpcCatalog.ts";
import { App } from "../src/web/App.tsx";
import {
  formatFloatingHudPoint,
  formatRelativeOffsetSec,
} from "../src/web/components/UPlotTelemetryCharts.tsx";
import { Z3_FULL_CATALOG } from "../src/web/data/z3RpcCatalog.ts";
import { buildGitHubIssueMarkdown } from "../src/web/features/diagnostics/IncidentMarkdownBuilder.ts";
import {
  buildClientSanitizedBundle,
  buildSyntheticSampleConfigs,
  maskLineForScreenShare,
  sanitizeSingleConfig,
} from "../src/web/lib/clientBundleSanitizer.ts";
import {
  analyzeMigrationFiles,
  analyzeMigrationSource,
  buildSarifReport,
  formatMigrationJsonReport,
} from "../src/web/lib/clientMigrationVerifier.ts";
import { extractDroppedFiles } from "../src/web/lib/fileDrop.ts";
import { buildColumnarHistory, createStaticDemoHistory } from "../src/web/lib/telemetryAdapter.ts";
import {
  formatCockpitHash,
  isEditableKeyboardTarget,
  parseCockpitHash,
} from "../src/web/lib/urlHashState.ts";
import {
  DiagnosticsScreen,
  routeConfigFileNameToTab,
} from "../src/web/screens/DiagnosticsScreen.tsx";
import { MigrationVerifierScreen } from "../src/web/screens/MigrationVerifierScreen.tsx";
import { OverviewScreen } from "../src/web/screens/OverviewScreen.tsx";
import { LineNumberCodeEditor } from "../src/web/ui/LineNumberCodeEditor.tsx";

// Tell React 19 we are executing inside an act()-managed DOM test environment
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;
const originalFetch = globalThis.fetch;

function mount(node: React.ReactElement): HTMLDivElement {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(node);
  });
  return container;
}

beforeEach(() => {
  window.location.hash = "";
  globalThis.fetch = (async () => {
    throw new Error("offline happy-dom test");
  }) as unknown as typeof fetch;
});

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
  globalThis.fetch = originalFetch;
  window.location.hash = "";
});

describe("DOM Interactions, Hash Routing, Client-Server Parity & Bundle Size", () => {
  it("parses and formats URL hash deep-links (#overview?win=24h, #migration?rpc=z_sendmany, #diagnostics) and rejects invalid fragments safely", () => {
    expect(parseCockpitHash("")).toBeNull();
    expect(parseCockpitHash("#")).toBeNull();
    expect(parseCockpitHash("#unknown-tab?win=24h")).toBeNull();

    expect(parseCockpitHash("#overview?win=24h")).toEqual({
      tab: "overview",
      window: "24h",
    });
    expect(parseCockpitHash("#overview?win=invalid")).toEqual({
      tab: "overview",
    });
    expect(parseCockpitHash("#/migration?rpc=z_sendmany")).toEqual({
      tab: "migration",
      rpc: "z_sendmany",
    });
    expect(parseCockpitHash("#migration?preset=pczt-custody&view=catalog")).toEqual({
      tab: "migration",
      preset: "pczt-custody",
      view: "catalog",
    });
    expect(parseCockpitHash("#diagnostics?tab=zebrad.toml")).toEqual({
      tab: "diagnostics",
      configTab: "zebrad.toml",
    });

    expect(formatCockpitHash({ tab: "overview", window: "15m" })).toBe("#overview");
    expect(formatCockpitHash({ tab: "overview", window: "24h" })).toBe("#overview?win=24h");
    expect(formatCockpitHash({ tab: "migration", rpc: "z_sendmany" })).toBe(
      "#migration?rpc=z_sendmany",
    );
    expect(formatCockpitHash({ tab: "diagnostics", configTab: "zebrad.toml" })).toBe(
      "#diagnostics?tab=zebrad.toml",
    );
  });

  it("navigates screens via global hotkeys (1/2/3, /, ?), opens CmdkPalette & ShortcutHelpModal, and ignores hotkeys inside textareas", () => {
    const host = mount(<App />);

    // Default tab is Overview
    expect(host.textContent).toContain("60-Tick Rolling Availability Tracker");

    // Press `2` -> switches to Migration Verifier
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "2", bubbles: true }));
    });
    expect(host.textContent).toContain("Operator Migration Presets");
    expect(window.location.hash).toContain("#migration");

    // Typing `1`, `/`, or `?` inside the code editor textarea must NOT trigger global shortcuts
    const editorTextarea = host.querySelector(
      'textarea[aria-label="Legacy zcashd script or config source"]',
    ) as HTMLTextAreaElement | null;
    expect(editorTextarea).not.toBeNull();
    expect(isEditableKeyboardTarget(editorTextarea)).toBe(true);

    act(() => {
      editorTextarea!.dispatchEvent(new KeyboardEvent("keydown", { key: "1", bubbles: true }));
      editorTextarea!.dispatchEvent(new KeyboardEvent("keydown", { key: "?", bubbles: true }));
    });
    // Still on Migration Verifier and shortcuts modal did not open
    expect(host.textContent).toContain("Operator Migration Presets");
    expect(document.querySelector('[aria-label="Operator Keyboard Shortcuts"]')).toBeNull();

    // Press `?` on window -> opens ShortcutHelpModal; Escape closes it
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "?", bubbles: true }));
    });
    const shortcutDialog = document.querySelector('[aria-label="Operator Keyboard Shortcuts"]');
    expect(shortcutDialog).not.toBeNull();

    act(() => {
      shortcutDialog!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector('[aria-label="Operator Keyboard Shortcuts"]')).toBeNull();

    // Press `/` -> opens CmdkPalette, select active entry with Enter -> closes palette
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true }));
    });
    const cmdkDialog = document.querySelector('[aria-label="Z3 RPC Command Palette"]');
    expect(cmdkDialog).not.toBeNull();

    act(() => {
      cmdkDialog!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      cmdkDialog!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(document.querySelector('[aria-label="Z3 RPC Command Palette"]')).toBeNull();

    // Deep-link hashchange `#diagnostics?tab=zebrad.toml` jumps directly to Diagnostics zebrad.toml tab
    act(() => {
      window.location.hash = "#diagnostics?tab=zebrad.toml";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(host.textContent).toContain("Z3-Aware Support Bundle Sanitizer");
    expect(host.querySelector('textarea[aria-label="Raw zebrad.toml input"]')).not.toBeNull();
  });

  it("toggles Overview 15m -> 24h windows, filters Prometheus :9999 metrics drawer, and formats floating uPlot HUD samples", () => {
    const snaps = createStaticDemoHistory(1_800_000_000_000);
    const latest = snaps[snaps.length - 1]!;
    const col15m = buildColumnarHistory(snaps, "15m");

    let selectedWin = "15m";
    const host = mount(
      <OverviewScreen
        snapshot={latest}
        history={col15m}
        activeWindow="15m"
        onSelectWindow={(w) => {
          selectedWin = w;
        }}
        isStaticDemo={true}
      />,
    );

    // Switch telemetry window to 24h
    const btn24h = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "24h",
    );
    expect(btn24h).toBeDefined();
    act(() => {
      btn24h!.click();
    });
    expect(selectedWin).toBe("24h");

    // Open Prometheus :9999 Inspector and filter metrics by "mempool"
    const promToggle = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Prometheus :9999 Inspector"),
    );
    expect(promToggle).toBeDefined();
    act(() => {
      promToggle!.click();
    });

    const drawer = host.querySelector('[data-testid="prometheus-metrics-drawer"]');
    expect(drawer).not.toBeNull();
    expect(drawer!.textContent).toContain("zebra_chain_verified_block_count");
    expect(drawer!.textContent).toContain("zebra_mempool_transactions");

    const filterInput = host.querySelector(
      'input[aria-label="Filter Zebra Prometheus metrics"]',
    ) as HTMLInputElement;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(filterInput, "mempool");
      filterInput.dispatchEvent(new Event("input", { bubbles: true }));
      filterInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(drawer!.textContent).toContain("zebra_mempool_transactions");
    expect(drawer!.textContent).not.toContain("zebra_rpc_requests_total");

    // Verify floating HUD formatter on valid, latest, and out-of-bounds indices
    expect(formatFloatingHudPoint(col15m, -1)).toBeNull();
    expect(formatFloatingHudPoint(col15m, col15m.timestampsSec.length + 5)).toBeNull();
    const lastHud = formatFloatingHudPoint(col15m, col15m.timestampsSec.length - 1);
    expect(lastHud?.relativeLabel).toBe("now");
    expect(lastHud?.utcTimeLabel).toMatch(/UTC$/);
    expect(formatRelativeOffsetSec(130)).toBe("-2m 10s");
  });

  it("supports multi-file workspace audit, line-number click highlighting, and valid SARIF v2.1.0 + JSON exports", () => {
    const legacyDir = path.resolve("tests/fixtures/e2e/legacy-node-app");
    const multiReport = analyzeMigrationFiles([
      {
        filePath: "src/wallet.ts",
        sourceText: readFileSync(path.join(legacyDir, "src/wallet.ts"), "utf8"),
      },
      {
        filePath: "scripts/sync.sh",
        sourceText: readFileSync(path.join(legacyDir, "scripts/sync.sh"), "utf8"),
      },
      {
        filePath: "zcash.conf",
        sourceText: readFileSync(path.join(legacyDir, "zcash.conf"), "utf8"),
      },
    ]);

    expect(multiReport.scannedFiles).toBe(3);
    expect(multiReport.totalFindings).toBeGreaterThanOrEqual(8);
    expect(multiReport.perFileSummaries).toHaveLength(3);
    expect(multiReport.markdownSummary).toContain("`src/wallet.ts`");

    const sarif = buildSarifReport(multiReport.auditReport, ".") as {
      $schema: string;
      version: string;
      runs: Array<{
        tool: { driver: { name: string; rules: unknown[] } };
        results: Array<{
          ruleId: string;
          locations: Array<{
            physicalLocation: {
              artifactLocation: { uri: string };
              region: { startLine: number; startColumn: number };
            };
          }>;
        }>;
      }>;
    };
    expect(sarif.version).toBe("2.1.0");
    expect(sarif.$schema).toContain("sarif-2.1.0.json");
    expect(sarif.runs[0]?.tool.driver.rules).toHaveLength(163);
    expect(sarif.runs[0]?.results.length).toBe(multiReport.totalFindings);
    expect(
      sarif.runs[0]?.results.some(
        (r) => r.locations[0]?.physicalLocation.artifactLocation.uri === "src/wallet.ts",
      ),
    ).toBe(true);

    const jsonStr = formatMigrationJsonReport(
      multiReport.auditReport,
      multiReport.perFileSummaries,
    );
    const parsedJson = JSON.parse(jsonStr) as { files: unknown[]; totalFindings: number };
    expect(parsedJson.files).toHaveLength(3);
    expect(parsedJson.totalFindings).toBe(multiReport.totalFindings);

    // Interactive DOM: clicking L# badge highlights the corresponding line in LineNumberCodeEditor
    const host = mount(
      <MigrationVerifierScreen focusedCatalogEntry={null} onClearFocusedEntry={() => {}} />,
    );
    const lineBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      /^L\d+$/.test(b.textContent?.trim() ?? ""),
    );
    expect(lineBtn).toBeDefined();
    const expectedLine = lineBtn!.textContent!.trim().slice(1);

    act(() => {
      lineBtn!.click();
    });

    const editorBox = host.querySelector('[data-testid="line-number-editor"]');
    expect(editorBox?.getAttribute("data-highlighted-line")).toBe(expectedLine);

    // Clicking "+ File" adds a second workspace tab
    const addFileBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("+ File"),
    );
    expect(addFileBtn).toBeDefined();
    act(() => {
      addFileBtn!.click();
    });
    expect(host.textContent).toContain("Workspace:");
  });

  it("masks raw config secrets in Screen-Share Safe Input mode, routes batch .toml names, and builds clean GitHub Issue Markdown", () => {
    expect(routeConfigFileNameToTab("prod-zebrad.toml", "zallet.toml")).toBe("zebrad.toml");
    expect(routeConfigFileNameToTab("my-zaino.toml", "zallet.toml")).toBe("zaino.toml");
    expect(routeConfigFileNameToTab("zallet-test.toml", "zebrad.toml")).toBe("zallet.toml");
    expect(routeConfigFileNameToTab("legacy-zcash.conf", "zebrad.toml")).toBe("zcash.conf");

    const snaps = createStaticDemoHistory(1_800_000_000_000);
    const host = mount(
      <DiagnosticsScreen
        latestSnapshot={snaps[snaps.length - 1]!}
        recentSnapshots={snaps.slice(-20)}
      />,
    );

    // Default state shows raw textarea
    expect(host.querySelector('textarea[aria-label="Raw zallet.toml input"]')).not.toBeNull();

    // Enable Screen-Share Safe Input -> raw textarea is replaced with masked preview containing zero raw secrets
    const maskToggle = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Screen-Share Safe Input"),
    );
    expect(maskToggle).toBeDefined();
    act(() => {
      maskToggle!.click();
    });

    expect(host.querySelector('textarea[aria-label="Raw zallet.toml input"]')).toBeNull();
    const maskedPanel = host.querySelector('[data-testid="screen-share-masked-input"]');
    expect(maskedPanel).not.toBeNull();
    expect(maskedPanel!.textContent).toContain("••••••••");
    expect(maskedPanel!.textContent).not.toContain("AGE-SECRET-KEY-1");
    expect(maskedPanel!.textContent).not.toContain("uview1");
    expect(maskedPanel!.textContent).not.toContain("zip32seedfp1");

    // Verify GitHub Issue Markdown card scrubs all secrets while retaining daemon table & collapsible <details>
    const bundlePreview = buildClientSanitizedBundle({
      rawConfigs: buildSyntheticSampleConfigs(),
      redactNetworkAddresses: true,
      latestSnapshot: snaps[snaps.length - 1]!,
      recentLagHistory: [],
    });
    const md = buildGitHubIssueMarkdown(bundlePreview.bundle);
    expect(md).toContain("### Z3 Stack Diagnostic Report");
    expect(md).toContain("<details>");
    expect(md).toContain("[REDACTED_AGE_KEY]");
    expect(md).not.toContain("AGE-SECRET-KEY-1");
    expect(md).not.toContain("correct horse synthetic");
    expect(md).not.toContain("https://");
  });

  it("enforces anti-spoofing loopback vs external socket rules in extractClientIp & resolveTrustProxyMode", () => {
    expect(isLoopbackSocketAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackSocketAddress("::1")).toBe(true);
    expect(isLoopbackSocketAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackSocketAddress("198.51.100.99")).toBe(false);
    expect(isLoopbackSocketAddress(undefined)).toBe(false);

    const makeMockContext = (remoteAddress: string | undefined, xff?: string): Context =>
      ({
        env: remoteAddress ? { incoming: { socket: { remoteAddress } } } : {},
        req: {
          header: (name: string) => (name.toLowerCase() === "x-forwarded-for" ? xff : undefined),
        },
      }) as unknown as Context;

    // 1. Default "loopback" mode trusts X-Forwarded-For from local loopback proxy
    expect(
      extractClientIp(makeMockContext("127.0.0.1", "203.0.113.10, 127.0.0.1"), "loopback"),
    ).toBe("203.0.113.10");
    expect(extractClientIp(makeMockContext("::1", "203.0.113.11"), "loopback")).toBe(
      "203.0.113.11",
    );

    // 2. Default "loopback" mode REJECTS spoofed X-Forwarded-For from external TCP peers
    expect(extractClientIp(makeMockContext("198.51.100.99", "203.0.113.10"), "loopback")).toBe(
      "198.51.100.99",
    );

    // 3. Explicit trustProxy=false (TRUST_PROXY=false) ignores X-Forwarded-For even on 127.0.0.1
    expect(extractClientIp(makeMockContext("127.0.0.1", "203.0.113.10"), false)).toBe("127.0.0.1");

    // 4. Explicit trustProxy=true (Docker network Caddy) trusts X-Forwarded-For from bridge IP
    expect(extractClientIp(makeMockContext("172.18.0.2", "203.0.113.10"), true)).toBe(
      "203.0.113.10",
    );
    expect(resolveTrustProxyMode(true)).toBe(true);
    expect(resolveTrustProxyMode(false)).toBe(false);
  });

  it("matches client and server analyzer/sanitizer output and keeps dist/web gzipped JS under 175 KB", () => {
    expect(RPC_MIGRATION_CATALOG.length).toBe(163);
    expect(Z3_FULL_CATALOG.length).toBe(163);

    const serverAnalyzer = new MigrationAnalyzer();
    const sampleCode = [
      "zcash-cli getblock 000000 true",
      "curl http://127.0.0.1:8232/rest/tx/deadbeef.json",
      'await rpc.call("z_sendmany", ["u1src", []]);',
    ].join("\n");

    const srvReport = serverAnalyzer.analyzeLegacyInput(sampleCode);
    const webReport = analyzeMigrationSource(sampleCode);
    expect(webReport.findings.map((f) => f.matchedToken)).toEqual(
      srvReport.findings.map((f) => f.token),
    );
    expect(webReport.countsByStatus).toEqual(srvReport.countsByStatus);

    const srvSanitizer = new BundleSanitizer({ redactNetworkAddresses: true });
    const samples = buildSyntheticSampleConfigs();
    for (const [name, raw] of Object.entries(samples)) {
      const srvOut = srvSanitizer.sanitizeConfigText(raw);
      const webOut = sanitizeSingleConfig(name, raw, true);
      expect(webOut.sanitizedText).toBe(srvOut.sanitizedText);
      expect(webOut.redactionCount).toBe(srvOut.redactions);
    }

    const assetsDir = path.resolve("dist/web/assets");
    if (existsSync(assetsDir)) {
      const jsFiles = readdirSync(assetsDir).filter((f) => f.endsWith(".js"));
      let totalGzKb = 0;
      for (const jsFile of jsFiles) {
        const raw = readFileSync(path.join(assetsDir, jsFile));
        const gzKb = gzipSync(raw, { level: 9 }).byteLength / 1024;
        totalGzKb += gzKb;
        expect(gzKb, `${jsFile} gzipped size must stay under 175 KB`).toBeLessThan(175);
      }
      expect(totalGzKb, "Total dist/web JS gzipped bundle must stay under 175 KB").toBeLessThan(
        175,
      );
    }
  });

  it("scrubs multiline TOML triple-quoted secrets, BIP-39 mnemonics, and multiline JSON secrets in sanitizeSingleConfig with full server parity", () => {
    const multilineToml = [
      "[keystore]",
      'mnemonic = """',
      "abandon abandon abandon abandon abandon abandon",
      "abandon abandon abandon abandon abandon about",
      '"""',
      "pwhash = '''",
      "$argon2id$v=19$m=65536,t=3,p=1$syntheticMultilineHashValue",
      "'''",
      'network = "Testnet"',
    ].join("\n");

    const srvSanitizer = new BundleSanitizer({ redactNetworkAddresses: true });
    const srvToml = srvSanitizer.sanitizeConfigText(multilineToml);
    const webToml = sanitizeSingleConfig("zallet.toml", multilineToml, true);

    expect(webToml.sanitizedText).toBe(srvToml.sanitizedText);
    expect(webToml.redactionCount).toBe(srvToml.redactions);
    expect(webToml.sanitizedText).not.toContain("abandon");
    expect(webToml.sanitizedText).not.toContain("argon2id");
    expect(webToml.rows.some((r) => (r.endLineNumber ?? r.lineNumber) > r.lineNumber)).toBe(true);
    for (const row of webToml.rows) {
      expect(row.maskedOriginal).not.toContain("abandon");
      expect(row.maskedOriginal).not.toContain("argon2id");
    }

    const multilineJson = [
      "{",
      '  "rpcuser": "operator",',
      '  "rpcpassword":',
      '    "superSecretMultilineJsonValue99",',
      '  "chain": "test"',
      "}",
    ].join("\n");

    const srvJson = srvSanitizer.sanitizeConfigText(multilineJson);
    const webJson = sanitizeSingleConfig("zcash.conf", multilineJson, true);
    expect(webJson.sanitizedText).toBe(srvJson.sanitizedText);
    expect(webJson.sanitizedText).not.toContain("superSecretMultilineJsonValue99");
  });

  it("masks secrets inside trailing comments and #-containing unquoted passwords in maskLineForScreenShare", () => {
    const srvSanitizer = new BundleSanitizer({ redactNetworkAddresses: false });

    const commentCookieOrig =
      'listen_addr = "127.0.0.1:8232" # cookie: __cookie__:realSecretToken99';
    const commentCookieSan = srvSanitizer.sanitizeConfigText(commentCookieOrig).sanitizedText;
    const maskedComment = maskLineForScreenShare(commentCookieOrig, commentCookieSan, true);
    expect(maskedComment).toContain('"127.0.0.1:8232"');
    expect(maskedComment).toContain("••••••••");
    expect(maskedComment).not.toContain("realSecretToken99");

    const hashPassOrig = "rpcpassword=mySecret#part2Tail";
    const hashPassSan = srvSanitizer.sanitizeConfigText(hashPassOrig).sanitizedText;
    const maskedHashPass = maskLineForScreenShare(hashPassOrig, hashPassSan, true);
    expect(maskedHashPass).toContain("rpcpassword=");
    expect(maskedHashPass).toContain("••••••••");
    expect(maskedHashPass).not.toContain("mySecret");
    expect(maskedHashPass).not.toContain("part2Tail");
  });

  it("preserves typing in LineNumberCodeEditor after an L# highlight jump without re-selecting the line on keystrokes", () => {
    let selectionCalls = 0;
    const origSetSelectionRange = HTMLTextAreaElement.prototype.setSelectionRange;
    HTMLTextAreaElement.prototype.setSelectionRange = function (...args) {
      selectionCalls += 1;
      return origSetSelectionRange.apply(this, args);
    };

    try {
      const host = mount(
        <LineNumberCodeEditor
          ariaLabel="Migration source editor"
          value={"line one\nzcash-cli getinfo\nline three"}
          onChange={() => {}}
          rows={10}
          highlightedLine={2}
          highlightSeq={1}
        />,
      );

      expect(selectionCalls).toBe(1);
      const wrapper = host.firstElementChild as HTMLElement;
      expect(wrapper.style.height).toBe("224px");

      // Simulate typing edits (value changes while highlightedLine & highlightSeq stay unchanged)
      act(() => {
        root!.render(
          <LineNumberCodeEditor
            ariaLabel="Migration source editor"
            value={"line one\nzcash-cli getinfo --testnet\nline three"}
            onChange={() => {}}
            rows={10}
            highlightedLine={2}
            highlightSeq={1}
          />,
        );
      });
      expect(selectionCalls).toBe(1);

      // Explicit new L# badge click increments highlightSeq -> selects once more
      act(() => {
        root!.render(
          <LineNumberCodeEditor
            ariaLabel="Migration source editor"
            value={"line one\nzcash-cli getinfo --testnet\nline three"}
            onChange={() => {}}
            rows={10}
            highlightedLine={2}
            highlightSeq={2}
          />,
        );
      });
      expect(selectionCalls).toBe(2);
    } finally {
      HTMLTextAreaElement.prototype.setSelectionRange = origSetSelectionRange;
    }
  });

  it("recursively traverses dropped folders via webkitGetAsEntry across multi-batch readEntries() and skips pruned dirs & unreadable entries", async () => {
    const makeFileEntry = (name: string, content: string | null) => ({
      isFile: true,
      isDirectory: false,
      name,
      file(ok: (f: File) => void, err?: (e: unknown) => void) {
        if (content === null) {
          err?.(new Error("NotReadableError"));
          return;
        }
        ok(new File([content], name, { type: "text/plain" }));
      },
    });

    const makeDirEntry = (name: string, batches: unknown[][]) => {
      let idx = 0;
      return {
        isFile: false,
        isDirectory: true,
        name,
        createReader() {
          return {
            readEntries(ok: (entries: unknown[]) => void) {
              const next = batches[idx] ?? [];
              idx += 1;
              ok(next);
            },
          };
        },
      };
    };

    const batch1 = Array.from({ length: 100 }, (_, i) =>
      makeFileEntry(`worker_${i}.ts`, `await rpc.call("getinfo"); // ${i}`),
    );
    const batch2 = [
      makeFileEntry("payout.py", 'rpc("z_sendmany")'),
      makeFileEntry("broken.sh", null),
      makeDirEntry("node_modules", [[makeFileEntry("ignored.js", "zcash-cli stop")]]),
      makeDirEntry(".git", [[makeFileEntry("config", "bare = false")]]),
    ];

    const rootDir = makeDirEntry("legacy-repo", [batch1, batch2, []]);
    const mockDataTransfer = {
      items: [
        {
          kind: "file",
          webkitGetAsEntry: () => rootDir,
        },
      ],
      files: [],
    } as unknown as DataTransfer;

    const extracted = await extractDroppedFiles(mockDataTransfer);
    expect(extracted.length).toBe(101);
    expect(extracted[0]?.relativePath).toBe("legacy-repo/worker_0.ts");
    expect(extracted[100]?.relativePath).toBe("legacy-repo/payout.py");
    expect(extracted.some((item) => item.relativePath.includes("node_modules"))).toBe(false);
    expect(extracted.some((item) => item.relativePath.includes(".git"))).toBe(false);
  });

  it("resets omitted hash query params on back-navigation and disambiguates zallet:rpc.discover vs zebra:rpc.discover", () => {
    window.location.hash = "#overview?win=24h";
    const host = mount(<App />);
    expect(window.location.hash).toBe("#overview?win=24h");

    // Back-navigate to bare #overview -> must stay #overview (15m default), not bounce back to win=24h
    act(() => {
      window.location.hash = "#overview";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(window.location.hash).toBe("#overview");

    // Navigate to #diagnostics?tab=zebrad.toml then back to bare #diagnostics (zallet.toml default)
    act(() => {
      window.location.hash = "#diagnostics?tab=zebrad.toml";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(window.location.hash).toBe("#diagnostics?tab=zebrad.toml");

    act(() => {
      window.location.hash = "#diagnostics";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(window.location.hash).toBe("#diagnostics");

    // Navigate directly to #migration?rpc=zallet:rpc.discover -> focuses Zallet's rpc.discover entry
    act(() => {
      window.location.hash = "#migration?rpc=zallet:rpc.discover";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(host.textContent).toContain("New Zallet OpenRPC schema discovery endpoint.");
  });
});
