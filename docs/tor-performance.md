# Tor v3 Onion Circuit Latency & Connection Pooling

## Bottlenecks Identified in `TorService`

1. **Unpooled SOCKS5 Agents per Request:** `TorService.createProxyAgent()` previously instantiated a fresh `SocksProxyAgent` on every invocation with default `keepAlive: false`, paying a full TCP + SOCKS5 tunnel setup and TLS/HTTP handshake penalty on repeated node federation and mirror probes.
2. **Local DNS Resolution Leak (`socks5://` vs `socks5h://`):** Previous agent URIs used `socks5://` instead of `socks5h://`, causing `socks-proxy-agent` (`shouldLookup = true`) to attempt local DNS resolution before delegating `.onion` addresses to the Tor SOCKS proxy.
3. **Unimplemented Mirror Latency Probe:** `TorService.measureOnionLatency()` returned `null` unconditionally even when an `.onion` host and SOCKS5h proxy were active.

## Changes Implemented

- **Keep-Alive `SocksProxyAgent` Pool:** `TorService.createProxyAgent()` now reuses a singleton keep-alive agent per proxy endpoint (`keepAlive: true`, `keepAliveMsecs: 30000`, `maxSockets: 16`, `maxFreeSockets: 4`, `scheduling: 'lifo'`) over `socks5h://`, with `closeProxyPool()`, `destroy()`, and `getPoolStats()` lifecycle controls.
- **Response Draining for Socket Reuse:** `measureOnionLatency()` and `benchmarkOnionCircuit()` immediately drain responses (`res.resume()`) and settle on `end`, returning sockets cleanly to `freeSockets` while preserving integer millisecond returns compatible with the Prisma `Mirror.latency Int?` column (and returning `null` when unreachable rather than fabricating latencies).

## Running Benchmarks

### Deterministic Local SOCKS5h Harness (CI-Safe)

Simulates a 25ms cold circuit setup cost once per new SOCKS5 tunnel while verifying `.onion` `ATYP=0x03` forwarding (`socks5h://`), persistent keep-alive reuse across 10 probes, and >25% p95 latency reduction:

```bash
pnpm --dir core/node test:bench
```

Sample output measured on the deterministic 25ms cold-handshake local SOCKS5h harness (`10` pooled samples after `1` warmup vs `10` unpooled samples):

| Mode | p50 (ms) | p95 (ms) | SOCKS5 Tunnels Opened | HTTP Requests Served |
| :--- | :---: | :---: | :---: | :---: |
| Unpooled (`keepAlive: false`) | 27.27 | 28.40 | 10 | 10 |
| Pooled (`keepAlive: true`) | 0.36 | 0.63 | 1 | 11 |

- Observed p95 reduction on repeated requests through an established circuit: **97.78%**.
- Live Tor circuits over the public network add multi-hop relay jitter and descriptor fetches on initial circuit build, so cold first-byte latencies are higher than the local harness while warm connection reuse eliminates repeated SOCKS5 stream negotiation overhead.

### Live `.onion` Endpoint Measurement

Point the benchmark against a running Tor daemon (`TOR_PROXY_HOST` / `TOR_PROXY_PORT`) and onion mirror URL:

```bash
TOR_BENCH_TARGET="http://<56-char-v3-address>.onion/api/node/health" \
TOR_BENCH_SAMPLES=10 \
pnpm --dir core/node test:bench
```
