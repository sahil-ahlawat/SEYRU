# ADR-0003: Minimal Backend Monolith, SQLite WAL & TURN Topology

- **Status:** Accepted
- **Date:** 2026-12-18
- **Decision Makers:** Seyru Backend & Infrastructure Engineering

## Context
Requirement B01–B03 defines a minimal V1 pilot infrastructure on a single public Linux VM (2 vCPU, 4 GB RAM, quota-limited disk) with no Redis, Kafka, Kubernetes, or SFU. It requires TLS HTTPS/WSS, SQLite WAL with one serialized writer, encrypted blob storage outside webroot, and `coturn` for relay-only calling.

## Decision
1. **Go Modular Monolith (`server/`):**
   - Go 1.24 HTTP/WSS server using `chi/v5` and standard library `net/http` + `crypto/*`.
   - Zero global user directory, zero login endpoints, zero plaintext logging.
   - Capability-based route auth:
     - Owner management key (`Ed25519` public key stored per route; single-use challenge proof-of-possession `POST /v1/challenges` bound to `method + path + routeId + nonce + exp`).
     - Scoped 256-bit bearer capabilities (`write`, `read`, `push`, `blob_upload`, `blob_download`, `blob_delete`, `report_status`) stored as HMAC-SHA256 keyed digests and compared via `subtle.ConstantTimeCompare`.
2. **Storage (`SQLite WAL`):**
   - Pure-Go or CGO SQLite driver configured with `PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;`.
   - Single serialized writer queue/mutex (`MaxOpenConns(1)` for writes, concurrent readers on WAL) to avoid `SQLITE_BUSY` under load.
   - Ciphertext media blobs written to `BLOB_DIR` outside webroot using unpredictable UUIDv4 internal paths, atomic temp-file + `os.Rename`, symlink/path-traversal rejection, and 1-minute expiry sweeper + synchronous expiry enforcement on read.
3. **Calling (`coturn`):**
   - Separate `coturn` process using `use-auth-secret` HMAC-SHA1 time-limited TURN credentials issued by `POST /v1/turn` (30–120s TTL, rate-limited).
   - `coturn` configured with `denied-peer-ip` rules blocking loopback (`127.0.0.0/8`, `::1`), RFC1918 private networks (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), link-local/cloud metadata (`169.254.0.0/16`, `fe80::/10`), and multicast ranges.
   - Relay-only default on clients (`iceTransportPolicy: 'relay'`), no host/srflx candidates unless mutually consented (disabled in Maximum mode).
4. **Scaling Path:**
   - First bottleneck: TURN bandwidth (~0.9 GB outbound per 1 Mb/s relayed call-hour). Split `coturn` to a dedicated node first.
   - Second bottleneck: SQLite write throughput. Migrate storage interface to PostgreSQL before horizontally scaling stateless Go gateway replicas.

## Consequences
- Simple single-VM deployment with deterministic backups (`sqlite3 .backup` + encrypted off-box snapshot, excluding transient ciphertext queues when required by policy).
- Single VM is an accepted V1 failure domain; documented in operational runbook and user disclosures.
