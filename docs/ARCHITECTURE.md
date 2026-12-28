# System Architecture & API Reference (`z3-probe v0.2.0`)

## 1. Service Topology

`z3-probe` attaches as a read-only observer to the three services in a [`ZcashFoundation/z3`](https://github.com/ZcashFoundation/z3) deployment (or standalone local Z3 daemons):

```mermaid
flowchart TB
    subgraph Operator["Operator Workstation / CI Runner"]
        Browser["Browser UI (Local Assets, CSP default-src 'self')"]
        GitHubCI["CI Pipeline (z3-probe check --format sarif)"]
    end

    subgraph CockpitHost["z3-probe (127.0.0.1:8088, Non-Root, Read-Only Rootfs)"]
        Hono["Hono HTTP & SSE Server (Body Caps, Rate Limits)"]
        Poller["Serialized Z3Poller (Monotonic Unix-Sec Ticks)"]
        Store["RingBufferStore (17,280 Slots, 24h Rolling RAM)"]
        Shared["Shared Core (163-Entry Catalog, Analyzer, Sanitizer)"]
    end

    subgraph Z3Stack["Z3 Node Stack (z3-mainnet / z3-testnet)"]
        Zebra["zebrad (:8232/:18232 JSON-RPC, :8080 Health, :9999 Prometheus)"]
        Zaino["zainod (:8137 ZIP-307 gRPC, :8237 JSON-RPC)"]
        Zallet["zallet (:28232 JSON-RPC getwalletstatus, Optional)"]
    end

    Browser <-->|"HTTP GET/POST + SSE /api/v1/stream"| Hono
    GitHubCI -->|"Exit Code + SARIF v2.1.0"| Shared
    Hono --> Store
    Hono --> Shared
    Poller --> Store
    Poller -->|"getblockchaininfo, getnetworkinfo, getmempoolinfo, /healthy, /metrics"| Zebra
    Poller -->|"GetLightdInfo, GetLatestBlock (+ optional :8237 probe)"| Zaino
    Poller -.->|"getwalletstatus (Cookie or [[rpc.auth]])"| Zallet
```

## 2. Module Layout

- **`src/shared/` (Shared Core for server, CLI, and browser builds):**
  - `contracts.ts`: `Z3HealthSnapshot` and `ColumnarHistoryResponse` types, `STRICT_CSP_HEADER`, and the static read-only RPC/gRPC allowlists (`READ_ONLY_ZEBRA_METHODS`, `READ_ONLY_ZAINO_METHODS`, `READ_ONLY_ZAINO_RPC_METHODS`, `READ_ONLY_ZALLET_METHODS`) enforced by `assertReadOnlyMethod`.
  - `catalog/z3RpcCatalog.ts`: 163-entry migration catalog (`135` legacy `zcashd 6.20.0` RPCs, `5` Zebra 7.0+ RPCs, `14` Zallet `0.1.0-beta+` RPCs, and `9` ZMQ / `/rest/*` / `-*notify` integration hooks), including `zebrad --zcashd-compat` sidecar markers (`supported | pool_restricted | excluded`) and `Partial` response/parameter notes.
  - `migration/analyzer.ts` & `migration/formatters.ts`: comment-aware polyglot scanner (`zcash-cli`, `curl`, TypeScript/JS, Python, Rust, Go, JSON-RPC, `zcash.conf`) with parameter-hazard detection and Markdown, JSON, and SARIF v2.1.0 formatters.
  - `sanitizer/bundleSanitizerCore.ts`, `sanitizer/bip39Words.ts`, `sanitizer/diffPreview.ts`, and `sanitizer/sampleConfigs.ts`: linear-time `O(N)` secret redaction engine, side-by-side line diff alignment, and screen-share input masking.

- **`src/server/` (Telemetry Poller & HTTP/SSE Server):**
  - `clients/zebraClient.ts`: JSON-RPC client supporting rotation-aware `.cookie` authentication and HTTP Basic Auth, `:8080/healthy` and `:8080/ready` HTTP probes, and `:9999/metrics` Prometheus text parsing (measuring primary RPC latency independently from auxiliary HTTP probes).
  - `clients/zainoClient.ts`: `@grpc/grpc-js` client with an embedded JSON protobuf descriptor for ZIP-307 `CompactTxStreamer` (`GetLightdInfo`, `GetLatestBlock` on `:8137` or standalone `:9067`) plus optional `:8237` JSON-RPC reachability checks.
  - `clients/zalletClient.ts`: read-only `getwalletstatus` client (`:28232`), reporting `degraded` on `HTTP 401/403` auth errors and `not_configured` when `ZALLET_RPC_URL` is empty.
  - `store/ringBufferStore.ts` & `poller/z3Poller.ts`: fixed `17,280`-slot circular buffer (24h at 5s intervals), nearest-rank `p50`/`p95` latency percentiles, zero-height initial-sync lag calculation, and serialized `.unref()` timer scheduling with monotonic Unix-second timestamps.
  - `api/{routes,requestSchemas,securityHeaders,rateLimiter,sseStreamPool,smokeTestRunner,staticSpa}.ts`: Hono routes, Zod payload validation, bounded SSE stream pool with `< 1s` `SIGTERM` drain, proxy-aware per-IP sliding-window rate limits, server-pinned smoke tests, and path-traversal-safe static SPA asset serving.

- **`src/cli/index.ts` (Command-Line Scanner & Server Entrypoint):**
  - Implements `z3-probe serve` and `z3-probe check <file|dir|->`.

- **`src/web/` (Browser UI):**
  - `screens/{OverviewScreen,MigrationVerifierScreen,DiagnosticsScreen}.tsx`: hash-routed screens (`#overview`, `#migration`, `#diagnostics`).
  - `features/overview/*` & `components/UPlotTelemetryCharts.tsx`: daemon status cards, 60-tick availability strip (merged from `/api/v1/history` and live `/api/v1/stream` events), searchable `:9999` Prometheus counter drawer, and dual synchronized Canvas charts with drag-to-zoom.
  - `features/migration/*`: multi-file and directory drag-and-drop workspace, line-numbered editor (`L1..LN`), filterable 163-rule matrix, and client-side `.md` / `.json` / `.sarif` downloads.
  - `features/diagnostics/*`: multi-file `.toml` / `.conf` tab routing, screen-share input masking, `[REDACTED_*]` split-diff viewer, and sanitized GitHub Issue Markdown builder.

## 3. HTTP & SSE API Reference (`/api/v1`)

All responses (including static files, SSE streams, and `4xx`/`5xx` error payloads) carry:

- `Content-Security-Policy`: `default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self'; object-src 'none'; frame-ancestors 'none'`
- `X-Content-Type-Options: nosniff`
- `X-Frame-Options: DENY`
- `Referrer-Policy: no-referrer`
- `Cache-Control: no-store` (on all `/api/*` routes)

### Endpoints

#### `GET /api/v1/health`

Returns the latest single `Z3HealthSnapshot` JSON object from `RingBufferStore` (or triggers an immediate poll if the buffer is empty):

- Fields: `timestampMs`, `timestampSec`, `demoMode`, optional `publicDemoMode` (`true` when `PUBLIC_READONLY_DEMO=true`), `zebra` (`ZebraNodeStatus`), `zaino` (`ZainoIndexerStatus`), `zallet` (`ZalletWalletStatus`), `indexerLagBlocks`, `overallStatus`, and `latencies` (`{ zebra, zaino, zallet }` rolling `p50` and `p95` in milliseconds).

#### `GET /api/v1/history`

Returns windowed columnar time-series arrays (`ColumnarHistoryResponse`) formatted for `uPlot`:

- **Query Parameters:**
  - `window` *(optional, default `1h`)*: One of `15m`, `1h`, `6h`, `24h`. Any other value returns `HTTP 400` (`VALIDATION_ERROR`).
- **Response Fields:**
  - `window`: `"15m" | "1h" | "6h" | "24h"`
  - `timestamps`: `number[]` (monotonic Unix timestamps in **seconds**)
  - `zebraHeight`: `Array<number | null>`
  - `zainoHeight`: `Array<number | null>`
  - `lagBlocks`: `Array<number | null>`
  - `zebraRpcMs`: `Array<number | null>`
  - `zainoGrpcMs`: `Array<number | null>`
  - `peerCount`: `Array<number | null>`
  - `mempoolTxCount`: `Array<number | null>`
  - `latencies`: `{ zebra: { p50, p95 }, zaino: { p50, p95 }, zallet: { p50, p95 } }` computed across online samples in the selected window

#### `GET /api/v1/stream`

Opens a `text/event-stream` Server-Sent Events feed:

- Immediately emits an initial `event: snapshot` frame (`id: <timestampMs>`, `data: <Z3HealthSnapshot JSON>`), followed by live `event: snapshot` frames on each poll tick and `event: heartbeat` (`data: {"timestampSec":...}`) frames every `SSE_HEARTBEAT_MS` (`15,000` ms default).
- Concurrent streams are capped at `MAX_SSE_CLIENTS` (`50` default in server code, `64` in Docker Compose overlays). Excess connections receive `HTTP 429` (`{ "code": "SSE_CAPACITY_EXCEEDED" }`) with `Retry-After: 15`.

#### `GET /api/v1/migration/catalog`

Returns filtered rules from the 163-entry `zcashd 6.20.0 -> Z3` catalog:

- **Query Parameters:**
  - `q` *(optional, max `128` chars)*: Case-insensitive substring match against rule `id`, `legacyMethod`, `summary`, `replacementExample`, and `category`.
  - `status` *(optional, max `64` chars)*: Filter by `MigrationRuleStatus` (`supported_zebra`, `moved_zallet`, `moved_zaino`, `changed_behavior`, `removed`) or `UpstreamMigrationStatus` (`Done`, `Partial`, `Stub`, `Replaced`, `Planned`, `Deferred`, `Undecided`, `Retired`, `New`).
  - `owner` *(optional, max `64` chars)*: Filter by target owner (`zebra`, `zallet`, `zaino`, `none`).
  - `category` *(optional, max `64` chars)*: Filter by `MigrationRuleCategory` (accepts `address_index` as an alias for `addressindex`).
- **Response Fields:** `{ total, catalogTotal, rules, countsByUpstreamStatus }`.

#### `POST /api/v1/migration/check`

Runs static polyglot migration analysis and an optional read-only daemon smoke test:

- **Body & Schema Limits:** Raw HTTP request body `<= 256 KB` (`262,144` bytes; larger bodies return `HTTP 413` `PAYLOAD_TOO_LARGE`). Strict JSON object:
  - `sourceText` or `source` *(required string, max `250,000` chars)*
  - `fileName` *(optional string, max `256` chars)*
  - `smokeTest` *(optional boolean, default `false`)*: When `true`, probes only the server's configured `ZEBRA_RPC_URL`, `ZAINO_GRPC_TARGET`, and `ZALLET_RPC_URL` via read-only allowlists and attaches `smokeTest` (`{ pinnedTargets: true, readOnlyEnforced: true, ok, checks }`) to the `MigrationAuditReport`.
- **Target-Override Rejection:** Supplying any target override key (`zebraUrl`, `zainoTarget`, `zalletUrl`, `targetUrl`, `rpcUrl`, `url`, `endpoint`, `host`, `targets`, `smokeTestTarget`, `smokeTestUrls`) in the JSON body or query string returns `SSRF_TARGET_FORBIDDEN` (`HTTP 400` by default, `HTTP 403` when `PUBLIC_READONLY_DEMO=true`).

#### `POST /api/v1/diagnostics/bundle` & `POST /api/v1/bundle`

Scrubs submitted config files and a cloned copy of the latest ring-buffer snapshot (`errorMessage` fields) into a `SanitizedSupportBundle` JSON document without mutating `RingBufferStore`. `POST /api/v1/bundle` is served identically as a backward-compatible route alias.

- **Body & Schema Limits:** Raw HTTP request body `<= 256 KB` (`262,144` bytes; larger bodies return `HTTP 413` `PAYLOAD_TOO_LARGE`). Strict JSON object:
  - `configFiles` *(optional array, max `32` entries)*: Each item `{ name: string, content: string }` where `name` is `1..128` chars (rejecting `..`, NUL bytes, and `__proto__` / `constructor` / `prototype`) and `content` is at most `200,000` chars.
  - `configs` *(optional `Record<string, string>`)*: Map of filename (`1..128` chars, same path/prototype guards) to raw content (max `200,000` chars per entry).
  - `redactNetworkAddresses` *(optional boolean, alias `redactIps`, default `true`)*: When `true`, scrubs external IPv4/IPv6 peer addresses and `.onion` hosts while preserving loopback binds (`127.0.0.1`, `::1`, `0.0.0.0`).
- **Response Fields:** `SanitizedSupportBundle` (`generatedAtIso`, `cockpitVersion`, `redactionApplied: true`, `redactedFieldCount`, `ipAddressesRedacted`, `latestSnapshot`, `recentLagHistory`, `sanitizedConfigs`, `redactionBreakdown`).

### Rate-Limit Headers (`PUBLIC_READONLY_DEMO=true`)

When `PUBLIC_READONLY_DEMO=true`, `/api/*` requests are metered per client IP across separate `GET` (`RATE_LIMIT_GET_MAX`, default `120`) and `POST` (`RATE_LIMIT_POST_MAX`, default `20`) sliding windows (`RATE_LIMIT_WINDOW_MS`, default `60,000` ms):

- `X-RateLimit-Limit`: Maximum requests allowed in the current window for that method bucket.
- `X-RateLimit-Remaining`: Remaining requests in the current window.
- `Retry-After`: Seconds until capacity recovers (attached on `HTTP 429` responses for both per-IP rate limits and `SSE_CAPACITY_EXCEEDED`).

### HTTP Status Codes

| Status | Error Code(s) | Condition |
| :---: | :--- | :--- |
| `200` | — | Successful API JSON response, `text/event-stream` SSE connection, or static SPA asset. |
| `400` | `INVALID_BODY`, `INVALID_JSON`, `VALIDATION_ERROR`, `SSRF_TARGET_FORBIDDEN` | Malformed or empty JSON body, Zod schema failure, URL path-traversal sequence, or forbidden target-override field when `PUBLIC_READONLY_DEMO=false`. |
| `403` | `SSRF_TARGET_FORBIDDEN`, `SECURITY_READ_ONLY_VIOLATION` | Forbidden target-override field when `PUBLIC_READONLY_DEMO=true`, or blocked non-allowlisted daemon RPC/gRPC method. |
| `404` | `NOT_FOUND` | Unknown `/api/*` route or missing static asset under `/assets/*`. |
| `413` | `PAYLOAD_TOO_LARGE` | Request body on `POST /api/v1/migration/check`, `POST /api/v1/diagnostics/bundle`, or `POST /api/v1/bundle` exceeds `256 KB`. |
| `429` | `RATE_LIMIT_EXCEEDED`, `SSE_CAPACITY_EXCEEDED` | Per-IP sliding-window limit exceeded (`PUBLIC_READONLY_DEMO=true`) or `MAX_SSE_CLIENTS` concurrent stream cap reached. |
| `500` | `INTERNAL_ERROR` | Unhandled server exception (still wrapped with `STRICT_CSP_HEADER`). |
