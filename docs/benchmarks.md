# Seyru Optimization & Scale Benchmarks

**Environment under test:** Local Linux workstation (`x86_64`), Go server constrained with `GOMAXPROCS=1` and `SEYRU_GOMEMLIMIT_MIB=384` (emulating Oracle Cloud Always Free `VM.Standard.E2.1.Micro`: 1 OCPU, 1 GB RAM). Loopback networking was used; real WAN TLS, physical Nginx proxy memory, APNs/FCM network RTT, and Coturn UDP relay throughput on live VMs remain **untested** without owner infrastructure.

---

## 1. Architecture Delta (Before vs. After V2)

| Dimension | Pre-Optimization (M2 Baseline) | V2 Optimized Architecture |
|---|---|---|
| Connections per device | 1 `/v1/stream` WebSocket per route (`O(N)` sockets for `N` contacts) | **1 `/v1/mux` WebSocket per active device** (`up to 256` routes, TLS-frame auth) |
| Idle heartbeat | Fixed `25s` ticker regardless of traffic; separate reconnect churn | **Adaptive `45s ±10%` jittered heartbeat**, skipped when traffic is recent; **`0` SQL queries** |
| Online text delivery (Standard / High / Maximum) | `EnqueueEnvelope` persisted every Standard & High envelope to SQLite + WAL + triggered push wake | **Online-first RAM relay (`liveRelayLedger`)** + bounded `routeCache` (`8,192` / `30s`) + in-band `/v1/mux` ACK: **`0` SQL mutations, `0` push wakes** on live ACK |
| Offline / fallback durability | Unbounded synchronous disk path regardless of online state | Temporary SQLite `EnqueueEnvelope` + `"New message"` push **only on offline recipients or `3s` live ACK timeout / disconnect** (Standard & High); **Maximum fails closed (`409`) and never writes to disk** |
| Push notifications | Always triggered on `EnqueueEnvelope`; `"New activity"` alert | Generic **`"New message"`** only after durable offline fallback commit; suppressed on online delivery & never used for Maximum |
| Calling & P2P policy | Relay-only TURN default; unoptimized SDP | **360p (250–600 kbps) + Opus-DTX (`32 kbps`)** adaptive media; relay-only default; High/Maximum hard-locked to TURN; Standard direct P2P DataChannel disabled by default behind dual verified consent + DTLS-to-identity binding |
| Mobile UI & Battery | Static list behavior; legacy `"sent"` state | Virtualized `FlatList` (`windowSize=7`, `removeClippedSubviews`); explicit 7-state model (`sending`, `awaiting_ack`, `delivered`, `queued`, `delivery_uncertain`, `failed`, `expired`); persistent shields & battery warning |

---

## 2. Measured Baseline, Disconnected & Idle Tiers (`GOMAXPROCS=1`, `GOMEMLIMIT=384MiB`)

Command: `node e2e/scale_benchmark.mjs --v2-profile` and `node e2e/scale_benchmark.mjs --heartbeat-check`

| Workload Tier | Connected Devices | Routes / Dev | Total Routes | RSS (MiB) | Go Heap (MiB) | Goroutines | Open FDs | Incremental RSS / Dev (KiB) | Idle Window SQL Ops |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Baseline Idle (`0` routes) | 0 | 0 | 0 | 12.71 | 0.45 | 10 | 12 | — | 0 |
| **Workload A:** Disconnected (`1,000` routes) | 0 | — | 1,000 | 19.79 | 2.49 | 43 | 35 | 0 | **0** |
| **Workload B:** Idle (`100` x `1` sub) | 100 | 1 | 100 | 22.0 | 3.9 | 233 | 135 | 69.76 | **0** |
| **Workload C:** Idle (`500` x `50` subs) | 500 | 50 | 25,000 | 106.6 | 45.1 | 1,033 | 539 | 161.38 | **0** |
| **Workload D:** Idle (`500` x `100` subs) | 500 | 100 | 50,000 | 114.0 | 31.5 | 1,033 | 537 | 176.16 (~0.3 KiB/sub delta) | **0** |
| **Workload C2:** Idle (`1,000` x `50` subs) | 1,000 | 50 | 50,000 | 110.0 | 40.3 | 2,033 | 1,037 | 84.12 | **0** |
| **Workload B2:** Idle (`2,000` x `1` sub) | 2,000 | 1 | 2,000 | 114.9 | 53.8 | 4,033 | 2,035 | 48.12 | **0** |
| **Workload B3:** Idle (`5,000` x `1` sub) | 5,000 | 1 | 5,000 | 264.3 | 122.9 | 10,033 | 5,035 | 49.40 | **0** |

**Measured Idle WebSocket Heartbeat Wire Traffic:**
- Across `100` idle `/v1/mux` sockets (`SEYRU_STREAM_PING_MS=500`, `2.2s` window): **`465` Ping+Pong frames = `4,650` bytes (`10` bytes/cycle)**, `0` SQL operations.
- **Projected per idle device at production `45s` interval:** `~80` pings/hour = **`800 bytes/hour`** (`0.78 KiB/hr`) when silent, and `0` pings while recent message traffic resets the idle timer.

---

## 3. Online Memory Relay vs. Offline SQLite & Staged Load Results

### Workload E vs. Workload F (`GOMAXPROCS=1`, `SEYRU_SQLITE_SYNCHRONOUS=FULL`)

| Workload | Throughput | P50 Lag | P95 Lag | P99 Lag | SQL SELECT | SQL INSERT | SQL UPDATE | SQL DELETE | WAL Size |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **E:** Online Live Relay (`400` msgs, `/v1/mux` ACK) | **664.0 msg/s** | **0.84 ms** | **2.07 ms** | **2.70 ms** | **0** | **0** | **0** | **0** | unchanged |
| **F:** Offline Durable Enqueue (`200` msgs) | disk-bound (`fsync`) | — | — | — | 700 (3.5/msg) | 400 (2/msg) | 200 (1/msg) | 0 (before ACK) | 3.957 MiB |

### Staged Mixed Concurrent Benchmark (with 10% mid-run reconnect storm & 2 paused slow consumers)

Command: `node e2e/scale_benchmark.mjs --skip-pool-compare --stages=100,500,1000 --rate=50 --duration=8 --nat-check`

| Devices x 50 Subs | Accepted / Delivered | Missing / Dup | Accept P50 / P95 | Delivery Lag P50 / P95 | RSS / HWM (MiB) | Go Heap (MiB) | Goroutines | Msg SQL (`INS/UPD/DEL`) | Online ACKed |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `100` (`5,000` routes) | 400 / 400 | 0 / 0 | 1.9 / 2.6 ms | 2.3 / 3.1 ms | 39.3 / 50.6 | 12.3 | 245 | `4 / 0 / 2` (slow-consumer fallback) | 398 |
| `500` (`25,000` routes) | 400 / 400 | 0 / 0 | 2.3 / 70.1 ms | 2.7 / 70.3 ms | 187.1 / 242.2 | 54.6 | 1,045 | **`0 / 0 / 2`** | 400 |
| `1,000` (`50,000` routes) | 400 / 400 | 0 / 0 | 2.1 / 222.8 ms | 2.4 / 222.9 ms | 213.5 / 213.5 | 77.8 | 2,045 | **`0 / 0 / 6`** | 400 |

- **Shared NAT IP Validation (`203.0.113.99`):** Both `25` and `100` devices behind a single IP completed `100%` route bootstrap (`0` `429`), `/v1/mux` connect, `202` message send, and `200` ACK.
- **Bounded Cache Verification (`routeCache`):** Across `50,000` active routes at stage `1,000`, `route_entries` remained strictly capped at `8,192`.

---

## 4. Measured vs. Calculated Capacity & OCI Recommendations

| Category | Status | Summary / Values |
|---|---|---|
| Local loopback server idle & online relay | **Measured** | `5,000` idle devices (`264.3 MiB RSS`), `1,000` devices x `50` contacts (`110–213.5 MiB RSS`), `664 msg/s` live relay at `0` SQL mutations |
| Nginx reverse-proxy WebSocket timeouts | **Configured + Tested via Go `ReverseProxy`** | Idle WebSocket + delivery verified in `TestV2...`; live OCI `nginx` RSS & TLS session reuse not yet measured on VM |
| Audio / video call server + Coturn bandwidth | **Calculated Estimate** | Audio Opus-DTX `<= 32 kbps` (~14–29 MB/hr total two-way); Video `360p` `250–600 kbps` (~225–540 MB/hr total two-way). Conservative OCI 1 OCPU TURN concurrency: ~25–40 simultaneous voice calls or ~5–10 video calls (bandwidth & CPU bound, unverified on live VM) |
| Direct P2P vs. server WS relay | **Client unit-tested; WAN unmeasured** | Direct DataChannel saves API hops only when both peers consent in Standard mode; WAN NAT traversal success rate requires physical cellular/Wi-Fi matrix |
| Mobile Android / iOS battery impact | **Unmeasured on device** | Foreground single socket, `FlatList` windowing (`windowSize=7`), background WebSocket tear-down, and on-device camera pause implemented; battery mAh profiling requires real phone hardware |

### Recommended OCI Production Defaults & Safe Headroom

- **API VM (1 OCPU, 1 GB RAM):** `GOMEMLIMIT=384MiB`, `MaxOpenConns=4`, `MaxIdleConns=2`, `cache_size=-4096`, `synchronous=FULL`, `StreamPingInterval=45s` (±10% jitter), `LiveAckTimeout=3s`, `RouteCacheMaxEntries=8192`.
- **Safe Production Capacity (with ~50% RAM/CPU headroom for Linux OS, Nginx TLS workers, SQLite page cache, & reconnect bursts):**
  - Up to **`1,000–2,000` concurrently connected active users** (`~50` contacts each) or up to **`2,500` mostly-idle connected users**.
- **TURN VM (1 OCPU, 1 GB RAM):** `coturn` relay-only default with short-lived HMAC credentials (`60s`), `user-quota=4`, `total-quota=128`, `max-bps=800000`, internal RFC1918/link-local `denied-peer-ip` ranges enforced.
