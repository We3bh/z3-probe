# Roadmap (`z3-probe`)

Milestones track upstream [`ZcashFoundation/z3`](https://github.com/ZcashFoundation/z3), *The Zebra Book* (`zcashd` RPC migration matrix for `Zebra 7.0+` / `8.x`), `Zaino` ZIP-307 cutover, and `Zallet 0.1.0-beta.*`.

## Releases

| Version | Status | Scope |
| :--- | :---: | :--- |
| **`v0.1.0`** | Shipped | Read-only Z3 transport clients (`Zebra` `.cookie`/Basic Auth + `:8080` health + `:9999` Prometheus; `Zaino` embedded ZIP-307 gRPC `:8137` + `:8237` JSON-RPC; `Zallet` `getwalletstatus` `:28232`), 24h in-memory ring buffer, and Hono HTTP/SSE server. |
| **`v0.2.0`** | Shipped | 163-entry `zcashd 6.20.0 -> Z3` catalog (`135` legacy RPCs + `19` Zebra/Zallet RPCs + `9` ZMQ/REST/notify hooks + `zcashd-compat` markers), polyglot CLI + SARIF v2.1.0 exporter, `O(N)` Z3 config and support-bundle secret sanitizer, React + `uPlot` web UI, static browser build, and Docker / distroless container profiles. |
| **`v0.3.0`** | Shipped | Live `rpc.discover` OpenRPC schema diffing against running `Zebra` and `Zallet` nodes, CLI `--schema-diff`, offline `rpc.discover.json` drop/paste inspector, exportable Markdown / JSON reports, and post-NU8 consensus branch + shielded value-pools HUD (`ConsensusPoolsBar`). |
| **`v0.4.1`** | **Current** | Read-only ZIP-307 `lightwalletd -> Zaino` cutover parity verifier (`GetLightdInfo` + pending upgrade schedule, `GetLatestBlock`, `GetBlock`, `GetTreeState`, `GetTransaction` `5 NOT_FOUND` + `TorClient.swift` Tor error-message compatibility), `z3-probe compare-indexer` CLI, `lightwalletd -> zaino.toml` config translator (`#migration?view=cutover`), and local AlertManager v2 (`:9093`) webhook dispatcher (`AlertDispatcher`). |

## Shipped in `v0.4.1`

- **Read-Only ZIP-307 `lightwalletd -> Zaino` Cutover Parity Verifier:**
  - Compares legacy `lightwalletd` and target `Zaino` indexers across `GetLightdInfo` (`chainName`, `consensusBranchId`, `saplingActivationHeight`, `taddrSupport`, `upgradeName`/`upgradeHeight` schedule, `blockHeight` lag delta), `GetBlock` compact-block hashes and Sapling/Orchard commitment counts, `GetTreeState` Sapling and Orchard commitment tree frontiers, and `GetTransaction` unindexed probe conformance (both gRPC `5 NOT_FOUND` and case-sensitive `TorClient.swift` message substrings; `SendTransaction` strictly excluded).
  - Zero-SSRF pinned `POST /api/v1/indexer/parity` endpoint (with 15s `PUBLIC_READONLY_DEMO` TTL cache) and `z3-probe compare-indexer` CLI subcommand (`--legacy`, `--zaino`/`--target`, `--height`, `--max-lag`, `--format md|json`, `-o`).
- **`lightwalletd -> zaino.toml` Config Translator (`IndexerCutoverPanel`):**
  - Offline-first translator in `#migration?view=cutover` converting `lightwalletd` CLI flags, systemd `ExecStart=` units, `docker-compose.yml` commands, and `lightwalletd.yml` files into `ZcashFoundation/z3`-aligned `zaino.toml` templates with Zebra `.cookie` auth and cutover hazard warnings.
- **Local AlertManager v2 Webhook Dispatcher (`AlertDispatcher`):**
  - Opt-in (`ALERTMANAGER_URL`) stateful transition evaluator attached to `Z3Poller` dispatching firing and auto-resolved `POST /api/v2/alerts` notifications for `Z3IndexerLagHigh`, `Z3ConsensusBranchMismatch`, and `Z3DaemonOffline` with cooldown deduplication.

## Shipped in `v0.3.0`

- **Live OpenRPC Schema Diff (`rpc.discover`):**
  - Cycle-safe OpenRPC parser and catalog diff engine (`openRpcDiff.ts`) classifying methods into `matched`, `planned_now_live`, `undocumented_live`, and `missing_on_live` with parameter signatures.
  - Zero-SSRF pinned `POST /api/v1/migration/schema-diff` endpoint and `z3-probe check --schema-diff` CLI flag with `not_configured`, `HTTP 401/403` (`degraded`), JSON-RPC `-32601` (`unsupported_method`), credential redaction, and a 15s cache in `PUBLIC_READONLY_DEMO` mode.
  - Offline-ready `LiveSchemaDiffPanel` in `#migration?view=schema-diff` supporting live daemon probes, drag-and-drop / pasted `rpc.discover.json` files in `VITE_STATIC_DEMO=true` builds, and `.md` / `.json` report export.
- **Post-NU8 Consensus & Shielded Value-Pools HUD (`ConsensusPoolsBar`):**
  - Zero-extra-RPC parsing of `consensus.chaintip`, `consensus.nextblock`, and `valuePools` (`transparent`, `sprout`, `sapling`, `orchard`, `ironwood` / `lockbox`) from Zebra `getblockchaininfo`, paired with Zebra-vs-Zaino consensus branch divergence indicators on `#overview`.

## Shipped in `v0.2.0`

- **Transport & Telemetry:**
  - Embedded JSON protobuf descriptor for ZIP-307 `CompactTxStreamer` (`GetLightdInfo`, `GetLatestBlock`) targeting `zaino:8137` in Compose or `127.0.0.1:8137` locally (configurable for standalone `:9067`).
  - Rotation-aware Zebra `.cookie` authentication, isolated RPC latency measurement, `:8080/healthy` & `:8080/ready` probes, and timestamp-safe Prometheus counter parsing.
  - Optional `Zallet` `getwalletstatus` probe (`:28232`) with `not_configured` and `HTTP 401/403` `degraded` states.
  - Serialized monotonic polling (`Z3Poller`), rolling `p50`/`p95` latencies, bounded `SseStreamPool` with `< 1s` `SIGTERM` drain, proxy-aware per-IP rate limits, and server-pinned smoke-test targets.
- **Migration Verifier & CLI:**
  - 135 legacy `zcashd 6.20.0` RPCs, 5 Zebra 7.0 RPCs, 14 Zallet `0.1.0-beta.3+` RPCs, and 9 integration hooks with parameter-hazard detection (`getblock` boolean verbosity, `z_sendmany` explicit numeric fees, `z_shieldcoinbase` `"*"` wildcards).
  - Polyglot scanner and CLI (`z3-probe check <file|dir|-> --format md|json|sarif --fail-on ...`).
- **Support Bundle Sanitizer & Web UI:**
  - Linear-time `O(N)` redaction across `zebrad.toml`, `zaino.toml`, `zallet.toml`, `zcash.conf`, logs, and telemetry `errorMessage` fields (`AGE-SECRET-KEY-1...`, `.cookie`, `[[rpc.auth]]` `pwhash`, PEM/PGP/`age` armored blocks, BIP-39 mnemonics, ZIP-32 fingerprints, Zcash viewing/spending keys and addresses, home paths, `.onion`, IPv4/IPv6).
  - Local-asset dark UI with dual `uPlot` charts, `Cmd+K` 163-entry palette, multi-file folder drop, screen-share input masking, and `VITE_STATIC_DEMO=true` static builds.

## Next Up (`v0.5.0`)

- [x] **Live OpenRPC Schema Diff (`rpc.discover`):** Query `rpc.discover` on reachable `Zebra` (`7.0+` / `8.x`) and `Zallet` (`0.1.0-beta.*`) endpoints and compare live method signatures against the bundled catalog.
- [x] **Post-NU8 Consensus & Value-Pool Telemetry:** Inspect active consensus branch IDs, Zebra/Zaino branch alignment, and transparent/shielded value-pool totals directly from `getblockchaininfo`.
- [x] **ZIP-307 Indexer Cutover Parity & `zaino.toml` Translator:** Compare `lightwalletd` vs `Zaino` block hashes, Sapling/Orchard commitment tree roots, and `GetTransaction` `NOT_FOUND` status codes, and translate legacy `lightwalletd` configs to `zaino.toml`.
- [x] **Local AlertManager Webhooks:** Dispatch lag, consensus branch mismatch, and daemon-offline notifications to local Z3 AlertManager (`:9093`).
- [ ] **Multi-Validator Fleet Comparison:** Compare tip hashes, block heights, and peer counts across primary and backup `Zebra` validator nodes.
- [ ] **Tor Hidden-Service Probes:** Optional `.onion` reachability checks via local SOCKS5 proxy.
