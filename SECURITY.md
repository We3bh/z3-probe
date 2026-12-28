# Security Policy

## Supported Versions

Security fixes are backported to the latest minor release series.

| Version | Supported |
| :--- | :---: |
| `0.2.x` | Yes |
| `< 0.2.0` | No |

## Reporting a Vulnerability

Please report suspected security vulnerabilities privately through **GitHub Private Vulnerability Reporting** (**Security** tab -> **Report a vulnerability** / Security Advisories) on this repository.

**Do not open public GitHub Issues or pull requests** for suspected security bugs, including:

- Secret-sanitizer bypasses that leave credentials, viewing or spending keys, seed phrases, or network identifiers unredacted in exported support bundles
- Read-only RPC/gRPC allowlist bypasses in `src/shared/contracts.ts` or client transport layers
- Server-side request forgery (SSRF) or target-override bypasses on `POST /api/v1/migration/check`
- Content-Security-Policy (`STRICT_CSP_HEADER`), XSS, or static-file path-traversal escapes

### Disclosure Process

- **Acknowledgment:** Reports are acknowledged within **72 hours** of submission.
- **Triage & Remediation:** Once reproduced, maintainers prepare a fix and regression test on a private advisory branch and coordinate a release timeline with the reporter before public disclosure.
- **Safe Reproduction Inputs:** Always use synthetic placeholder tokens when submitting sanitizer reproduction cases; never include real mainnet spending keys, seed phrases, or live node credentials in a report.

## Security Boundaries & Non-Goals

`z3-probe` is a read-only status monitor, config sanitizer, and `zcashd -> Z3` RPC migration scanner for `Zebra`, `Zaino`, and `Zallet`. Operators deploying it should account for the following architectural boundaries:

- **Loopback Bind by Default (No Built-In User Auth):** `z3-probe serve` binds to `127.0.0.1:8088` by default (`0.0.0.0:8088` inside container networks mapped to `127.0.0.1:8088` on the host) and does not implement user login accounts. Do not expose port `8088` directly on untrusted networks; use SSH port forwarding, a private VPN interface, or an authenticated TLS reverse proxy.
- **Read-Only Daemon Allowlists:** `z3-probe` never generates, stores, unlocks, imports, or exports spending keys, `Zallet` `age` identities, or mnemonics, and never signs PCZTs or broadcasts transactions. Every outbound `Zebra`, `Zaino`, and `Zallet` request is checked by `assertReadOnlyMethod` against static allowlists in `src/shared/contracts.ts` (`READ_ONLY_ZEBRA_METHODS`, `READ_ONLY_ZAINO_METHODS`, `READ_ONLY_ZAINO_RPC_METHODS`, `READ_ONLY_ZALLET_METHODS`) before network I/O occurs.
- **Server-Configured Smoke-Test Targets:** When `POST /api/v1/migration/check` is called with `smokeTest: true`, `src/server/api/smokeTestRunner.ts` probes only the `ZEBRA_RPC_URL`, `ZAINO_GRPC_TARGET`, and `ZALLET_RPC_URL` configured in the server environment. Any client-supplied URL, host, or target field in the request body or query string is rejected (`SSRF_TARGET_FORBIDDEN`). Custom `--zebra-url`, `--zaino-target`, and `--zallet-url` flags are available only in the local `z3-probe check` CLI process.
- **`PUBLIC_READONLY_DEMO=true` Restrictions:** Enabling `PUBLIC_READONLY_DEMO=true` activates per-IP sliding-window rate limits (`src/server/api/rateLimiter.ts`), `256 KB` JSON body limits, concurrent SSE client caps (`src/server/api/sseStreamPool.ts`), `HTTP 403` target-override rejections, and mandatory network-address redaction. Upstream `Zebra`, `Zaino`, and `Zallet` RPC/gRPC ports must remain isolated on an internal network and never be published to the public internet.
- **Browser Isolation:** HTTP responses carry `STRICT_CSP_HEADER` (`Content-Security-Policy: default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self'; object-src 'none'; frame-ancestors 'none'`). Fonts, icons, and chart assets are served locally from `dist/web` without external network requests.
- **Human Review of Free-Form Config Comments:** Automated redaction operates on known credential formats, key assignments, and Zcash encodings, and cannot guarantee detection of arbitrary sensitive context written inside free-form prose comments or non-standard custom fields. Always review the side-by-side diff preview before attaching a support bundle or Markdown report to a public issue.

## Redacted Credential Categories

The support-bundle sanitizer (`src/shared/sanitizer/bundleSanitizerCore.ts` and `src/server/bundle/bundleSanitizer.ts`) runs in linear `O(N)` time across submitted `.toml` / `.conf` files and cloned `Z3HealthSnapshot` daemon `errorMessage` strings, replacing matches with typed `[REDACTED_*]` placeholders:

- **RPC & HTTP Credentials:** `Zebra` and `Zallet` `.cookie` tokens (`__cookie__:<token>`), `Zallet` `[[rpc.auth]]` Argon2id `pwhash` values, `rpcuser` / `rpcpassword` / `rpcauth` assignments (in configs and inline `-rpcuser` / `-rpcpassword` CLI flags), embedded `user:pass@` URL credentials, and HTTP `Authorization` / `Proxy-Authorization` (`Basic`, `Bearer`, `Digest`) headers.
- **Keystore Identities & Armored Keys:** `Zallet` `age` secret keys (`AGE-SECRET-KEY-1...`), PEM, PGP, and `age` armored private-key blocks, BIP-32 extended private keys (`xprv...`, `tprv...`), Sprout spending keys (`SK...`), and WIF private keys.
- **Seeds & Mnemonics:** ZIP-32 seed fingerprints (`zip32seedfp1...`) and canonical 12-to-24-word BIP-39 mnemonic seed phrases (quoted, unquoted, numbered, multiline, or JSON array forms).
- **Zcash Viewing & Spending Keys:**
  - ZIP-316 Unified Full Viewing Keys (`uview1...`, `uviewtest1...`, `uviewregtest1...`, `utestview1...`, `uregtestview1...`)
  - ZIP-316 Unified Incoming Viewing Keys (`uivk1...`, `uivktest1...`, `uivkregtest1...`)
  - ZIP-316 Unified Spending Keys (`usk1...`, `usktest1...`, `uskregtest1...`)
  - Sapling extended viewing and spending keys (`zxviews...`, `zxviewtestsapling...`, `zxviewregtestsapling...`, `secret-extended-key-main...`, `secret-extended-key-test...`, `secret-extended-key-regtest...`)
- **Zcash Addresses:** Unified (`u1...`, `utest1...`, `uregtest1...`), TEX (`tex1...`, `textest1...`, `texregtest1...`), Sapling (`zs1...`, `ztestsapling...`, `zregtestsapling...`), Sprout (`zc...`, `zt...`), and transparent (`t1...`, `t2...`, `t3...`, `tm...`) addresses.
- **Host Paths & Peer Endpoints:** Workstation home directories (`/home/<user>/...`, `/Users/<user>/...`, `C:\Users\<user>\...`), Tor v3 `.onion` hidden-service addresses, and (when `redactNetworkAddresses` is enabled, which is the default) external IPv4 and IPv6 peer addresses while preserving loopback binds (`127.0.0.1`, `::1`, `0.0.0.0`).
