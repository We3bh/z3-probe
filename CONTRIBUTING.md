# Contributing to `z3-probe`

`z3-probe` follows development and review conventions modeled on upstream Zcash repositories ([`ZcashFoundation/zebra`](https://github.com/ZcashFoundation/zebra), [`zingolabs/zaino`](https://github.com/zingolabs/zaino), and [`zcash/wallet`](https://github.com/zcash/wallet)).

## Architectural Invariants

1. **Read-Only Daemon Boundary:**
   - Pull requests must not introduce wallet-mutating, key-exporting, or transaction-signing RPC calls (`z_sendmany`, `sendtoaddress`, `dumpprivkey`, `z_exportkey`, `z_exportwallet`, `pczt_sign`, `sendrawtransaction`).
   - Outbound daemon requests must pass through `assertReadOnlyMethod` against `READ_ONLY_ZEBRA_METHODS`, `READ_ONLY_ZAINO_METHODS`, `READ_ONLY_ZAINO_RPC_METHODS`, and `READ_ONLY_ZALLET_METHODS` in `src/shared/contracts.ts`. HTTP smoke tests (`src/server/api/smokeTestRunner.ts`) must probe only server-configured endpoints and never accept client-supplied URLs or hosts.

2. **Local Web Assets & Content-Security-Policy:**
   - Do not add analytics SDKs, remote crash reporters, update checks, or external CDN assets (`fonts.googleapis.com`, `unpkg.com`, `jsdelivr.net`).
   - Fonts (`@fontsource-variable`), icons (`lucide-react`), stylesheets, and scripts must bundle locally into `dist/web` and operate under `STRICT_CSP_HEADER` (`default-src 'self'`).

3. **Permissive Runtime Licenses (`MIT OR Apache-2.0`):**
   - Production dependencies must use an approved permissive license (`MIT`, `Apache-2.0`, `ISC`, `BSD-2-Clause`, `BSD-3-Clause`, `0BSD`, `CC0-1.0`, `Unlicense`, or `OFL-1.1` for bundled fonts).
   - Copyleft or source-available packages (`GPL-*`, `AGPL-*`, `SSPL`, `BSL`) fail `npm run check:licenses`.

4. **Partial-Stack Compatibility & Shared Core Parity:**
   - Operators frequently run `Zebra` standalone or `Zebra + Zaino` without `Zallet`. Features must handle `not_configured`, `HTTP 401/403` (`degraded`), and `offline` daemon states without failing the poller or UI.
   - Shared modules under `src/shared/` (`catalog/z3RpcCatalog.ts`, `migration/analyzer.ts`, `sanitizer/`) must produce consistent results across the Node/Bun CLI, HTTP API, and static browser builds.

## Pull Request Checklist

Keep commits focused on a single logical change and run the verification suite before opening a pull request:

```bash
npm run lint
npm run check:format
npm run typecheck
npm test
npm run test:e2e
npm run build && npm run build:demo-static
npm run check:licenses
npm run check:secrets
```

Include regression tests under `tests/` when modifying `src/shared/catalog/z3RpcCatalog.ts`, `src/shared/migration/`, `src/shared/sanitizer/`, or `src/server/api/`.

## Licensing

Unless you explicitly state otherwise, any contribution intentionally submitted for inclusion in `z3-probe` shall be dual-licensed under `MIT OR Apache-2.0`, without any additional terms or conditions.
