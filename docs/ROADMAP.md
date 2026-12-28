# Roadmap (`z3-probe`)

Milestones track upstream [`ZcashFoundation/z3`](https://github.com/ZcashFoundation/z3), *The Zebra Book* (`zcashd` RPC migration matrix for `Zebra 7.0+` / `8.x`), and `Zallet 0.1.0-beta.*`.

## Releases

| Version | Status | Scope |
| :--- | :---: | :--- |
| **`v0.1.0`** | Shipped | Read-only Z3 transport clients (`Zebra` `.cookie`/Basic Auth + `:8080` health + `:9999` Prometheus; `Zaino` embedded ZIP-307 gRPC `:8137` + `:8237` JSON-RPC; `Zallet` `getwalletstatus` `:28232`), 24h in-memory ring buffer, and Hono HTTP/SSE server. |
| **`v0.2.0`** | **Current** | 163-entry `zcashd 6.20.0 -> Z3` catalog (`135` legacy RPCs + `19` Zebra/Zallet RPCs + `9` ZMQ/REST/notify hooks + `zcashd-compat` markers), polyglot CLI + SARIF v2.1.0 exporter, `O(N)` Z3 config and support-bundle secret sanitizer, React + `uPlot` web UI, static browser build, and Docker / distroless container profiles. |
| **`v0.3.0`** | Planned | Live `rpc.discover` OpenRPC schema diffing against running `Zebra` and `Zallet` nodes, plus exportable side-by-side schema diff reports. |
| **`v0.4.0`** | Planned | Multi-node fleet comparison (tip height, peer count, consensus branch divergence) and local webhook dispatchers (Z3 AlertManager `:9093`, Matrix, Signal-CLI). |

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

## Next Up (`v0.3.0` – `v0.4.0`)

- [ ] **Live OpenRPC Schema Diff (`rpc.discover`):** Query `rpc.discover` on reachable `Zebra` (`7.0+` / `8.x`) and `Zallet` (`0.1.0-beta.*`) endpoints and compare live method signatures against the bundled catalog.
- [ ] **Multi-Node Tip Comparison:** Compare tip hashes, block heights, and consensus branch IDs across primary and backup Z3 nodes to surface chain splits or stalled indexers.
- [ ] **Local Alert Webhooks:** Dispatch lag and daemon-offline notifications to local Z3 AlertManager (`:9093`) or self-hosted endpoints.
- [ ] **Tor Hidden-Service & Network Upgrade Probes:** Optional `.onion` reachability checks via local SOCKS5 proxy and post-NU8 value-pool / consensus telemetry inspection.
