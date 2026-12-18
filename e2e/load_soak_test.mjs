/**
 * Isolated Load & Latency Benchmark (T10 / B03)
 * Exercises proper warmup, real concurrent HTTP/SQLite envelope traffic (n >= 200),
 * and separate P50/P95/P99 latency verification for 202 Accepted vs 429 Rate-Limited responses.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1);
  return sorted[idx];
}

async function createRoute(baseUrl) {
  const ed = crypto.generateKeyPairSync('ed25519');
  const pubB64 = ed.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url');
  const res = await fetch(`${baseUrl}/v1/routes`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ownerPubKey: pubB64, mode: 'high' }),
  });
  assert.equal(res.status, 201, `route creation returned ${res.status}`);
  return await res.json();
}

async function postEnvelopeTimed(baseUrl, route, deliveryId, payloadBase64) {
  const start = performance.now();
  const res = await fetch(`${baseUrl}/v1/envelopes`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${route.writeCapability}`,
    },
    body: JSON.stringify({
      routeId: route.routeId,
      deliveryId,
      payloadBase64,
    }),
  });
  const latencyMs = performance.now() - start;
  return { status: res.status, retryAfter: res.headers.get('retry-after'), latencyMs };
}

test('Concurrent envelope benchmark meets <200ms P95 separately for accepted and rate-limited requests', async (t) => {
  const serverBin = process.env.SEYRU_SERVER_BIN || path.join(repoRoot, 'server', 'bin', 'seyru-server');
  assert.ok(fs.existsSync(serverBin), `Missing compiled server binary at ${serverBin}`);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seyru-load-'));
  const port = 28000 + Math.floor(Math.random() * 5000);
  const baseUrl = `http://127.0.0.1:${port}`;
  const adminUrl = `http://127.0.0.1:${port + 1}`;

  const child = spawn(serverBin, [], {
    env: {
      ...process.env,
      SEYRU_LISTEN_ADDR: `127.0.0.1:${port}`,
      SEYRU_ADMIN_ADDR: `127.0.0.1:${port + 1}`,
      SEYRU_DB_PATH: path.join(tmpDir, 'load.db'),
      SEYRU_BLOB_DIR: path.join(tmpDir, 'blobs'),
      SEYRU_ATTESTATION_MODE: 'dev_isolated',
    },
    stdio: 'ignore',
  });

  t.after(() => {
    child.kill('SIGTERM');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  let ready = false;
  for (let i = 0; i < 40; i++) {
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
  assert.ok(ready, 'seyru-server did not become ready in time');

  const payloadB64 = crypto.randomBytes(512).toString('base64');
  const warmupRoute = await createRoute(baseUrl);
  const benchRoutes = await Promise.all(Array.from({ length: 10 }, () => createRoute(baseUrl)));
  const burstRoute = await createRoute(baseUrl);

  // 1. Warmup pass (excluded from measurements): prime HTTP keep-alive & SQLite WAL cache
  await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      postEnvelopeTimed(baseUrl, warmupRoute, `warmup-${i}-${crypto.randomUUID()}`, payloadB64),
    ),
  );

  // 2. Sustained concurrent accepted workload: 200 requests across 10 routes (20 per route < 30 bucket)
  const acceptedLatencies = [];
  const totalSamples = 200;
  const concurrency = 25;
  for (let offset = 0; offset < totalSamples; offset += concurrency) {
    const batch = Array.from({ length: concurrency }, (_, j) => {
      const idx = offset + j;
      const route = benchRoutes[idx % benchRoutes.length];
      return postEnvelopeTimed(baseUrl, route, `ok-${idx}-${crypto.randomUUID()}`, payloadB64);
    });
    const results = await Promise.all(batch);
    for (const r of results) {
      assert.equal(r.status, 202, `expected 202 Accepted in sustained pass, got ${r.status}`);
      acceptedLatencies.push(r.latencyMs);
    }
  }

  acceptedLatencies.sort((a, b) => a - b);
  const okP50 = percentile(acceptedLatencies, 0.5);
  const okP95 = percentile(acceptedLatencies, 0.95);
  const okP99 = percentile(acceptedLatencies, 0.99);
  console.log(
    `[load] 202 Accepted (n=${acceptedLatencies.length}, c=${concurrency}): p50=${okP50.toFixed(1)}ms p95=${okP95.toFixed(1)}ms p99=${okP99.toFixed(1)}ms`,
  );
  assert.ok(okP95 < 200, `Accepted 202 P95 ${okP95.toFixed(1)}ms exceeded 200ms budget`);

  // 3. Single-route concurrent spike testing 429 rate-limit fast-path separately from 202 writes
  const burstResults = await Promise.all(
    Array.from({ length: 60 }, (_, i) =>
      postEnvelopeTimed(baseUrl, burstRoute, `burst-${i}-${crypto.randomUUID()}`, payloadB64),
    ),
  );
  const burstOk = [];
  const rateLimited = [];
  for (const r of burstResults) {
    if (r.status === 202) {
      burstOk.push(r.latencyMs);
    } else if (r.status === 429) {
      assert.ok(r.retryAfter, '429 response must include Retry-After header');
      rateLimited.push(r.latencyMs);
    } else {
      assert.fail(`unexpected burst status ${r.status}`);
    }
  }

  assert.ok(burstOk.length >= 25 && burstOk.length <= 35, `expected ~30 accepted in burst, got ${burstOk.length}`);
  assert.ok(rateLimited.length >= 25, `expected >= 25 rate-limited in burst, got ${rateLimited.length}`);
  burstOk.sort((a, b) => a - b);
  rateLimited.sort((a, b) => a - b);

  const burstOkP95 = percentile(burstOk, 0.95);
  const rlP95 = percentile(rateLimited, 0.95);
  console.log(
    `[load] Burst 202 (n=${burstOk.length}): p95=${burstOkP95.toFixed(1)}ms | 429 Rate-Limited (n=${rateLimited.length}): p95=${rlP95.toFixed(1)}ms`,
  );
  assert.ok(burstOkP95 < 200, `Burst 202 P95 ${burstOkP95.toFixed(1)}ms exceeded 200ms budget`);
  assert.ok(rlP95 < 200, `Rate-limited 429 P95 ${rlP95.toFixed(1)}ms exceeded 200ms budget`);

  const mRes = await fetch(`${adminUrl}/admin/v1/metrics`);
  assert.equal(mRes.status, 200);
});
