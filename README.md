# z3-probe

Read-only status monitor, config secret scrubber, and `zcashd` / `lightwalletd` -> Z3 migration verifier (Web UI + CLI + SARIF v2.1.0) for the modular Zcash node stack (`Zebra` + `Zaino` + `Zallet`).

`z3-probe` attaches to a [`ZcashFoundation/z3`](https://github.com/ZcashFoundation/z3) deployment or standalone Z3 daemons over read-only JSON-RPC, HTTP health/metrics, and ZIP-307 gRPC endpoints. Node operators, exchanges, mining pools, and wallet developers can use it to track indexer block lag and rolling RPC latencies, diff live `Zebra`/`Zallet` OpenRPC (`rpc.discover`) schemas against the 163-entry `zcashd -> Z3` catalog, verify ZIP-307 wire parity between `lightwalletd` and `Zaino` before cutover, and scrub secrets from `zebrad.toml` / `zaino.toml` / `zallet.toml` / `zcash.conf` before filing bug reports.

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for the component diagram, module layout, and HTTP/SSE API specification.

## Design Notes

- Outbound daemon calls are restricted by static method allowlists in `src/shared/contracts.ts` (`READ_ONLY_ZEBRA_METHODS`, `READ_ONLY_ZAINO_METHODS`, `READ_ONLY_ZAINO_RPC_METHODS`, `READ_ONLY_ZALLET_METHODS`). The process never accesses spending keys, unlocks `Zallet` `age` identities, signs PCZTs, or invokes `SendTransaction`.
- Fonts (`Inter`, `JetBrains Mono`), icons, and `uPlot` Canvas charts are bundled locally into `dist/web` (`< 175 KB` gzipped JS) and served under `Content-Security-Policy: default-src 'self'` with no external CDN requests or analytics.
- Rolling 24-hour telemetry (`17,280` samples at 5-second intervals) stays in a `< 4 MB` in-memory ring buffer with no external database, and can forward lag/branch/offline transitions to a local Prometheus AlertManager v2 endpoint (`ALERTMANAGER_URL`).
- Container overlays run unprivileged (`node` or `nonroot`) with a read-only root filesystem, `cap_drop: [ALL]`, `no-new-privileges:true`, and a `127.0.0.1:8088` host bind by default.
- Licensed under `MIT OR Apache-2.0` to match `Zebra`, `Zaino`, and `Zallet`; runtime dependencies are checked in CI via `npm run check:licenses`.

## Quickstart

### 1. Docker Compose Sidecar with `ZcashFoundation/z3`

`docker-compose.probe.yml` attaches to an existing [`ZcashFoundation/z3`](https://github.com/ZcashFoundation/z3) Docker network (`z3-mainnet` or `z3-testnet`) and mounts the shared Zebra `.cookie` volume read-only at `/var/run/auth:ro`:

```bash
# Attach to a running Z3 Mainnet stack (z3-mainnet + z3-mainnet-cookie)
docker compose -f docker-compose.probe.yml up --build -d

# Attach to a running Z3 Testnet stack (z3-testnet + z3-testnet-cookie, Zebra :18232)
Z3_NETWORK=z3-testnet Z3_COOKIE_VOLUME=z3-testnet-cookie ZEBRA_RPC_URL=http://zebra:18232 \
  docker compose -f docker-compose.probe.yml up --build -d
```

Open `http://127.0.0.1:8088` (or forward `:8088` over SSH).

To build the standalone single-binary image based on `gcr.io/distroless/static-debian12:nonroot` (compiled with Bun and packaged with only its required `glibc` and NSS shared libraries):

```bash
docker build -f Dockerfile.distroless -t z3-probe:distroless .
```

### 2. Local Node.js Server or Standalone Binary

Requires Node.js `>= 22.0.0`:

```bash
npm ci
npm run build

# Start against local Z3 daemons (127.0.0.1:8088)
node dist/cli/index.js serve

# Or preview with synthetic Z3 Testnet telemetry when no daemons are running
DEMO_MODE=true node dist/cli/index.js serve
```

If Bun is installed, you can compile a single native executable (`dist/z3-probe`):

```bash
npm run build:binary
DEMO_MODE=true ./dist/z3-probe serve
```

### 3. Public Read-Only Testnet Portal (`docker-compose.demo-testnet.yml`)

Expose a rate-limited Testnet status and migration portal behind Caddy (`80/443`) while keeping `Zebra` (`:18232/:8080/:9999`) and `Zaino` (`:8137/:8237`) unexposed on the internal `z3-testnet` Docker network:

```bash
DEMO_DOMAIN=z3-demo.example.org docker compose -f docker-compose.demo-testnet.yml up --build -d
```

### 4. Static Client-Side Bundle (`VITE_STATIC_DEMO=true`)

Build a standalone static frontend (`dist/web/`) that runs on any static host without a backend process:

```bash
npm run build:demo-static
```

## CLI Reference (`z3-probe`)

After `npm run build` (or `npm link` / `npm run build:binary`), the `z3-probe` entrypoint (`dist/cli/index.js`) provides three subcommands:

```text
z3-probe serve
z3-probe check [file|dir|-] [options]
z3-probe compare-indexer --legacy <host:port> --zaino <host:port> [options]
```

### Subcommands

- `z3-probe serve` (default when invoked without arguments): Starts the read-only HTTP, SSE, and static web UI server configured via environment variables. Accepts `-h` / `--help`; unexpected trailing arguments exit with code `2`.
- `z3-probe check [file|dir|-]`: Scans TypeScript/JavaScript, Python, Rust, Go, shell/`curl` scripts, JSON-RPC payloads, and `zcash.conf` files for legacy `zcashd 6.20.0` RPCs, `/rest/*` paths, ZMQ topics, `-*notify` hooks, and Z3 parameter hazards. Also supports `--smoke-test` and `--schema-diff` (`rpc.discover` OpenRPC diffing against live `Zebra` and `Zallet` endpoints).
  - Passing a directory walks it recursively while skipping hidden directories (`.git`, etc.), `node_modules`, `dist`, `build`, `target`, `coverage`, `__pycache__`, `venv`, symlinks, binary files, and files larger than `2 MB`.
  - Passing `-` reads source text from `stdin`.
- `z3-probe compare-indexer`: Runs five read-only unary ZIP-307 `CompactTxStreamer` probes (`GetLightdInfo` including `upgradeName` and `upgradeHeight`, `GetLatestBlock`, `GetBlock`, `GetTreeState`, and `GetTransaction` on an unindexed all-zero sentinel `txid` checking both gRPC status `5 NOT_FOUND` and case-sensitive `TorClient.swift` error-text compatibility) against a legacy `lightwalletd` endpoint and a target `Zaino` endpoint at a shared reference height.

### Flags for `z3-probe check`

| Flag | Default | Description |
| :--- | :--- | :--- |
| `--format <md\|json\|sarif>` | `md` | Report output format: Markdown table (`md`), structured JSON (`json`), or GitHub Code Scanning `SARIF v2.1.0` (`sarif`). |
| `-o, --output <path>` | *(stdout only)* | Write the rendered report to `<path>` in addition to printing to `stdout`. |
| `--fail-on <policy>` | `removed` | Threshold for exit code `1`: `removed` (removed items only), `changed` (`removed`, `changed_behavior`, or parameter hazards), `deprecated` (`removed`, `changed_behavior`, `moved_zallet`, `moved_zaino`, or hazards), `all` (any finding), or `none` (never fail on static findings). |
| `--fail-on-deprecated` | `false` | Shorthand alias for `--fail-on deprecated`. |
| `--strict` | `false` | Exit `1` on `removed`, `changed_behavior`, `moved_zallet`, `moved_zaino`, parameter hazards, or `Partial` field-compatibility warnings. |
| `--smoke-test` | `false` | Probe reachable `Zebra` (`getblockchaininfo`), `Zaino` (`GetLightdInfo`), and `Zallet` (`getwalletstatus`) endpoints using only the read-only method allowlists. Fails if no endpoint is configured or any configured service reports `offline` or `degraded`. |
| `--schema-diff` | `false` | Query `rpc.discover` on configured `Zebra` / `Zallet` endpoints (standalone or alongside a file scan) and diff live methods against the 163-entry static catalog. |
| `--zebra-url <url>` | `$ZEBRA_RPC_URL` | Zebra JSON-RPC URL for `--smoke-test` / `--schema-diff`. |
| `--zaino-target <host:port>` | `$ZAINO_GRPC_TARGET` | Zaino ZIP-307 gRPC `host:port` target for `--smoke-test`. |
| `--zallet-url <url>` | `$ZALLET_RPC_URL` | Zallet JSON-RPC URL for `--smoke-test` / `--schema-diff`. |
| `--zebra-cookie <path>` | `$ZEBRA_COOKIE_PATH` | Zebra `.cookie` file path for `--smoke-test` / `--schema-diff`. |
| `--zallet-cookie <path>` | `$ZALLET_COOKIE_PATH` | Zallet `.cookie` file path for `--smoke-test` / `--schema-diff`. |
| `-h, --help` | — | Show CLI or subcommand usage information and exit `0`. |
| `-v, --version` | — | Print the CLI version (`0.4.1`) and exit `0`. |

> Authentication Note: CLI `check --smoke-test` and `--schema-diff` authenticate to `Zebra` and `Zallet` via `.cookie` files (`--zebra-cookie` / `ZEBRA_COOKIE_PATH` and `--zallet-cookie` / `ZALLET_COOKIE_PATH`). HTTP Basic Auth environment variables (`ZEBRA_RPC_USER`, `ZEBRA_RPC_PASSWORD`, `ZALLET_RPC_USER`, `ZALLET_RPC_PASSWORD`) apply to `z3-probe serve`.

### Flags for `z3-probe compare-indexer`

| Flag | Default | Description |
| :--- | :--- | :--- |
| `--legacy <host:port>` | `$LEGACY_LIGHTWALLETD_GRPC_TARGET` | Legacy `lightwalletd` ZIP-307 gRPC target (for example `127.0.0.1:9067`). |
| `--zaino, --target <host:port>` | `$ZAINO_GRPC_TARGET` | Target `Zaino` ZIP-307 gRPC target (for example `127.0.0.1:8137`). |
| `--height <n>` | *(min shared tip)* | Pin block/tree comparison (`GetBlock` and `GetTreeState`) to block height `<n>`. |
| `--max-lag <n>` | `2` | Maximum allowed tip delta in blocks before reporting `lagging`. |
| `--timeout-ms <ms>` | `3500` | Per-call unary gRPC deadline in milliseconds. |
| `--legacy-tls` / `--zaino-tls` | `false` | Enable TLS credentials on the legacy or target gRPC channel. |
| `--strict` | `false` | Exit `1` on `lagging` in addition to `diverged` and `unreachable`. |
| `--format <md\|json>` | `md` | Render parity report as Markdown (`md`) or JSON (`json`). |
| `-o, --output <path>` | *(stdout only)* | Write the parity report to `<path>`. |

### Exit Codes

| Code | Meaning |
| :---: | :--- |
| `0` | Success (`check` stayed below `--fail-on` / `--strict`, or `compare-indexer` reported `ready` / non-strict `lagging`). |
| `1` | Policy threshold exceeded, `--smoke-test` failed, or `compare-indexer` detected `diverged` / `unreachable` (or `lagging` with `--strict`). |
| `2` | Invalid command/flag syntax, unreadable target file, or unwritable `--output` destination. |

### CLI Examples

```bash
# Audit a repository and emit SARIF v2.1.0 for GitHub Code Scanning
node dist/cli/index.js check ./path/to/service \
  --format sarif \
  --fail-on changed \
  -o z3-migration.sarif

# Diff a live Zebra node's OpenRPC (rpc.discover) methods against the static catalog
node dist/cli/index.js check --schema-diff \
  --zebra-url http://127.0.0.1:8232 \
  --zebra-cookie /var/run/auth/.cookie

# Verify ZIP-307 wire parity between lightwalletd (:9067) and Zaino (:8137) before cutover
node dist/cli/index.js compare-indexer \
  --legacy 127.0.0.1:9067 \
  --zaino 127.0.0.1:8137 \
  --max-lag 2 \
  --strict
```

Sample Markdown output (`node dist/cli/index.js check tests/fixtures/migration --format md`):

```text
## `zcashd -> Z3` Migration Audit Report

- Files scanned: **7**
- Supported on Zebra: **10**
- Moved to Zallet: **10**
- Moved to Zaino: **1**
- Changed behavior: **9**
- Removed (action required): **12**

| File | Line | Call | Status | Upstream | Compat | Target | Notes / Hazards |
| :--- | ---: | :--- | :--- | :--- | :--- | :--- | :--- |
| exchange-payout.ts | 21 | `getblock` | `supported_zebra` | `Partial` | `supported` | `zebra` | [ERROR] Zebra rejects boolean verbosity (true/false) on getblock. |
| exchange-payout.ts | 23 | `z_sendmany` | `moved_zallet` | `Done` | `pool_restricted` | `zallet` | [ERROR] Zallet rejects non-null explicit numeric fee on z_sendmany (ZIP-317 fees are mandatory). |
| exchange-payout.ts | 24 | `z_shieldcoinbase` | `moved_zallet` | `Done` | `pool_restricted` | `zallet` | [ERROR] Wildcard "*" fromaddress is rejected by Zallet on z_shieldcoinbase (InvalidParameter). |
| indexer-worker.py | 14 | `/rest/` | `removed` | `Undecided` | `supported` | `none` | Legacy HTTP /rest/* is unsupported in Zebra; use JSON-RPC (:8232). |
```

## Web UI & Keyboard Navigation

- `#overview` (`/ #overview?win=24h`): Tracks `indexerLagBlocks = max(0, zebra.blocks - zaino.indexedHeight)` (`0-2` synced, `> 2` warning, `> 10` critical), active consensus branch ID (`NU5`..`NU6.3` / post-NU8) and shielded value pools (`Transparent`, `Sprout`, `Sapling`, `Orchard`, `Lockbox`, `Ironwood`), a 60-tick availability strip, synchronized `uPlot` height/lag and RPC latency charts (`15m | 1h | 6h | 24h`), `:8080/healthy` & `:8080/ready` badges, and a searchable `:9999/metrics` Prometheus counter drawer.
- `#migration` (`?view=audit | catalog | schema-diff | cutover`): Polyglot file/folder migration scanner, 163-entry searchable Z3 RPC catalog, live/local OpenRPC (`rpc.discover`) schema diff viewer, and ZIP-307 `lightwalletd -> Zaino` parity inspector + `lightwalletd` flags -> `zainod.toml` translator.
- `#diagnostics` (`?tab=zallet.toml`): Multi-file `.toml` / `.conf` workspace with side-by-side `[REDACTED_*]` diff preview, screen-share input masking (`•••••••• (N chars)`), optional IPv4/IPv6/Tor redaction toggle, and sanitized GitHub Issue Markdown export.

| Key | Action (outside text inputs) |
| :---: | :--- |
| `Cmd+K` / `Ctrl+K` or `/` | Open 163-entry Z3 RPC Command Palette |
| `1` / `2` / `3` | Switch between Overview, Migration Verifier, and Diagnostics |
| `?` | Toggle keyboard shortcut reference |
| `Esc` | Close active modal or command palette |

## Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `COCKPIT_HOST` | `127.0.0.1` | HTTP bind address (`0.0.0.0` inside Docker images). |
| `COCKPIT_PORT` | `8088` | HTTP listen port. |
| `STATIC_DIR` | `./dist/web` | Path to compiled frontend static assets (`/app/dist/web` in distroless). |
| `POLL_INTERVAL_MS` | `5000` | Daemon polling interval in milliseconds (minimum `25`). |
| `SSE_HEARTBEAT_MS` | `15000` | Server-Sent Events `event: heartbeat` interval in milliseconds. |
| `ZEBRA_RPC_URL` | `http://127.0.0.1:8232` | Zebra JSON-RPC URL (`:8232` Mainnet, `:18232` Testnet; leave empty to mark `not_configured`). |
| `ZEBRA_HEALTH_URL` | *(unset)* | Optional Zebra HTTP health base URL (`http://127.0.0.1:8080` or `http://zebra:8080`) for `/healthy` and `/ready` probes. |
| `ZEBRA_METRICS_URL` | `http://127.0.0.1:9999/metrics` | Zebra Prometheus metrics scrape endpoint. |
| `ZEBRA_COOKIE_PATH` | *(unset)* | Path to Zebra `.cookie` file (`/var/run/auth/.cookie` in Compose). Takes precedence over Basic Auth when readable. |
| `ZEBRA_RPC_USER` | *(unset)* | Optional HTTP Basic Auth username for Zebra JSON-RPC when cookie auth is not used. |
| `ZEBRA_RPC_PASSWORD` | *(unset)* | Optional HTTP Basic Auth password for Zebra JSON-RPC when cookie auth is not used. |
| `ZAINO_GRPC_TARGET` | `127.0.0.1:8137` | Zaino ZIP-307 `CompactTxStreamer` gRPC `host:port` (`zaino:8137` in Z3 Compose, `:9067` standalone). |
| `ZAINO_USE_TLS` | `false` | Enable TLS credentials on the `ZAINO_GRPC_TARGET` parity probe channel. |
| `ZAINO_RPC_URL` | *(unset)* | Optional Zaino JSON-RPC endpoint (`http://zaino:8237`) for auxiliary reachability and latency probes. |
| `ZAINO_JSON_RPC_URL` | *(unset)* | Alias for `ZAINO_RPC_URL` when `ZAINO_RPC_URL` is unset. |
| `LEGACY_LIGHTWALLETD_GRPC_TARGET` | *(unset)* | Optional legacy `lightwalletd` gRPC `host:port` (`127.0.0.1:9067`) used by `POST /api/v1/indexer/parity`. |
| `LEGACY_LIGHTWALLETD_USE_TLS` | `false` | Enable TLS credentials on `LEGACY_LIGHTWALLETD_GRPC_TARGET`. |
| `ZALLET_RPC_URL` | *(unset)* | Optional Zallet JSON-RPC endpoint (`http://127.0.0.1:28232` or `http://zallet:28232`); reports `not_configured` when empty. |
| `ZALLET_COOKIE_PATH` | *(unset)* | Optional path to a Zallet `.cookie` file. |
| `ZALLET_RPC_USER` | *(unset)* | Optional HTTP Basic Auth username matching a `[[rpc.auth]]` entry in `zallet.toml`. |
| `ZALLET_RPC_PASSWORD` | *(unset)* | Optional HTTP Basic Auth password matching a `[[rpc.auth]]` entry in `zallet.toml`. |
| `ALERTMANAGER_URL` | *(unset)* | Optional Prometheus AlertManager v2 base URL (`http://127.0.0.1:9093`) for `Z3IndexerLagHigh`, `Z3ConsensusBranchMismatch`, and `Z3DaemonOffline` webhooks (disabled when unset or in `PUBLIC_READONLY_DEMO`). |
| `DEMO_MODE` | `false` | Emit synthetic Z3 Testnet telemetry without contacting live daemons. |
| `PUBLIC_READONLY_DEMO` | `false` | Activate per-IP sliding-window rate limits, `HTTP 403` target-override blocks, and `publicDemoMode` markers. |
| `MAX_SSE_CLIENTS` | `50` | Maximum concurrent `/api/v1/stream` SSE connections (`64` in Compose overlays; fallback alias `PUBLIC_DEMO_MAX_SSE_CLIENTS`). |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Sliding-window duration in milliseconds when `PUBLIC_READONLY_DEMO=true`. |
| `RATE_LIMIT_GET_MAX` | `120` | Max `GET /api/*` requests per client IP per window in `PUBLIC_READONLY_DEMO` mode (fallback `RATE_LIMIT_RPM`). |
| `RATE_LIMIT_POST_MAX` | `20` | Max `POST /api/*` requests per client IP per window in `PUBLIC_READONLY_DEMO` mode (fallback `PUBLIC_DEMO_POST_LIMIT` / `RATE_LIMIT_RPM`). |
| `TRUST_PROXY` | *(loopback auto)* | Proxy header trust policy: unset trusts `X-Forwarded-For` / `X-Real-IP` only from local loopback sockets; set `true` behind a Docker bridge proxy (such as Caddy) or `false` to ignore forwarded headers everywhere. |
| `Z3_NETWORK` / `Z3_COOKIE_VOLUME` | `z3-mainnet` / `z3-mainnet-cookie` | External Docker network and read-only cookie volume names consumed by `docker-compose.probe.yml`. |
| `DEMO_DOMAIN` | `localhost` | TLS site domain consumed by `Caddyfile` in `docker-compose.demo-testnet.yml`. |

## Connecting to a Real Z3 Stack & Troubleshooting

### 1. Docker `.cookie` Permissions (`0600` UID/GID Alignment)

When `enable_cookie_auth = true` is active in `zebrad.toml`, `zebrad` writes `.cookie` with mode `0600` owned by the `zebrad` process UID/GID. Meanwhile:

- `Dockerfile` (`node:22-alpine`) runs as `USER node` (`UID 1000`, `GID 1000`).
- `Dockerfile.distroless` (`gcr.io/distroless/static-debian12:nonroot`) runs as `USER nonroot` (`UID 65532`, `GID 65532`).

If `z3-probe` reports `Zebra` as `degraded` (`HTTP 401`) or cannot read `/var/run/auth/.cookie` (`EACCES`), check the numeric owner of `.cookie` inside the shared Docker volume (`stat -c '%u:%g %a' /var/run/auth/.cookie`) and run `z3-probe` under the matching UID/GID (for example `user: "10001:10001"` in your Compose override) or grant group-read access via a shared GID (`group_add`). Whenever `zebrad` restarts and rotates `.cookie`, `ZebraRpcClient` automatically invalidates its cached token on `HTTP 401` and reloads the file from disk without restarting `z3-probe`.

### 2. `Zallet` `[[rpc.auth]]` Configuration

`Zallet` is optional (`zallet.connectivity` stays `not_configured` when `ZALLET_RPC_URL` is empty). To enable read-only `getwalletstatus` polling against a running `Zallet` daemon, configure an Argon2id `[[rpc.auth]]` credential entry in `zallet.toml`:

```toml
[rpc]
bind = ["127.0.0.1:28232"]

[[rpc.auth]]
user = "cockpit_reader"
pwhash = "$argon2id$v=19$m=65536,t=3,p=1$<salt>$<hash>"
```

Then supply `ZALLET_RPC_URL=http://127.0.0.1:28232` (or `http://zallet:28232` on a Docker network), `ZALLET_RPC_USER=cockpit_reader`, and `ZALLET_RPC_PASSWORD` (the corresponding password) to `z3-probe serve`. If `Zallet` returns `HTTP 401` or `HTTP 403`, `z3-probe` marks `zallet.connectivity` as `degraded` while continuing to poll `Zebra` and `Zaino`.

### 3. Upstream `Zebra`, `Zaino`, and `Zallet` Compatibility

- The 163-entry `zcashd 6.20.0 -> Z3` catalog tracks *The Zebra Book* RPC migration matrix (including `zebrad --zcashd-compat` `pool_restricted` and `excluded` markers) together with `Zallet 0.1.0-beta+` methods (`getwalletstatus`, `pczt_*`, `z_getaccount`, `z_getbalances`, `z_listtransactions`, `z_recoveraccounts`, `z_sendfromaccount`, `rpc.discover`).
- Status polling relies on read-only RPCs (`getblockchaininfo`, `getnetworkinfo`, `getmempoolinfo`), HTTP `/healthy` & `/ready`, Prometheus `/metrics`, ZIP-307 `CompactTxStreamer` (`GetLightdInfo`, `GetLatestBlock`), and `Zallet` `getwalletstatus`. Because `Zallet` remains pre-`1.0`, use `z3-probe check --schema-diff` (`rpc.discover`) against your target binary before production cutover.

### 4. GitHub Pages Static Build (`.github/workflows/pages.yml`)

Pushes to `main` (or manual `workflow_dispatch` runs) execute `.github/workflows/pages.yml`, which builds `dist/web` with `npm run build:demo-static` (`VITE_STATIC_DEMO=true`) and deploys it to GitHub Pages:

- Available in static mode: 163-entry RPC catalog & `Cmd+K` search, polyglot file and directory drag-and-drop migration scanning, `.md` / `.json` / `.sarif` downloads, local `rpc.discover.json` diffing, ZIP-307 snapshot comparison + `lightwalletd -> zainod.toml` translation, `.toml` / `.conf` secret redaction with side-by-side diff preview, and synthetic 24-hour `uPlot` charts.
- Requires `z3-probe serve`: live `Zebra` / `Zaino` / `Zallet` polling (`/api/v1/health`, `/api/v1/history`, `/api/v1/stream`), server-pinned `--smoke-test` / `rpc.discover` / `POST /api/v1/indexer/parity` probes, AlertManager webhook delivery, and server-side ring-buffer attachment on `POST /api/v1/diagnostics/bundle`.

## Development

```bash
npm ci
npm run lint
npm run check:format
npm run typecheck
npm test
npm run test:e2e
npm run build
npm run check:secrets
npm run check:licenses
```

## Documentation

- [System Architecture & HTTP/SSE API (`docs/ARCHITECTURE.md`)](docs/ARCHITECTURE.md)
- [Technical Stack & Dependency Policy (`docs/TECH_STACK.md`)](docs/TECH_STACK.md)
- [Roadmap (`docs/ROADMAP.md`)](docs/ROADMAP.md)
- [Security Policy (`SECURITY.md`)](SECURITY.md)
- [Contributing Guidelines (`CONTRIBUTING.md`)](CONTRIBUTING.md)

## License

Dual-licensed under either of:

- Apache License, Version 2.0 ([`LICENSE-APACHE`](LICENSE-APACHE))
- MIT License ([`LICENSE-MIT`](LICENSE-MIT))

at your option.
