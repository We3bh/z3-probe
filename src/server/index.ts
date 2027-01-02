import path from "node:path";
import { pathToFileURL } from "node:url";
import { type ServerType, serve } from "@hono/node-server";
import { IndexerParityRunner } from "./api/indexerParityRunner.ts";
import { createCockpitAppWithHandle } from "./api/routes.ts";
import { BundleSanitizer } from "./bundle/bundleSanitizer.ts";
import { ZainoGrpcClient } from "./clients/zainoClient.ts";
import { ZalletRpcClient } from "./clients/zalletClient.ts";
import { ZebraRpcClient } from "./clients/zebraClient.ts";
import { MigrationAnalyzer } from "./migration/migrationAnalyzer.ts";
import { AlertDispatcher } from "./poller/alertDispatcher.ts";
import { Z3Poller } from "./poller/z3Poller.ts";
import { RingBufferStore } from "./store/ringBufferStore.ts";

export interface StartedCockpitServer {
  server: ServerType;
  poller: Z3Poller;
  store: RingBufferStore;
  zaino: ZainoGrpcClient;
  shutdown: (signal?: string) => Promise<void>;
}

function parsePort(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 65_535 ? parsed : fallback;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function startCockpitServer(options?: {
  registerSignalHandlers?: boolean;
}): StartedCockpitServer {
  const host = process.env.COCKPIT_HOST ?? "127.0.0.1";
  const port = parsePort(process.env.COCKPIT_PORT, 8088);
  const demoMode = process.env.DEMO_MODE === "true";
  const publicReadonlyDemo = process.env.PUBLIC_READONLY_DEMO === "true";
  const intervalMs = Math.max(25, parsePositiveInt(process.env.POLL_INTERVAL_MS, 5000));
  const maxSseClients = parsePositiveInt(
    process.env.MAX_SSE_CLIENTS || process.env.PUBLIC_DEMO_MAX_SSE_CLIENTS,
    50,
  );
  const trustProxy =
    process.env.TRUST_PROXY === "true"
      ? true
      : process.env.TRUST_PROXY === "false"
        ? false
        : undefined;
  const staticDir = process.env.STATIC_DIR || path.resolve(process.cwd(), "dist/web");

  const zebra = new ZebraRpcClient({
    rpcUrl: process.env.ZEBRA_RPC_URL ?? "http://127.0.0.1:8232",
    metricsUrl: process.env.ZEBRA_METRICS_URL ?? "http://127.0.0.1:9999/metrics",
    healthUrl: process.env.ZEBRA_HEALTH_URL ?? "",
    cookiePath: process.env.ZEBRA_COOKIE_PATH ?? "",
    rpcUser: process.env.ZEBRA_RPC_USER ?? "",
    rpcPassword: process.env.ZEBRA_RPC_PASSWORD ?? "",
  });

  const zaino = new ZainoGrpcClient({
    grpcTarget: process.env.ZAINO_GRPC_TARGET ?? "127.0.0.1:8137",
    rpcUrl: process.env.ZAINO_RPC_URL?.trim() || process.env.ZAINO_JSON_RPC_URL?.trim() || "",
    useTls: process.env.ZAINO_USE_TLS === "true",
  });

  const zallet = new ZalletRpcClient({
    rpcUrl: process.env.ZALLET_RPC_URL ?? "",
    cookiePath: process.env.ZALLET_COOKIE_PATH ?? "",
    rpcUser: process.env.ZALLET_RPC_USER ?? "",
    rpcPassword: process.env.ZALLET_RPC_PASSWORD ?? "",
  });

  const store = new RingBufferStore();
  const poller = new Z3Poller({
    zebra,
    zaino,
    zallet,
    store,
    demoMode,
    publicDemoMode: publicReadonlyDemo,
    intervalMs,
  });
  const analyzer = new MigrationAnalyzer();
  const sanitizer = new BundleSanitizer({ redactNetworkAddresses: true });
  const alertDispatcher = new AlertDispatcher({
    alertmanagerUrl: process.env.ALERTMANAGER_URL,
    skipDemoMode: publicReadonlyDemo,
  });
  const detachAlerts = alertDispatcher.attach(poller);
  const parityRunner = new IndexerParityRunner({ publicReadonlyDemo });

  const { app, closeAllStreams } = createCockpitAppWithHandle({
    store,
    poller,
    analyzer,
    sanitizer,
    smokeTestClients: { zebra, zaino, zallet },
    parityRunner,
    config: {
      publicReadonlyDemo,
      maxSseClients,
      trustProxy,
      staticDir,
    },
  });

  poller.start();

  const server = serve(
    {
      fetch: app.fetch,
      hostname: host,
      port,
    },
    (info) => {
      process.stdout.write(
        `[z3-probe] Read-only server listening on http://${info.address}:${info.port} (demoMode=${demoMode}, publicReadonlyDemo=${publicReadonlyDemo})\n`,
      );
    },
  );

  let shutdownPromise: Promise<void> | null = null;
  let onSigInt: (() => void) | null = null;
  let onSigTerm: (() => void) | null = null;

  const shutdown = (signal?: string): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;

    shutdownPromise = (async () => {
      if (signal) {
        process.stdout.write(`[z3-probe] Received ${signal}, shutting down...\n`);
      }

      if (onSigInt) process.off("SIGINT", onSigInt);
      if (onSigTerm) process.off("SIGTERM", onSigTerm);
      detachAlerts();

      await new Promise<void>((resolve) => {
        let settled = false;
        let serverClosed = false;
        let pollerStopped = false;
        let retryIdleTimer: ReturnType<typeof setTimeout> | undefined;

        const tryFinish = (): void => {
          if (!settled && serverClosed && pollerStopped) {
            settled = true;
            clearTimeout(forceTimer);
            if (retryIdleTimer !== undefined) {
              clearTimeout(retryIdleTimer);
              retryIdleTimer = undefined;
            }
            resolve();
          }
        };

        const forceTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          if (retryIdleTimer !== undefined) {
            clearTimeout(retryIdleTimer);
            retryIdleTimer = undefined;
          }
          if ("closeAllConnections" in server && typeof server.closeAllConnections === "function") {
            server.closeAllConnections();
          }
          resolve();
        }, 450);

        // 1. Stop accepting new TCP connections & close already-idle keep-alive sockets at t=0.
        server.close(() => {
          serverClosed = true;
          tryFinish();
        });
        if ("closeIdleConnections" in server && typeof server.closeIdleConnections === "function") {
          server.closeIdleConnections();
        }

        // 2. Cancel gRPC channel immediately so in-flight Zaino RPCs abort promptly.
        try {
          zaino.close();
        } catch {
          // Ignore already-closed gRPC channel errors during shutdown
        }

        // 3. Stop poller (aborting slow HTTP probes) & close active SSE streams concurrently.
        void poller
          .stop({ abortInFlight: true, timeoutMs: 150 })
          .catch(() => {})
          .finally(() => {
            pollerStopped = true;
            tryFinish();
          });

        void closeAllStreams(150)
          .catch(() => {})
          .then(async () => {
            if (settled) return;
            await new Promise<void>((r) => setImmediate(r));
            if (settled) return;
            if (
              "closeIdleConnections" in server &&
              typeof server.closeIdleConnections === "function"
            ) {
              server.closeIdleConnections();
              retryIdleTimer = setTimeout(() => {
                if (
                  !settled &&
                  "closeIdleConnections" in server &&
                  typeof server.closeIdleConnections === "function"
                ) {
                  server.closeIdleConnections();
                }
              }, 25);
              retryIdleTimer.unref?.();
            }
          });
      });
    })();

    return shutdownPromise;
  };

  if (options?.registerSignalHandlers !== false) {
    onSigInt = () => {
      void shutdown("SIGINT");
    };
    onSigTerm = () => {
      void shutdown("SIGTERM");
    };
    process.once("SIGINT", onSigInt);
    process.once("SIGTERM", onSigTerm);
  }

  return { server, poller, store, zaino, shutdown };
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(path.resolve(process.argv[1]!)).href === import.meta.url;

if (isEntrypoint) {
  startCockpitServer();
}
