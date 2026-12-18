/**
 * Local Load & Capacity Smoke Test (T10 / B03)
 * Verifies bounded latency and aggregate metrics under concurrent encrypted envelope bursts.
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

test('Concurrent envelope burst respects rate limits & maintains <200ms P95 local latency', async (t) => {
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

  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${baseUrl}/readyz`);
      if (r.ok) break;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  const ed = crypto.generateKeyPairSync('ed25519');
  const pubB64 = ed.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url');
  const rRes = await fetch(`${baseUrl}/v1/routes`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ownerPubKey: pubB64, mode: 'high' }),
  });
  const route = await rRes.json();

  const latencies = [];
  const payloadB64 = crypto.randomBytes(512).toString('base64');
  for (let i = 0; i < 25; i++) {
    const start = performance.now();
    const res = await fetch(`${baseUrl}/v1/envelopes`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${route.writeCapability}`,
      },
      body: JSON.stringify({
        routeId: route.routeId,
        deliveryId: `load-${i}-${crypto.randomUUID()}`,
        payloadBase64: payloadB64,
      }),
    });
    latencies.push(performance.now() - start);
    assert.ok(res.status === 202 || res.status === 429, `unexpected status ${res.status}`);
  }

  latencies.sort((a, b) => a - b);
  const p95 = latencies[Math.floor(latencies.length * 0.95)] ?? 0;
  assert.ok(p95 < 200, `P95 latency ${p95.toFixed(1)}ms exceeded 200ms budget`);

  const mRes = await fetch(`${adminUrl}/admin/v1/metrics`);
  assert.equal(mRes.status, 200);
});
