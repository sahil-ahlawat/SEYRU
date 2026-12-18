/**
 * Seyru Standalone Optimization & Scale Benchmark Suite (Sections 3 & 5)
 *
 * Measures real compiled `seyru-server` under realistic limits (GOMEMLIMIT=384MiB):
 *   1. SQLite pool & durability comparison:
 *      - baseline (8 open / 4 idle / -16000 KiB / NORMAL)
 *      - unified_4_full (4 open / 2 idle / -4096 KiB / FULL)
 *      - split_1w2r_full (1 writer + 2 readers / -2048 KiB / FULL)
 *      - unified_4_normal (4 open / 2 idle / -4096 KiB / NORMAL)
 *   2. Staged multiplexed concurrency: 100, 250, 500, 1000 devices x 50 routes/device (up to 50,000 routes),
 *      one /v1/mux WebSocket per device, 512 B - 4 KiB payloads at sustained msg/s, ACKs, slow consumers,
 *      bad auth rejection, NAT 25 & 100 phones/IP validation, and reconnect storms.
 *   3. Records RSS/HWM, CPU, FDs, WAL size, accept P50/P95/P99, delivery lag P50/P95/P99, ACK P95, and zero-loss check.
 *
 * Usage:
 *   node e2e/scale_benchmark.mjs --stages=100,250,500,1000
 *   node e2e/scale_benchmark.mjs --stages=250 --soak-minutes=30
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const args = {
    stages: [100, 250, 500, 1000],
    routesPerDevice: 50,
    ratePerSec: 30,
    durationSec: 12,
    soakMinutes: 0,
    poolCompare: true,
    attempt2000: false,
    natCheck: false,
    v2Profile: false,
    heartbeatCheck: false,
  };
  for (const raw of argv) {
    if (raw.startsWith('--stages=')) {
      args.stages = raw
        .slice('--stages='.length)
        .split(',')
        .map((n) => Number(n.trim()))
        .filter((n) => Number.isFinite(n) && n > 0);
    } else if (raw.startsWith('--routes=')) {
      args.routesPerDevice = Number(raw.slice('--routes='.length)) || 50;
    } else if (raw.startsWith('--rate=')) {
      args.ratePerSec = Number(raw.slice('--rate='.length)) || 30;
    } else if (raw.startsWith('--duration=')) {
      args.durationSec = Number(raw.slice('--duration='.length)) || 12;
    } else if (raw.startsWith('--soak-minutes=')) {
      args.soakMinutes = Number(raw.slice('--soak-minutes='.length)) || 0;
    } else if (raw === '--skip-pool-compare') {
      args.poolCompare = false;
    } else if (raw === '--attempt-2000') {
      args.attempt2000 = true;
    } else if (raw === '--nat-check') {
      args.natCheck = true;
    } else if (raw === '--v2-profile') {
      args.v2Profile = true;
    } else if (raw === '--heartbeat-check') {
      args.heartbeatCheck = true;
    }
  }
  return args;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx];
}

function readProcStats(pid) {
  const out = { rssMiB: 0, hwmMiB: 0, fds: 0, cpuSec: 0 };
  try {
    const statusTxt = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const rssM = statusTxt.match(/^VmRSS:\s+(\d+)\s+kB/m);
    const hwmM = statusTxt.match(/^VmHWM:\s+(\d+)\s+kB/m);
    if (rssM) out.rssMiB = Number(rssM[1]) / 1024;
    if (hwmM) out.hwmMiB = Number(hwmM[1]) / 1024;
  } catch {
    // non-Linux fallback
  }
  try {
    out.fds = fs.readdirSync(`/proc/${pid}/fd`).length;
  } catch {
    // ignore
  }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(' ');
    const utime = Number(stat[13] || 0);
    const stime = Number(stat[14] || 0);
    out.cpuSec = (utime + stime) / 100; // USER_HZ=100 on Linux
  } catch {
    // ignore
  }
  return out;
}

function fileSizes(dbPath) {
  const size = (p) => (fs.existsSync(p) ? fs.statSync(p).size : 0);
  return {
    dbMiB: size(dbPath) / (1024 * 1024),
    walMiB: size(`${dbPath}-wal`) / (1024 * 1024),
  };
}

class RawMuxSocket {
  constructor(port, onMessage, onClose) {
    this.port = port;
    this.onMessage = onMessage;
    this.onClose = onClose;
    this.socket = null;
    this.buf = Buffer.alloc(0);
    this.paused = false;
    this.bytesRx = 0;
    this.bytesTx = 0;
    this.pingsRx = 0;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const wsKey = crypto.randomBytes(16).toString('base64');
      const socket = http.request({
        host: '127.0.0.1',
        port: this.port,
        path: '/v1/mux',
        method: 'GET',
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': wsKey,
          'Sec-WebSocket-Version': '13',
        },
      });
      socket.on('error', reject);
      socket.on('upgrade', (_res, netSock, head) => {
        this.socket = netSock;
        if (head.length > 0) {
          this.buf = Buffer.concat([this.buf, head]);
          this.drainFrames();
        }
        netSock.on('data', (chunk) => {
          this.bytesRx += chunk.length;
          this.buf = Buffer.concat([this.buf, chunk]);
          this.drainFrames();
        });
        netSock.on('close', () => this.onClose?.());
        netSock.on('error', () => this.onClose?.());
        resolve();
      });
      socket.end();
    });
  }

  pauseReads(pause) {
    if (!this.socket) return;
    if (pause && !this.paused) {
      this.paused = true;
      this.socket.pause();
    } else if (!pause && this.paused) {
      this.paused = false;
      this.socket.resume();
    }
  }

  sendJSON(obj) {
    const payload = Buffer.from(JSON.stringify(obj), 'utf8');
    const mask = crypto.randomBytes(4);
    let hdr;
    if (payload.length < 126) {
      hdr = Buffer.alloc(6);
      hdr[0] = 0x81;
      hdr[1] = 0x80 | payload.length;
      mask.copy(hdr, 2);
    } else {
      hdr = Buffer.alloc(8);
      hdr[0] = 0x81;
      hdr[1] = 0x80 | 126;
      hdr.writeUInt16BE(payload.length, 2);
      mask.copy(hdr, 4);
    }
    const masked = Buffer.allocUnsafe(payload.length);
    for (let i = 0; i < payload.length; i++) {
      masked[i] = payload[i] ^ mask[i & 3];
    }
    const outBuf = Buffer.concat([hdr, masked]);
    this.bytesTx += outBuf.length;
    this.socket.write(outBuf);
  }

  drainFrames() {
    while (this.buf.length >= 2) {
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        len = Number(this.buf.readBigUInt64BE(2));
        off = 10;
      }
      if (this.buf.length < off + len) return;
      const payload = this.buf.subarray(off, off + len);
      this.buf = this.buf.subarray(off + len);
      const opcode = b0 & 0x0f;
      if (opcode === 0x9) {
        this.pingsRx += 1;
        // Respond to WS Ping with masked Pong
        const mask = crypto.randomBytes(4);
        const hdr = Buffer.alloc(6);
        hdr[0] = 0x8a;
        hdr[1] = 0x80 | payload.length;
        mask.copy(hdr, 2);
        const m = Buffer.allocUnsafe(payload.length);
        for (let i = 0; i < payload.length; i++) m[i] = payload[i] ^ mask[i & 3];
        const pongBuf = Buffer.concat([hdr, m]);
        this.bytesTx += pongBuf.length;
        this.socket.write(pongBuf);
        continue;
      }
      if (opcode === 0x1) {
        try {
          this.onMessage(JSON.parse(payload.toString('utf8')));
        } catch {
          // ignore malformed frame
        }
      }
    }
  }

  close() {
    this.socket?.destroy();
    this.socket = null;
  }
}

async function startServer(serverBin, tmpDir, extraEnv = {}) {
  const port = 32000 + Math.floor(Math.random() * 6000);
  const adminPort = port + 1;
  const dbPath = path.join(tmpDir, 'bench.db');
  const blobDir = path.join(tmpDir, 'blobs');

  const child = spawn(serverBin, [], {
    env: {
      ...process.env,
      GOMAXPROCS: '1',
      SEYRU_LISTEN_ADDR: `127.0.0.1:${port}`,
      SEYRU_ADMIN_ADDR: `127.0.0.1:${adminPort}`,
      SEYRU_DB_PATH: dbPath,
      SEYRU_BLOB_DIR: blobDir,
      SEYRU_ATTESTATION_MODE: 'dev_isolated',
      SEYRU_GOMEMLIMIT_MIB: '384',
      SEYRU_MAX_ACTIVE_STREAMS: '12000',
      ...extraEnv,
    },
    stdio: 'ignore',
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const adminUrl = `http://127.0.0.1:${adminPort}`;
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${baseUrl}/readyz`);
      if (r.ok) {
        ready = true;
        break;
      }
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  assert.ok(ready, 'seyru-server failed readiness check');
  return { child, port, baseUrl, adminUrl, dbPath };
}

function httpAgentRequest(agent, port, method, pathStr, headers, bodyObj) {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const raw = bodyObj !== undefined ? JSON.stringify(bodyObj) : '';
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: pathStr,
        method,
        agent,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(raw),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const latencyMs = performance.now() - start;
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode, body: text ? JSON.parse(text) : {}, latencyMs });
        });
      },
    );
    req.on('error', reject);
    if (raw) req.write(raw);
    req.end();
  });
}

async function runPoolComparison(serverBin) {
  const configs = [
    {
      name: 'baseline_8open_4idle_16m_NORMAL',
      env: {
        SEYRU_SQLITE_MAX_OPEN: '8',
        SEYRU_SQLITE_MAX_IDLE: '4',
        SEYRU_SQLITE_CACHE_KB: '-16000',
        SEYRU_SQLITE_SYNCHRONOUS: 'NORMAL',
      },
    },
    {
      name: 'unified_4open_2idle_4m_FULL',
      env: {
        SEYRU_SQLITE_MAX_OPEN: '4',
        SEYRU_SQLITE_MAX_IDLE: '2',
        SEYRU_SQLITE_CACHE_KB: '-4096',
        SEYRU_SQLITE_SYNCHRONOUS: 'FULL',
      },
    },
    {
      name: 'split_1w2r_2m_FULL',
      env: {
        SEYRU_SQLITE_SPLIT_POOL: 'true',
        SEYRU_SQLITE_CACHE_KB: '-2048',
        SEYRU_SQLITE_SYNCHRONOUS: 'FULL',
      },
    },
    {
      name: 'unified_4open_2idle_4m_NORMAL',
      env: {
        SEYRU_SQLITE_MAX_OPEN: '4',
        SEYRU_SQLITE_MAX_IDLE: '2',
        SEYRU_SQLITE_CACHE_KB: '-4096',
        SEYRU_SQLITE_SYNCHRONOUS: 'NORMAL',
      },
    },
  ];

  console.log('\n=== SQLite Pool & Durability Comparison (n=300 concurrent envelopes, c=25) ===');
  const results = [];
  for (const cfg of configs) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seyru-pool-'));
    const srv = await startServer(serverBin, tmpDir, cfg.env);
    const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
    try {
      const pubB64 = crypto.randomBytes(32).toString('base64url');
      const routes = [];
      for (let i = 0; i < 12; i++) {
        const res = await httpAgentRequest(agent, srv.port, 'POST', '/v1/routes', {}, { ownerPubKey: pubB64, mode: 'high' });
        routes.push(res.body);
      }
      const payload = crypto.randomBytes(1024).toString('base64');
      // Warmup
      await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          httpAgentRequest(
            agent,
            srv.port,
            'POST',
            '/v1/envelopes',
            { authorization: `Bearer ${routes[i % routes.length].writeCapability}` },
            { routeId: routes[i % routes.length].routeId, deliveryId: `warm-${i}`, payloadBase64: payload },
          ),
        ),
      );

      const lat = [];
      let next = 0;
      const worker = async () => {
        while (true) {
          const i = next++;
          if (i >= 300) return;
          const r = routes[i % routes.length];
          const res = await httpAgentRequest(
            agent,
            srv.port,
            'POST',
            '/v1/envelopes',
            { authorization: `Bearer ${r.writeCapability}` },
            { routeId: r.routeId, deliveryId: `pool-${i}`, payloadBase64: payload },
          );
          if (res.status === 202) lat.push(res.latencyMs);
        }
      };
      const t0 = performance.now();
      await Promise.all(Array.from({ length: 25 }, worker));
      const elapsedSec = (performance.now() - t0) / 1000;
      lat.sort((a, b) => a - b);

      // ACK half to benchmark batched ACK deletes & byte release
      const ackLat = [];
      for (const r of routes) {
        const ids = Array.from({ length: 25 }, (_, j) => `pool-${j * routes.length}`).filter(Boolean);
        const a = await httpAgentRequest(
          agent,
          srv.port,
          'POST',
          '/v1/acks',
          { authorization: `Bearer ${r.readCapability}` },
          { routeId: r.routeId, deliveryIds: ids },
        );
        ackLat.push(a.latencyMs);
      }
      ackLat.sort((a, b) => a - b);

      const proc = readProcStats(srv.child.pid);
      const sizes = fileSizes(srv.dbPath);
      const row = {
        config: cfg.name,
        accepted: lat.length,
        rps: Number((lat.length / elapsedSec).toFixed(1)),
        p50Ms: Number(percentile(lat, 0.5).toFixed(1)),
        p95Ms: Number(percentile(lat, 0.95).toFixed(1)),
        p99Ms: Number(percentile(lat, 0.99).toFixed(1)),
        ackP95Ms: Number(percentile(ackLat, 0.95).toFixed(1)),
        rssMiB: Number(proc.rssMiB.toFixed(1)),
        hwmMiB: Number(proc.hwmMiB.toFixed(1)),
        walMiB: Number(sizes.walMiB.toFixed(2)),
        cpuSec: Number(proc.cpuSec.toFixed(2)),
      };
      results.push(row);
      console.log(JSON.stringify(row));
    } finally {
      agent.destroy();
      srv.child.kill('SIGTERM');
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
  return results;
}

async function runStage(serverBin, deviceCount, routesPerDevice, ratePerSec, durationSec) {
  const totalRoutes = deviceCount * routesPerDevice;
  console.log(`\n=== Scale Stage: ${deviceCount} concurrent devices x ${routesPerDevice} routes (${totalRoutes} routes), target ${ratePerSec} msg/s for ${durationSec}s ===`);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `seyru-scale-${deviceCount}-`));
  const srv = await startServer(serverBin, tmpDir, {
    SEYRU_SQLITE_MAX_OPEN: '4',
    SEYRU_SQLITE_MAX_IDLE: '2',
    SEYRU_SQLITE_CACHE_KB: '-4096',
    SEYRU_SQLITE_SYNCHRONOUS: 'FULL',
    SEYRU_MAX_ACTIVE_STREAMS: String(Math.max(4096, deviceCount * 2)),
  });
  const agent = new http.Agent({ keepAlive: true, maxSockets: 128 });

  try {
    const pubB64 = crypto.randomBytes(32).toString('base64url');
    const devices = [];
    const tCreate0 = performance.now();

    // Create devices x 50 routes using bounded concurrency & rotating client subnet IPs
    for (let d = 0; d < deviceCount; d++) {
      const ip = `10.${Math.floor(d / 64) + 1}.${(d % 64) + 1}.10`;
      const routes = [];
      for (let batchStart = 0; batchStart < routesPerDevice; batchStart += 25) {
        const count = Math.min(25, routesPerDevice - batchStart);
        const batch = await Promise.all(
          Array.from({ length: count }, () =>
            httpAgentRequest(
              agent,
              srv.port,
              'POST',
              '/v1/routes',
              { 'x-real-ip': ip },
              { ownerPubKey: pubB64, mode: 'high' },
            ),
          ),
        );
        for (const r of batch) {
          assert.equal(r.status, 201, `route creation failed ${r.status}`);
          routes.push(r.body);
        }
      }
      devices.push({ id: d, routes, chanMap: new Map(), ws: null });
    }
    const routeCreateSec = (performance.now() - tCreate0) / 1000;

    // Open ONE /v1/mux WebSocket per device and subscribe to all 50 routes
    const sentTimestamps = new Map();
    const deliveryLags = [];
    const deliveredSet = new Set();
    let duplicateCount = 0;
    const ackLatencies = [];
    const pendingAckMap = new Map(); // deliveryId -> { route }

    await Promise.all(
      devices.map(
        (dev, idx) =>
          new Promise((resolve, reject) => {
            let resolved = false;
            const ws = new RawMuxSocket(srv.port, (frame) => {
              if (frame.type === 'hello_ok') {
                ws.sendJSON({
                  type: 'subscribe',
                  requestId: `init-${idx}`,
                  subscriptions: dev.routes.map((r) => ({
                    routeId: r.routeId,
                    readCapability: r.readCapability,
                    afterSeq: 0,
                    liveActive: true,
                  })),
                });
              } else if (frame.type === 'subscribe_result') {
                for (const res of frame.results || []) {
                  if (res.ok) dev.chanMap.set(res.channel, dev.routes.find((x) => x.routeId === res.routeId));
                }
                if (!resolved) {
                  resolved = true;
                  resolve();
                }
              } else if (frame.type === 'envelope') {
                const did = frame.deliveryId;
                const sentAt = sentTimestamps.get(did);
                if (sentAt !== undefined) {
                  deliveryLags.push(performance.now() - sentAt);
                }
                if (deliveredSet.has(did)) {
                  duplicateCount += 1;
                } else {
                  deliveredSet.add(did);
                }
                if (frame.channel) {
                  ws.sendJSON({
                    type: 'ack',
                    channel: frame.channel,
                    deliveryIds: [did],
                  });
                } else {
                  const route = dev.chanMap.get(frame.channel);
                  if (route) pendingAckMap.set(did, route);
                }
              }
            });
            dev.ws = ws;
            ws.connect()
              .then(() => ws.sendJSON({ type: 'hello', version: 1 }))
              .catch(reject);
          }),
      ),
    );

    // Negative check: bad auth & wrong capability rejected cleanly
    const badRes = await httpAgentRequest(
      agent,
      srv.port,
      'POST',
      '/v1/envelopes',
      { authorization: `Bearer ${devices[0].routes[0].readCapability}` },
      { routeId: devices[0].routes[0].routeId, deliveryId: 'bad-auth-1', payloadBase64: crypto.randomBytes(64).toString('base64') },
    );
    assert.equal(badRes.status, 401);

    // Pause 2 sockets temporarily to simulate slow consumers while testing healthy majority
    devices[0].ws.pauseReads(true);
    if (devices[1]) devices[1].ws.pauseReads(true);

    // Send 512 B .. 4 KiB messages across random active device routes + periodic batched ACKs + reconnect storm
    const acceptLat = [];
    let acceptedTotal = 0;
    let rateLimitedTotal = 0;
    const totalMessages = ratePerSec * durationSec;
    const intervalMs = 1000 / ratePerSec;
    const payloads = [
      crypto.randomBytes(512).toString('base64'),
      crypto.randomBytes(1536).toString('base64'),
      crypto.randomBytes(4096).toString('base64'),
    ];
    const startSend = performance.now();

    const ackFlushTimer = setInterval(() => {
      const entries = Array.from(pendingAckMap.entries()).slice(0, 50);
      if (entries.length === 0) return;
      const byRoute = new Map();
      for (const [did, r] of entries) {
        pendingAckMap.delete(did);
        if (!byRoute.has(r.routeId)) byRoute.set(r.routeId, { route: r, ids: [] });
        byRoute.get(r.routeId).ids.push(did);
      }
      for (const { route, ids } of byRoute.values()) {
        httpAgentRequest(
          agent,
          srv.port,
          'POST',
          '/v1/acks',
          { authorization: `Bearer ${route.readCapability}` },
          { routeId: route.routeId, deliveryIds: ids },
        )
          .then((r) => ackLatencies.push(r.latencyMs))
          .catch(() => undefined);
      }
    }, 100);

    const inflight = [];
    for (let m = 0; m < totalMessages; m++) {
      const targetAt = startSend + m * intervalMs;
      const waitMs = targetAt - performance.now();
      if (waitMs > 1) {
        await new Promise((r) => setTimeout(r, waitMs));
      }
      // Mid-run reconnect storm on 10% of sockets at 50% progress
      if (m === Math.floor(totalMessages / 2)) {
        const dropCount = Math.max(1, Math.floor(deviceCount * 0.1));
        for (let k = 2; k < 2 + dropCount && k < devices.length; k++) {
          devices[k].ws.close();
          devices[k].ws
            .connect()
            .then(() => devices[k].ws.sendJSON({ type: 'hello', version: 1 }))
            .catch(() => undefined);
        }
      }

      const devIdx = 2 + (m % Math.max(1, deviceCount - 2)); // target non-paused healthy devices first
      const r = devices[devIdx % devices.length].routes[m % routesPerDevice];
      const did = `bench-${deviceCount}-${m}`;
      sentTimestamps.set(did, performance.now());
      inflight.push(
        httpAgentRequest(
          agent,
          srv.port,
          'POST',
          '/v1/envelopes',
          { authorization: `Bearer ${r.writeCapability}` },
          { routeId: r.routeId, deliveryId: did, payloadBase64: payloads[m % payloads.length] },
        ).then((res) => {
          if (res.status === 202) {
            acceptedTotal += 1;
            acceptLat.push(res.latencyMs);
          } else if (res.status === 429) {
            rateLimitedTotal += 1;
          }
        }),
      );
    }
    await Promise.all(inflight);
    devices[0].ws.pauseReads(false);
    if (devices[1]) devices[1].ws.pauseReads(false);

    // Wait up to 4s for in-flight mux deliveries and flush remaining ACKs
    const drainDeadline = performance.now() + 4000;
    while (deliveredSet.size < acceptedTotal && performance.now() < drainDeadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    clearInterval(ackFlushTimer);
    // Final flush
    for (const [did, r] of pendingAckMap.entries()) {
      pendingAckMap.delete(did);
      const res = await httpAgentRequest(
        agent,
        srv.port,
        'POST',
        '/v1/acks',
        { authorization: `Bearer ${r.readCapability}` },
        { routeId: r.routeId, deliveryIds: [did] },
      );
      ackLatencies.push(res.latencyMs);
    }

    const adminRes = await fetch(`${srv.adminUrl}/admin/v1/metrics`);
    const adminJson = await adminRes.json();
    const proc = readProcStats(srv.child.pid);
    const sizes = fileSizes(srv.dbPath);

    acceptLat.sort((a, b) => a - b);
    deliveryLags.sort((a, b) => a - b);
    ackLatencies.sort((a, b) => a - b);

    const summary = {
      devices: deviceCount,
      totalRoutes,
      routeCreateSec: Number(routeCreateSec.toFixed(1)),
      activeStreamsMetric: adminJson.counters?.activeStreams ?? 0,
      acceptedTotal,
      deliveredCount: deliveredSet.size,
      missingDeliveries: Math.max(0, acceptedTotal - deliveredSet.size),
      duplicateDeliveries: duplicateCount,
      rateLimited429: rateLimitedTotal,
      acceptP50Ms: Number(percentile(acceptLat, 0.5).toFixed(1)),
      acceptP95Ms: Number(percentile(acceptLat, 0.95).toFixed(1)),
      acceptP99Ms: Number(percentile(acceptLat, 0.99).toFixed(1)),
      deliveryLagP50Ms: Number(percentile(deliveryLags, 0.5).toFixed(1)),
      deliveryLagP95Ms: Number(percentile(deliveryLags, 0.95).toFixed(1)),
      ackP95Ms: Number(percentile(ackLatencies, 0.95).toFixed(1)),
      rssMiB: Number(proc.rssMiB.toFixed(1)),
      hwmMiB: Number(proc.hwmMiB.toFixed(1)),
      heapMiB: Number(((adminJson.runtime?.heapAllocBytes ?? 0) / (1024 * 1024)).toFixed(1)),
      goroutines: adminJson.runtime?.goroutines ?? 0,
      fds: proc.fds,
      cpuSec: Number(proc.cpuSec.toFixed(2)),
      dbMiB: Number(sizes.dbMiB.toFixed(2)),
      walMiB: Number(sizes.walMiB.toFixed(2)),
      sql: adminJson.sql ?? null,
      liveRelay: adminJson.liveRelay ?? null,
      routeCache: adminJson.routeCache ?? null,
    };
    console.log(JSON.stringify(summary));
    return summary;
  } finally {
    agent.destroy();
    srv.child.kill('SIGTERM');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runNATGroupCheck(serverBin, sharedIP = '203.0.113.99') {
  console.log(`\n=== Shared NAT IP Group Check (25 & 100 devices sharing IP ${sharedIP}) ===`);
  for (const count of [25, 100]) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `seyru-nat-${count}-`));
    const srv = await startServer(serverBin, tmpDir, {});
    const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
    try {
      const pubB64 = crypto.randomBytes(32).toString('base64url');
      const routes = [];
      let accepted = 0;
      let rateLimited = 0;
      for (let i = 0; i < count; i++) {
        const res = await httpAgentRequest(
          agent,
          srv.port,
          'POST',
          '/v1/routes',
          { 'x-real-ip': sharedIP },
          { ownerPubKey: pubB64, mode: 'high' },
        );
        if (res.status === 201) {
          routes.push(res.body);
          accepted += 1;
        } else if (res.status === 429) {
          rateLimited += 1;
        }
      }
      // Open concurrent /v1/mux sockets, send messages + ACKs concurrently from same IP
      const sockets = [];
      await Promise.all(
        routes.map(
          (r) =>
            new Promise((resolve, reject) => {
              const ws = new RawMuxSocket(srv.port, (f) => {
                if (f.type === 'hello_ok') {
                  ws.sendJSON({
                    type: 'subscribe',
                    requestId: 'nat-1',
                    subscriptions: [{ routeId: r.routeId, readCapability: r.readCapability, afterSeq: 0 }],
                  });
                } else if (f.type === 'subscribe_result') {
                  resolve();
                }
              });
              sockets.push(ws);
              ws.connect()
                .then(() => ws.sendJSON({ type: 'hello', version: 1 }))
                .catch(reject);
            }),
        ),
      );
      const payload = crypto.randomBytes(512).toString('base64');
      const msgResults = await Promise.all(
        routes.map((r, i) =>
          httpAgentRequest(
            agent,
            srv.port,
            'POST',
            '/v1/envelopes',
            { authorization: `Bearer ${r.writeCapability}`, 'x-real-ip': sharedIP },
            { routeId: r.routeId, deliveryId: `nat-${count}-${i}`, payloadBase64: payload },
          ),
        ),
      );
      const msgOk = msgResults.filter((x) => x.status === 202).length;
      const ackResults = await Promise.all(
        routes.map((r, i) =>
          httpAgentRequest(
            agent,
            srv.port,
            'POST',
            '/v1/acks',
            { authorization: `Bearer ${r.readCapability}`, 'x-real-ip': sharedIP },
            { routeId: r.routeId, deliveryIds: [`nat-${count}-${i}`] },
          ),
        ),
      );
      const ackOk = ackResults.filter((x) => x.status === 200).length;
      sockets.forEach((s) => s.close());
      console.log(JSON.stringify({ natGroupSize: count, sharedIP, bootstrapAccepted: accepted, bootstrap429: rateLimited, muxSocketsOpen: sockets.length, msg202: msgOk, ack200: ackOk }));
    } finally {
      agent.destroy();
      srv.child.kill('SIGTERM');
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

async function createRoutesFast(agent, port, count, mode = 'high') {
  const pubB64 = crypto.randomBytes(32).toString('base64url');
  const out = new Array(count);
  let nextIdx = 0;
  const workers = Array.from({ length: Math.min(24, count) }, async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= count) break;
      const res = await httpAgentRequest(
        agent,
        port,
        'POST',
        '/v1/routes',
        { 'x-real-ip': `198.51.${Math.floor(idx / 200) % 250}.${(idx % 200) + 1}` },
        { ownerPubKey: pubB64, mode },
      );
      if (res.status === 201) out[idx] = res.body;
    }
  });
  await Promise.all(workers);
  return out.filter(Boolean);
}

async function runV2Profile(serverBin) {
  console.log('\n=== V2 OCI Profile Benchmark (GOMAXPROCS=1, GOMEMLIMIT=384MiB) ===');

  // 1. Baseline & Workload A (1,000 registered disconnected routes)
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seyru-v2-base-'));
    const srv = await startServer(serverBin, tmpDir, {});
    const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
    try {
      await new Promise((r) => setTimeout(r, 250));
      const baseAdmin = await (await fetch(`${srv.adminUrl}/admin/v1/metrics?fast=1`)).json();
      const baseProc = readProcStats(srv.child.pid);
      console.log(
        JSON.stringify({
          workload: 'baseline_idle',
          rssMiB: Number(baseProc.rssMiB.toFixed(2)),
          heapMiB: Number(((baseAdmin.runtime?.heapAllocBytes ?? 0) / (1024 * 1024)).toFixed(2)),
          goroutines: baseAdmin.runtime?.goroutines ?? 0,
          fds: baseProc.fds,
        }),
      );

      await createRoutesFast(agent, srv.port, 1000, 'high');
      const beforeAdmin = await (await fetch(`${srv.adminUrl}/admin/v1/metrics?fast=1`)).json();
      await new Promise((r) => setTimeout(r, 1500));
      const afterAdmin = await (await fetch(`${srv.adminUrl}/admin/v1/metrics`)).json();
      const disProc = readProcStats(srv.child.pid);
      console.log(
        JSON.stringify({
          workload: 'A_disconnected_1000_routes',
          activeRoutes: afterAdmin.store?.activeRoutes ?? 0,
          activeStreams: afterAdmin.counters?.activeStreams ?? 0,
          rssMiB: Number(disProc.rssMiB.toFixed(2)),
          heapMiB: Number(((afterAdmin.runtime?.heapAllocBytes ?? 0) / (1024 * 1024)).toFixed(2)),
          goroutines: afterAdmin.runtime?.goroutines ?? 0,
          fds: disProc.fds,
          idleSqlDelta:
            (afterAdmin.sql?.select_total ?? 0) -
            (beforeAdmin.sql?.select_total ?? 0) +
            ((afterAdmin.sql?.insert_total ?? 0) - (beforeAdmin.sql?.insert_total ?? 0)),
        }),
      );
    } finally {
      agent.destroy();
      srv.child.kill('SIGTERM');
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 2. Workloads B/C/D: Idle scaling across device tiers & 1/50/100 subscriptions + Heartbeat BW
  //    Uses NORMAL SQLite during initial setup ONLY for bulk 500x100 route seeding speed, then FULL is benchmarked separately in E/F.
  for (const [tierLabel, devicesTarget, subsPerDev, pingMs, syncMode] of [
    ['B_idle_100x1_heartbeat', 100, 1, 600, 'FULL'],
    ['C_idle_500x50', 500, 50, 45000, 'NORMAL'],
    ['D_idle_500x100', 500, 100, 45000, 'NORMAL'],
    ['C_idle_1000x50', 1000, 50, 45000, 'NORMAL'],
    ['B_idle_2000x1', 2000, 1, 45000, 'NORMAL'],
    ['B_idle_5000x1', 5000, 1, 45000, 'NORMAL'],
  ]) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `seyru-v2-${tierLabel}-`));
    const srv = await startServer(serverBin, tmpDir, {
      SEYRU_STREAM_PING_MS: String(pingMs),
      SEYRU_STREAM_PONG_TIMEOUT_MS: '5000',
      SEYRU_SQLITE_SYNCHRONOUS: syncMode,
    });
    const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
    try {
      const totalRoutes = devicesTarget * subsPerDev;
      const flatRoutes = await createRoutesFast(agent, srv.port, totalRoutes, 'high');
      const devices = [];
      for (let d = 0; d < devicesTarget; d++) {
        devices.push(flatRoutes.slice(d * subsPerDev, (d + 1) * subsPerDev));
      }

      const preConnProc = readProcStats(srv.child.pid);
      const sockets = [];
      let failedConnects = 0;
      for (let off = 0; off < devices.length; off += 100) {
        const chunk = devices.slice(off, off + 100);
        await Promise.all(
          chunk.map((routes, j) =>
            new Promise((resolve) => {
              let settled = false;
              const done = () => {
                if (!settled) {
                  settled = true;
                  resolve();
                }
              };
              const lastBatchStart = Math.floor(Math.max(0, routes.length - 1) / 64) * 64;
              const ws = new RawMuxSocket(srv.port, (f) => {
                if (f.type === 'hello_ok') {
                  for (let s = 0; s < routes.length; s += 64) {
                    ws.sendJSON({
                      type: 'subscribe',
                      requestId: `s-${off + j}-${s}`,
                      subscriptions: routes.slice(s, s + 64).map((r) => ({
                        routeId: r.routeId,
                        readCapability: r.readCapability,
                        afterSeq: 0,
                        liveActive: true,
                      })),
                    });
                  }
                  if (routes.length === 0) done();
                } else if (f.type === 'subscribe_result') {
                  if (routes.length <= 64 || f.requestId.endsWith(`-${lastBatchStart}`)) {
                    done();
                  }
                }
              });
              ws.connect()
                .then(() => {
                  sockets.push(ws);
                  ws.sendJSON({ type: 'hello', version: 1 });
                })
                .catch(() => {
                  failedConnects += 1;
                  done();
                });
            }),
          ),
        );
      }

      // Let initial connect catch-up queries drain completely before measuring idle window
      await new Promise((r) => setTimeout(r, subsPerDev >= 50 ? 2200 : 1000));
      for (const s of sockets) {
        s.bytesRx = 0;
        s.bytesTx = 0;
        s.pingsRx = 0;
      }
      const snapA = await (await fetch(`${srv.adminUrl}/admin/v1/metrics?fast=1`)).json();
      const idleWinMs = pingMs === 600 ? 2600 : 2000;
      await new Promise((r) => setTimeout(r, idleWinMs));
      const snapB = await (await fetch(`${srv.adminUrl}/admin/v1/metrics?fast=1`)).json();
      const postProc = readProcStats(srv.child.pid);

      const sqlDelta =
        (snapB.sql?.select_total ?? 0) -
        (snapA.sql?.select_total ?? 0) +
        ((snapB.sql?.insert_total ?? 0) - (snapA.sql?.insert_total ?? 0)) +
        ((snapB.sql?.update_total ?? 0) - (snapA.sql?.update_total ?? 0)) +
        ((snapB.sql?.delete_total ?? 0) - (snapA.sql?.delete_total ?? 0));

      let totalPings = 0;
      let totalWireBytes = 0;
      for (const s of sockets) {
        totalPings += s.pingsRx;
        totalWireBytes += s.bytesRx + s.bytesTx;
      }
      const bytesPerPingCycle = totalPings > 0 ? totalWireBytes / totalPings : 0;
      const estHeartbeatBytesPerHrAt45s =
        totalPings > 0 ? Math.round(bytesPerPingCycle * (3600 / 45)) : 0;

      const deltaRssKiB = Math.max(0, (postProc.rssMiB - preConnProc.rssMiB) * 1024);
      console.log(
        JSON.stringify({
          workload: tierLabel,
          devicesConnected: sockets.length,
          failedConnects,
          subsPerDevice: subsPerDev,
          rssMiB: Number(postProc.rssMiB.toFixed(1)),
          heapMiB: Number(((snapB.runtime?.heapAllocBytes ?? 0) / (1024 * 1024)).toFixed(1)),
          goroutines: snapB.runtime?.goroutines ?? 0,
          fds: postProc.fds,
          rssKiBPerConnectedDevice: sockets.length > 0 ? Number((deltaRssKiB / sockets.length).toFixed(2)) : 0,
          idleSqlDeltaDuringWindow: sqlDelta,
          observedPingsTotal: totalPings,
          measuredWindowWireBytes: totalWireBytes,
          bytesPerPingCycle: Number(bytesPerPingCycle.toFixed(2)),
          estHeartbeatBytesPerHrAt45s,
        }),
      );
      sockets.forEach((s) => s.close());
      if (failedConnects > 0 || postProc.rssMiB > 550) {
        console.log(`Stopping higher idle tiers cleanly at ${tierLabel} (RSS=${postProc.rssMiB.toFixed(1)}MiB, failed=${failedConnects})`);
        break;
      }
    } finally {
      agent.destroy();
      srv.child.kill('SIGTERM');
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 3. Workload E (Online-first 0-SQL messaging) & Workload F (Offline durable SQLite + ACK) under FULL sync
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seyru-v2-ef-'));
    const srv = await startServer(serverBin, tmpDir, {
      SEYRU_SQLITE_SYNCHRONOUS: 'FULL',
    });
    const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
    try {
      const onlineRoutes = await createRoutesFast(agent, srv.port, 100, 'high');
      const offlineRoutes = await createRoutesFast(agent, srv.port, 50, 'standard');
      const sockets = [];
      const deliveredTimes = new Map();
      const latenciesOnline = [];
      await Promise.all(
        onlineRoutes.map(
          (rt, idx) =>
            new Promise((resolve) => {
              const ws = new RawMuxSocket(srv.port, (f) => {
                if (f.type === 'hello_ok') {
                  ws.sendJSON({
                    type: 'subscribe',
                    requestId: `e-${idx}`,
                    subscriptions: [{ routeId: rt.routeId, readCapability: rt.readCapability, afterSeq: 0, liveActive: true }],
                  });
                } else if (f.type === 'subscribe_result') {
                  resolve();
                } else if (f.type === 'envelope') {
                  const t0 = deliveredTimes.get(f.deliveryId);
                  if (t0 !== undefined) latenciesOnline.push(performance.now() - t0);
                  ws.sendJSON({ type: 'ack', channel: f.channel, deliveryIds: [f.deliveryId] });
                }
              });
              sockets.push(ws);
              ws.connect().then(() => ws.sendJSON({ type: 'hello', version: 1 }));
            }),
        ),
      );
      await new Promise((r) => setTimeout(r, 400));

      const sqlBeforeE = (await (await fetch(`${srv.adminUrl}/admin/v1/metrics?fast=1`)).json()).sql;
      const payload = crypto.randomBytes(512).toString('base64');
      const tE0 = performance.now();
      for (let i = 0; i < 400; i++) {
        const rt = onlineRoutes[i % onlineRoutes.length];
        const did = `e-online-${i}`;
        deliveredTimes.set(did, performance.now());
        await httpAgentRequest(
          agent,
          srv.port,
          'POST',
          '/v1/envelopes',
          { authorization: `Bearer ${rt.writeCapability}` },
          { routeId: rt.routeId, deliveryId: did, payloadBase64: payload },
        );
      }
      await new Promise((r) => setTimeout(r, 300));
      const eDurSec = (performance.now() - tE0) / 1000;
      const metricsE = await (await fetch(`${srv.adminUrl}/admin/v1/metrics?fast=1`)).json();
      latenciesOnline.sort((a, b) => a - b);
      console.log(
        JSON.stringify({
          workload: 'E_online_live_relay_400msgs',
          msgsPerSec: Number((400 / eDurSec).toFixed(1)),
          deliveryLagP50Ms: Number(percentile(latenciesOnline, 0.5).toFixed(2)),
          deliveryLagP95Ms: Number(percentile(latenciesOnline, 0.95).toFixed(2)),
          deliveryLagP99Ms: Number(percentile(latenciesOnline, 0.99).toFixed(2)),
          sqlSelectDelta: (metricsE.sql?.select_total ?? 0) - (sqlBeforeE?.select_total ?? 0),
          sqlInsertDelta: (metricsE.sql?.insert_total ?? 0) - (sqlBeforeE?.insert_total ?? 0),
          sqlUpdateDelta: (metricsE.sql?.update_total ?? 0) - (sqlBeforeE?.update_total ?? 0),
          sqlDeleteDelta: (metricsE.sql?.delete_total ?? 0) - (sqlBeforeE?.delete_total ?? 0),
          onlineAcked: metricsE.liveRelay?.online_acked ?? 0,
        }),
      );

      // Workload F: 200 offline Standard messages -> persisted -> reconnected -> drained & ACKed
      const sqlBeforeF = metricsE.sql;
      for (let i = 0; i < 200; i++) {
        const rt = offlineRoutes[i % offlineRoutes.length];
        await httpAgentRequest(
          agent,
          srv.port,
          'POST',
          '/v1/envelopes',
          { authorization: `Bearer ${rt.writeCapability}` },
          { routeId: rt.routeId, deliveryId: `f-off-${i}`, payloadBase64: payload },
        );
      }
      const metricsAfterOffPost = await (await fetch(`${srv.adminUrl}/admin/v1/metrics?fast=1`)).json();
      const sizesF = fileSizes(srv.dbPath);
      console.log(
        JSON.stringify({
          workload: 'F_offline_sqlite_200msgs',
          sqlSelectDelta: (metricsAfterOffPost.sql?.select_total ?? 0) - (sqlBeforeF?.select_total ?? 0),
          sqlInsertDelta: (metricsAfterOffPost.sql?.insert_total ?? 0) - (sqlBeforeF?.insert_total ?? 0),
          sqlUpdateDelta: (metricsAfterOffPost.sql?.update_total ?? 0) - (sqlBeforeF?.update_total ?? 0),
          sqlDeleteDelta: (metricsAfterOffPost.sql?.delete_total ?? 0) - (sqlBeforeF?.delete_total ?? 0),
          walMiB: Number(sizesF.walMiB.toFixed(3)),
        }),
      );
      sockets.forEach((s) => s.close());
    } finally {
      agent.destroy();
      srv.child.kill('SIGTERM');
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

async function runHeartbeatCheck(serverBin) {
  console.log('\n=== Idle WebSocket Heartbeat Wire Bytes Check (100 idle sockets, SEYRU_STREAM_PING_MS=500) ===');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seyru-hb-'));
  const srv = await startServer(serverBin, tmpDir, {
    SEYRU_STREAM_PING_MS: '500',
    SEYRU_STREAM_PONG_TIMEOUT_MS: '5000',
  });
  const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
  try {
    const routes = await createRoutesFast(agent, srv.port, 100, 'high');
    const sockets = await Promise.all(
      routes.map(
        (r, i) =>
          new Promise((resolve) => {
            const ws = new RawMuxSocket(srv.port, (f) => {
              if (f.type === 'hello_ok') {
                ws.sendJSON({
                  type: 'subscribe',
                  requestId: `hb-${i}`,
                  subscriptions: [{ routeId: r.routeId, readCapability: r.readCapability, afterSeq: 0, liveActive: true }],
                });
              } else if (f.type === 'subscribe_result') {
                resolve(ws);
              }
            });
            ws.connect().then(() => ws.sendJSON({ type: 'hello', version: 1 }));
          }),
      ),
    );
    await new Promise((r) => setTimeout(r, 800));
    for (const s of sockets) {
      s.bytesRx = 0;
      s.bytesTx = 0;
      s.pingsRx = 0;
    }
    const snapA = await (await fetch(`${srv.adminUrl}/admin/v1/metrics?fast=1`)).json();
    await new Promise((r) => setTimeout(r, 2200));
    const snapB = await (await fetch(`${srv.adminUrl}/admin/v1/metrics?fast=1`)).json();
    let totalPings = 0;
    let totalBytes = 0;
    for (const s of sockets) {
      totalPings += s.pingsRx;
      totalBytes += s.bytesRx + s.bytesTx;
    }
    const sqlDelta =
      (snapB.sql?.select_total ?? 0) - (snapA.sql?.select_total ?? 0) +
      ((snapB.sql?.insert_total ?? 0) - (snapA.sql?.insert_total ?? 0)) +
      ((snapB.sql?.update_total ?? 0) - (snapA.sql?.update_total ?? 0)) +
      ((snapB.sql?.delete_total ?? 0) - (snapA.sql?.delete_total ?? 0));
    const bytesPerCycle = totalPings > 0 ? totalBytes / totalPings : 0;
    console.log(JSON.stringify({
      idleSockets: sockets.length,
      observedPingsTotal: totalPings,
      measuredWindowWireBytes: totalBytes,
      bytesPerPingCycle: Number(bytesPerCycle.toFixed(2)),
      projectedBytesPerDeviceHrAt45s: Math.round(bytesPerCycle * (3600 / 45)),
      idleSqlDelta: sqlDelta,
    }));
    sockets.forEach((s) => s.close());
  } finally {
    agent.destroy();
    srv.child.kill('SIGTERM');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const serverBin = process.env.SEYRU_SERVER_BIN || path.join(repoRoot, 'server', 'bin', 'seyru-server');
  assert.ok(fs.existsSync(serverBin), `Missing compiled server binary at ${serverBin}`);

  if (args.heartbeatCheck) {
    await runHeartbeatCheck(serverBin);
    return;
  }
  if (args.v2Profile) {
    await runV2Profile(serverBin);
    return;
  }
  if (args.poolCompare) {
    await runPoolComparison(serverBin);
  }
  if (args.natCheck) {
    await runNATGroupCheck(serverBin);
  }
  const durationSec = args.soakMinutes > 0 ? args.soakMinutes * 60 : args.durationSec;
  for (const stage of args.stages) {
    await runStage(serverBin, stage, args.routesPerDevice, args.ratePerSec, durationSec);
  }
  if (args.attempt2000) {
    await runStage(serverBin, 2000, args.routesPerDevice, args.ratePerSec, durationSec);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
