# Seyru • Optimization Benchmarks, Resource Budget & Scaling Decisions

## 1. Test Environment (Measured)

- **Host:** Ubuntu 22.04 Linux `x86_64` (4 vCPUs via `nproc`, 7,923 MiB RAM, `/dev/sda5` SSD)
- **Go / Node:** `go1.24.0 linux/amd64`, Node `v20.20.2`
- **Process Limits Tested:** `SEYRU_GOMEMLIMIT_MIB=384` (matching `MemoryMax=512M` in `infra/oci/systemd/seyru-api.service` with 128 MiB native/SQLite/WAL headroom).
- **Important Caveat:** Local runs execute the compiled `seyru-server` Go binary on `127.0.0.1` with loopback sockets. Do not equate 4 local x86_64 vCPUs directly to a 1 GB OCI Always Free Micro OCPU without running the standalone opt-in benchmark against your own OCI VM / staging target.

---

## 2. Before / After Architecture & Resource Comparison

| Dimension | Baseline (`54d30e3`) | Optimized (`HEAD`) | Measured / Verified Impact |
|---|---|---|---|
| WebSocket Connections | 1 stream per route (`/v1/stream`) | **1 `/v1/mux` socket per foreground device** (`/v1/stream` kept compatible) | **50x FD reduction** at 50 routes/device (`1,040` FDs at 1,000 devices vs ~50,000) |
| Delivery Reliability | `/v1/stream` lacked reader goroutine (`Ping` blocked pong), fixed `LIMIT 200`, drop-on-full `chan(64)` | Concurrent bounded reader (`64 KiB`), timed `Ping`/pong reap, paginated `100 rows / 512 KiB` catchup, coalesced `dirty` signals + RR queue | Survives 3+ idle pings, dead socket cleanup verified, `520+25` live arrival test passes with 0 skips/dups |
| Maximum / `liveOnly` Mode | Checked online stream then still wrote SQLite `EnqueueEnvelope` | **Split before durable write:** RAM-only delivery, rejects offline (`409`) & live media/blobs (`422`), zero SQLite/WAL/push writes | Verified 0 SQLite rows, 0 `used_bytes`, 0 push wakes, 0 WAL canary bytes |
| Post-ACK Dedup | Deleted row lost dedup memory | `delivery_dedup` `WITHOUT ROWID` ledger (`003_delivery_dedup.up.sql`) + `used_bytes` released once on ACK/expiry/blob delete | Prevents post-ACK replay duplicates; `used_bytes` verified at `0` after expiry sweep |
| SQLite Pool & Cache | `8 open / 4 idle`, `cache_size=-16000`, `NORMAL` | `4 open / 2 idle`, `cache_size=-4096` (plus selectable `1W+2R/-2048`), `FULL` default, `journal_size_limit=16MiB` | Bounded page cache & WAL (`~3.97 MiB` WAL even at 50,000 routes); preserves receipt durability |
| `rateBuckets` Memory | Unbounded map scan on every req `>8192` | Periodic idle-only prune (`30s`), hard cap `16,384`, never evicts throttled buckets, 16-shard overflow fallback | Verified bounded `<=16,400` buckets under 22,000-key churn while keeping active throttles intact |
| Push Dispatcher | `main.go` wired unbounded `NoopRecordingDispatcher` | Real **FCM HTTP v1** (RS256 OAuth2) & **APNs HTTP/2** (ES256 `.p8`), bounded 256-event test ring buffer, silent non-allocating fallback | Generic `"New activity"` / `"Incoming call"` wakes only; zero unbounded slice retention |
| Nginx NAT Policy | `limit_conn 8`, `60r/m` shared across API & blobs, no upstream keepalive | `upstream keepalive 64`, `limit_conn 128`, split bootstrap/msg/blob zones (`1200r/m` msg), `X-Real-IP` loopback proxy verification | **25 & 100 phones behind single NAT IP** pass bootstrap + `/v1/mux` + envelopes + ACKs with 0 `429`s |
| Calling Bandwidth | Unbounded video / default config | **360p 15–24 fps 250–600 kbps** (`<150 kbps` audio fallback), **Opus DTX (`usedtx=1`)**, relay-only default, gated disabled Standard P2P flag | Verified at SDP, WebRTC config & ICE candidate layers (`muxAndCallingOptimization.test.ts`) |

---

## 3. SQLite Pool & Durability Comparison (`n=300` concurrent 1 KiB envelopes, `c=25`)

| Pool Configuration | Accepted (`202`) | Throughput (req/s) | P50 (ms) | P95 (ms) | P99 (ms) | ACK P95 (ms) | RSS / Peak HWM (MiB) | WAL (MiB) |
|---|---:|---:|---:|---:|---:|---:|---|---:|
| `baseline` (`8 open / 4 idle / -16000 KiB / NORMAL`) | 300 | 833.8 | 28.2 | 46.8 | 47.8 | 2.6 | 21.5 / 21.5 | 3.96 |
| `unified_4open_2idle_4m_FULL` (`4/2 / -4096 KiB / FULL`) | 300 | 218.0 | 112.5 | 124.3 | 125.6 | 9.8 | 20.6 / 20.6 | 3.95 |
| `split_1w2r_2m_FULL` (`1W+2R / -2048 KiB / FULL`) | 300 | 251.2 | 95.7 | 113.8 | 117.4 | 5.9 | 21.6 / 21.6 | 3.96 |
| `unified_4open_2idle_4m_NORMAL` (`4/2 / -4096 KiB / NORMAL`) | 300 | 536.8 | 39.9 | 71.1 | 78.5 | 2.9 | 20.3 / 20.9 | 3.99 |

### Durability Trade-Off: `synchronous=FULL` vs `synchronous=NORMAL`
- `PRAGMA synchronous=FULL` executes an extra `fsync` per committed SQLite write transaction, guaranteeing committed envelopes and ACK deletions survive sudden OS/VM power loss without rollback.
- `PRAGMA synchronous=NORMAL` (in WAL mode) is safe against **process** crashes (`~2.5x–3.8x` higher synthetic write throughput), but committed WAL frames between checkpoints may roll back on **power loss**.
- **Decision:** Keep **`synchronous=FULL` as production default** so receipt and ACK durability are never weakened; keep `SEYRU_SQLITE_SYNCHRONOUS` and `SEYRU_SQLITE_SPLIT_POOL=true` selectable for measured operator tuning. Also note `split_1w2r` (`1 writer + 2 readers / -2048`) delivered **+15% higher `FULL` write throughput (`251.2` vs `218.0` req/s) and lower ACK P95 (`5.9ms` vs `9.8ms`)**.

---

## 4. Staged Multiplex Concurrency Benchmark (`50 routes/device`, `1 /v1/mux` socket/device)

Workload: `512 B–4 KiB` payloads at sustained `30 msg/s`, batched ACKs every `100 ms`, `2` paused slow readers, `10%` mid-run reconnect storm, bad-auth probe, `synchronous=FULL`, `GOMEMLIMIT=384MiB`.

| Devices | Subscribed Routes | Accepted (`202`) | Delivered | Missing / Dup | Accept P50 / P95 / P99 (ms) | E2E Delivery Lag P50 / P95 (ms) | ACK P95 (ms) | RSS / HWM (MiB) | Open FDs | DB / WAL (MiB) |
|---:|---:|---:|---:|---:|---|---|---|---|---:|---|
| 100 | 5,000 | 300 | 300 | 0 / 0 | 12.4 / 59.7 / 262.1 | 13.5 / 64.6 | 45.0 | 34.3 / 44.1 | 140 | 2.05 / 3.98 |
| 250 | 12,500 | 300 | 300 | 0 / 0 | 12.0 / 46.1 / 276.7 | 13.1 / 51.3 | 37.4 | 52.2 / 84.1 | 290 | 4.78 / 3.95 |
| 500 | 25,000 | 300 | 300 | 0 / 0 | 20.6 / 74.0 / 383.4 | 22.1 / 83.1 | 63.1 | 86.6 / 114.1 | 540 | 9.31 / 3.96 |
| 1,000 | 50,000 | 300 | 300 | 0 / 0 | 20.0 / 240.6 / 386.1 | 21.4 / 245.1 | 186.6 | 173.1 / 183.6 | 1,040 | 18.48 / 3.97 |

- **CI Latency Gate (`e2e/load_soak_test.mjs`, `n=200`, `c=25`):** Baseline on `54d30e3` was `83.1ms` local (`20.6ms` hosted CI); current `HEAD` with `synchronous=FULL` + post-ACK `delivery_dedup` measured **`p50=79.8ms p95=134.3ms p99=151.9ms`** (`<200ms` P95 gate passing; 429 burst P95 = `94.6ms`).
- **Shared NAT Group Check (`e2e/scale_benchmark.mjs --nat-check`):** 25 and 100 devices sharing `203.0.113.99` achieved `100%` bootstrap (`0` `429`), `100%` `/v1/mux` open, `100%` message `202`, and `100%` ACK `200`.

---

## 5. Pilot Capacity & Scaling Architecture Decisions

1. **No NATS / Redis / PostgreSQL / MySQL Needed for V1–1,000 Devices:**
   - A single Go process + SQLite WAL handled **1,000 concurrent devices / 50,000 routes** with **`183.6 MiB` peak RSS** (`~64%` headroom below `512M` `MemoryMax`) and **`1,040` open FDs** (`~6.3%` of `LimitNOFILE=16384`).
   - **Conservative Pilot Ceiling (with >=25% CPU/latency headroom):** Set initial pilot target to **500 concurrent foreground devices (25,000 routes)** (`<85 ms` P95 delivery lag, `<115 MiB` peak RAM).
   - **When to Add External Brokers / Databases (Future Triggers):**
     - Add **Core NATS** *only* if scaling to multiple stateless Go gateway replicas requiring cross-node ephemeral wakeups (retaining SQLite/DB durability and client ACKs because wakeups are lossy).
     - Migrate SQLite write path to **PostgreSQL** before horizontal gateway scaling if sustained write latency exceeds `150ms` P95 at normal non-storm traffic.
     - Scale **Coturn** independently on traffic egress rather than message count.
2. **How to Run Benchmarks Locally (Opt-In Outside Per-Push CI):**
   ```bash
   GOTOOLCHAIN=local go -C server build -o bin/seyru-server ./cmd/seyru-server
   # Standard 200-req acceptance gate:
   node --test e2e/load_soak_test.mjs
   # Pool comparison + 100..1000 device mux scale + NAT check:
   node e2e/scale_benchmark.mjs --stages=100,250,500,1000 --rate=30 --duration=12 --nat-check
   # Optional 30-minute soak at conservative safe pilot load:
   node e2e/scale_benchmark.mjs --skip-pool-compare --stages=500 --rate=30 --soak-minutes=30
   ```
3. **Untested / Pending Target Runs:**
   - `2,000`-device synthetic run (`--attempt-2000`), `30-minute` continuous soak (`--soak-minutes=30`), live Nginx TLS proxy benchmark on the actual OCI VM, and two-phone physical WebRTC/Signal soak testing are **not yet run** (no OCI SSH access or physical devices in sandbox).
