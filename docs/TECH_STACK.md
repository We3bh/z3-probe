# Technical Stack & Dependency Policy (`z3-probe v0.2.0`)

This document describes the runtime dependencies, license policy, asset-bundling rules, and container profiles for `z3-probe`.

## 1. Runtime & Bundling Constraints

1. **Permissive Runtime Dependencies:** To stay compatible with `Zebra`, `Zaino`, and `Zallet` (`MIT OR Apache-2.0`), every production dependency must carry an approved permissive license (`MIT`, `Apache-2.0`, `ISC`, `BSD-2-Clause`, `BSD-3-Clause`, `0BSD`, `CC0-1.0`, `Unlicense`, or `OFL-1.1` for bundled fonts). `GPL-*`, `AGPL-*`, `SSPL`, and `BSL` packages are rejected in CI by `npm run check:licenses`.
2. **Self-Contained Web Assets:** All fonts, icons, and chart scripts are compiled into `dist/web`. External CDNs (`fonts.googleapis.com`, `unpkg.com`, `jsdelivr.net`), analytics SDKs, and runtime WebAssembly loaders are excluded so the browser UI runs cleanly under `default-src 'self'` on air-gapped or SSH-tunneled hosts.
3. **In-Memory Telemetry Buffer:** Rolling 24-hour telemetry (`17,280` samples at 5-second intervals) is held in a bounded `< 4 MB` circular ring buffer in process memory. No SQLite, Redis, or PostgreSQL service is required.

## 2. Production Dependencies

| Layer | Package | License | Role in `z3-probe` |
| :--- | :--- | :---: | :--- |
| **HTTP & SSE Server** | `hono`, `@hono/node-server` | `MIT` | Localhost API (`127.0.0.1:8088`), SSE `/api/v1/stream`, security headers, per-IP rate limiting, static asset serving |
| **ZIP-307 gRPC** | `@grpc/grpc-js`, `@grpc/proto-loader` | `Apache-2.0` | JavaScript gRPC client for `Zaino` `CompactTxStreamer` (`:8137` / `:9067`) using an embedded descriptor (no native C++ addons) |
| **Schema Validation** | `zod` | `MIT` | Request body validation (`<= 256 KB` cap) and RPC response parsing |
| **Web UI** | `react`, `react-dom` | `MIT` | 3-screen operator UI (`#overview`, `#migration`, `#diagnostics`) and `Cmd+K` command palette |
| **Time-Series Charts** | `uplot` | `MIT` | Canvas dual time-series charts with synchronized crosshair and drag-to-zoom |
| **Icons** | `lucide-react` | `ISC` | Tree-shaken inline SVG icons |
| **Local Fonts** | `@fontsource-variable/inter`, `@fontsource-variable/jetbrains-mono` | `OFL-1.1` | Locally bundled `.woff2` variable fonts (`font-src 'self'`) |

## 3. Build & Verification Toolchain (`devDependencies`)

- **Bundler & Minifier:** `vite` (`^6.2`), `@vitejs/plugin-react`, `@tailwindcss/vite`, `tailwindcss` (`^4.0`), `terser` (vendor/app chunk splitting, sourcemaps disabled in `dist/web`).
- **Typechecking & Formatting:** `typescript` (`^5.8`, strict mode + `--noUnusedLocals --noUnusedParameters`) and `@biomejs/biome` (`lint` + `format`).
- **Testing:** `vitest` (`^3.0`) + `happy-dom` covering unit, DOM interaction, sanitizer corpus, packaging, and subprocess end-to-end suites.
- **License & Secret Checks:** `license-checker-rseidelsohn` (`npm run check:licenses`) and `scripts/check-secrets.sh` (`npm run check:secrets`).

## 4. Delivery Profiles

1. **Docker Compose Sidecar (`Dockerfile` + `docker-compose.probe.yml`):** Multi-stage `node:22-alpine` build that prunes dev and browser-only packages from `/app/node_modules` (`< 25 MB` `/app` payload), attaches to `z3-mainnet` / `z3-testnet`, and mounts the shared Zebra `.cookie` volume read-only (`/var/run/auth:ro`).
2. **Distroless Single-Binary Image (`Dockerfile.distroless`):** Compiles a standalone executable via `bun build --compile` (`oven/bun:1.4.3-debian`) and copies only the binary, its `ldd`-resolved `glibc`/NSS shared libraries, `dist/web`, and `proto` into `gcr.io/distroless/static-debian12:nonroot`.
3. **Public Read-Only Testnet Portal (`docker-compose.demo-testnet.yml` + `Caddyfile`):** Connects to a `ZcashFoundation/z3` Testnet stack behind Caddy TLS (`80/443`) with `PUBLIC_READONLY_DEMO=true` and `TRUST_PROXY=true` while keeping validator and indexer ports unexposed on the host.
4. **Static Browser Bundle & Native CLI (`npm run build:demo-static` / `npm run build:binary`):** Static `dist/web/` bundle for offline workstations or GitHub Pages (`.github/workflows/pages.yml`), plus a standalone `dist/z3-probe` CLI binary for CI pipelines.
