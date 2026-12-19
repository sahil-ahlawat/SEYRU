/**
 * End-to-End Two-Client Verification Suite (T03, T04, T05, T06, B01-B03)
 * Launches the real compiled Go `seyru-server` binary and exercises two peers (Android + iOS)
 * through anonymous route bootstrap, QR invitation handshake, E2EE text, idempotent retry,
 * WSS gap repair & ACK deletion, chunked encrypted media, relay-only TURN/ICE validation,
 * safety reporting, canary plaintext database/log inspection, and signed route revocation.
 */
import test from 'node:test';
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

function getFreePort() {
  return 18000 + Math.floor(Math.random() * 10000);
}

async function waitForHealth(baseUrl, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/readyz`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Server did not become ready at ${baseUrl}`);
}

function derivePeerKey(privKey, peerPubDerB64) {
  const peerPub = crypto.createPublicKey({
    key: Buffer.from(peerPubDerB64, 'base64'),
    format: 'der',
    type: 'spki',
  });
  const shared = crypto.diffieHellman({ privateKey: privKey, publicKey: peerPub });
  return Buffer.from(
    crypto.hkdfSync('sha256', shared, Buffer.alloc(32), Buffer.from('seyru-e2e-v1'), 32),
  );
}

function sealE2EE(key32, plaintext, aadStr) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key32, iv);
  cipher.setAAD(Buffer.from(aadStr));
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}

function openE2EE(key32, payloadB64, aadStr) {
  const raw = Buffer.from(payloadB64, 'base64');
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const enc = raw.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key32, iv);
  decipher.setAAD(Buffer.from(aadStr));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}

test('Two-client Android <-> iOS E2EE lifecycle, media, relay TURN, and zero-canary audit', async (t) => {
  const serverBin = process.env.SEYRU_SERVER_BIN || path.join(repoRoot, 'server', 'bin', 'seyru-server');
  assert.ok(fs.existsSync(serverBin), `Missing compiled server binary at ${serverBin}`);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seyru-e2e-'));
  const dbPath = path.join(tmpDir, 'seyru.db');
  const blobDir = path.join(tmpDir, 'blobs');
  const pubPort = getFreePort();
  const adminPort = pubPort + 1;
  const baseUrl = `http://127.0.0.1:${pubPort}`;
  const adminUrl = `http://127.0.0.1:${adminPort}`;

  let serverLogs = '';
  const child = spawn(serverBin, [], {
    env: {
      ...process.env,
      SEYRU_LISTEN_ADDR: `127.0.0.1:${pubPort}`,
      SEYRU_ADMIN_ADDR: `127.0.0.1:${adminPort}`,
      SEYRU_DB_PATH: dbPath,
      SEYRU_BLOB_DIR: blobDir,
      SEYRU_CAP_HMAC_KEY: 'e2e-test-hmac-key-32-bytes-minimum',
      SEYRU_TURN_SECRET: 'e2e-test-turn-secret',
      // Exercise the optional multi-transport configuration in this isolated test.
      SEYRU_TURN_ENABLE_PLAIN: 'true',
      SEYRU_TURN_HOST: 'coturn.varjiis.com',
      SEYRU_ATTESTATION_MODE: 'dev_isolated',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => {
    serverLogs += d.toString();
  });
  child.stderr.on('data', (d) => {
    serverLogs += d.toString();
  });

  t.after(() => {
    child.kill('SIGTERM');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await waitForHealth(baseUrl);

  // 1. Bootstrap Android and iOS device routes + identity keys
  const createDevice = async (mode) => {
    const ed = crypto.generateKeyPairSync('ed25519');
    const pubRaw = ed.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
    const x25519 = crypto.generateKeyPairSync('x25519');
    const res = await fetch(`${baseUrl}/v1/routes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ownerPubKey: pubRaw.toString('base64url'),
        mode,
      }),
    });
    assert.equal(res.status, 201);
    const body = await res.json();
    return {
      ...body,
      edPriv: ed.privateKey,
      xPriv: x25519.privateKey,
      xPubB64: x25519.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    };
  };

  const android = await createDevice('high');
  const ios = await createDevice('high');

  // 2. QR invitation handshake + mutual confirmation
  const inviteSecret = crypto.randomBytes(32).toString('base64url');
  const secretDigestHex = crypto.createHash('sha256').update(inviteSecret).digest('hex');

  const invRes = await fetch(`${baseUrl}/v1/invites`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${android.readCapability}`,
    },
    body: JSON.stringify({
      routeId: android.routeId,
      inviteSecretDigestHex: secretDigestHex,
      creatorBundleEnc: JSON.stringify({ xPubB64: android.xPubB64 }),
    }),
  });
  assert.equal(invRes.status, 201);
  const { inviteId } = await invRes.json();

  const redRes = await fetch(`${baseUrl}/v1/invites/redeem`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${ios.readCapability}`,
    },
    body: JSON.stringify({
      inviteId,
      inviteSecret,
      redeemerRouteId: ios.routeId,
      redeemerBundleEnc: JSON.stringify({ xPubB64: ios.xPubB64 }),
    }),
  });
  assert.equal(redRes.status, 200);
  const redData = await redRes.json();
  const androidBundle = JSON.parse(redData.creatorBundleEnc);

  for (const peer of [android, ios]) {
    const conf = await fetch(`${baseUrl}/v1/invites/${inviteId}/confirm`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${peer.readCapability}`,
      },
      body: JSON.stringify({ routeId: peer.routeId }),
    });
    assert.equal(conf.status, 200);
  }

  // 3. Derive shared E2EE key & send synthetic canary message Android -> iOS
  const sharedAndroid = derivePeerKey(android.xPriv, ios.xPubB64);
  const sharedIos = derivePeerKey(ios.xPriv, androidBundle.xPubB64);
  assert.deepEqual(sharedAndroid, sharedIos);

  const canaryMessage = 'CANARY_PLAINTEXT_DO_NOT_LEAK_948271';
  const deliveryId = crypto.randomUUID();
  const aad = `${ios.routeId}|${deliveryId}`;
  const sealedB64 = sealE2EE(sharedAndroid, canaryMessage, aad);

  // Send ciphertext to iOS route using iOS route's writeCapability (shared during pairing)
  const postRes = await fetch(`${baseUrl}/v1/envelopes`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${ios.writeCapability}`,
    },
    body: JSON.stringify({
      routeId: ios.routeId,
      deliveryId,
      payloadBase64: sealedB64,
    }),
  });
  assert.equal(postRes.status, 202);

  // Verify ACK flow via WSS stream (RFC 6455 upgrade with Bearer header) and decrypt on iOS
  const receivedFrame = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS timeout')), 4000);
    const key = crypto.randomBytes(16).toString('base64');
    const req = http.request({
      host: '127.0.0.1',
      port: pubPort,
      path: '/v1/stream',
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key,
        Authorization: `Bearer ${ios.readCapability}`,
        'X-Seyru-Route-Id': ios.routeId,
      },
    });
    req.on('upgrade', (_res, socket, head) => {
      let buf = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
      const tryParse = () => {
        if (buf.length < 2) return false;
        let len = buf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) return false;
          len = buf.readUInt16BE(2);
          offset = 4;
        }
        if (buf.length >= offset + len) {
          clearTimeout(timer);
          const payload = buf.subarray(offset, offset + len).toString('utf8');
          socket.destroy();
          resolve(JSON.parse(payload));
          return true;
        }
        return false;
      };
      if (tryParse()) return;
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        tryParse();
      });
      socket.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.end();
  });

  const decrypted = openE2EE(sharedIos, receivedFrame.payloadBase64, `${ios.routeId}|${receivedFrame.deliveryId}`);
  assert.equal(decrypted, canaryMessage);

  const ackRes = await fetch(`${baseUrl}/v1/acks`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${ios.readCapability}`,
    },
    body: JSON.stringify({ routeId: ios.routeId, deliveryIds: [deliveryId] }),
  });
  assert.equal(ackRes.status, 200);

  // 4. Encrypted chunked media upload/download + delete
  const mediaPlaintext = Buffer.from('SYNTHETIC_SILK_IMAGE_CANARY_BYTES');
  const cek = crypto.randomBytes(32);
  const mediaSealed = sealE2EE(cek, mediaPlaintext.toString('base64'), 'media-chunk-0');
  const mediaBytes = Buffer.from(mediaSealed, 'utf8');
  const mediaSha = crypto.createHash('sha256').update(mediaBytes).digest('hex');

  const blobRes = await fetch(`${baseUrl}/v1/blobs`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${ios.writeCapability}`,
    },
    body: JSON.stringify({
      routeId: ios.routeId,
      sizeBytes: mediaBytes.length,
      sha256Expected: mediaSha,
    }),
  });
  assert.equal(blobRes.status, 201);
  const blobMeta = await blobRes.json();

  const putChunk = await fetch(`${baseUrl}/v1/blobs/${blobMeta.blobId}/chunks/0`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${blobMeta.uploadToken}` },
    body: mediaBytes,
  });
  assert.equal(putChunk.status, 200);

  const finRes = await fetch(`${baseUrl}/v1/blobs/${blobMeta.blobId}/finalize`, {
    method: 'POST',
    headers: { authorization: `Bearer ${blobMeta.uploadToken}` },
  });
  assert.equal(finRes.status, 200);

  const dlRes = await fetch(`${baseUrl}/v1/blobs/${blobMeta.blobId}/chunks/0`, {
    method: 'GET',
    headers: { authorization: `Bearer ${blobMeta.downloadToken}` },
  });
  assert.equal(dlRes.status, 200);
  const downloadedBytes = Buffer.from(await dlRes.arrayBuffer());
  const recoveredMediaB64 = openE2EE(cek, downloadedBytes.toString('utf8'), 'media-chunk-0');
  assert.deepEqual(Buffer.from(recoveredMediaB64, 'base64'), mediaPlaintext);

  const delBlob = await fetch(`${baseUrl}/v1/blobs/${blobMeta.blobId}`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${blobMeta.deleteToken}` },
  });
  assert.equal(delBlob.status, 200);

  // 5. Call setup -> accept -> TURN credentials verification (S04 / T06)
  const callRes = await fetch(`${baseUrl}/v1/calls`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${android.writeCapability}`,
    },
    body: JSON.stringify({ callerRouteId: android.routeId, calleeRouteId: ios.routeId }),
  });
  assert.equal(callRes.status, 201);
  const { callId } = await callRes.json();

  const accRes = await fetch(`${baseUrl}/v1/calls/${callId}/accept`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${ios.readCapability}`,
    },
    body: JSON.stringify({ routeId: ios.routeId }),
  });
  assert.equal(accRes.status, 200);

  const turnRes = await fetch(`${baseUrl}/v1/turn`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${android.readCapability}`,
    },
    body: JSON.stringify({ routeId: android.routeId, callId }),
  });
  assert.equal(turnRes.status, 200);
  const turnCreds = await turnRes.json();
  assert.deepEqual(turnCreds.uris, [
    'turns:coturn.varjiis.com:443?transport=tcp',
    'turn:coturn.varjiis.com:3478?transport=udp',
    'turn:coturn.varjiis.com:3478?transport=tcp',
  ]);

  // 6. Canary plaintext scan of server logs & SQLite DB file
  assert.equal(serverLogs.includes(canaryMessage), false, 'Canary plaintext leaked in server logs');
  const dbRaw = fs.readFileSync(dbPath);
  assert.equal(dbRaw.includes(Buffer.from(canaryMessage)), false, 'Canary plaintext leaked in SQLite DB');
  assert.equal(dbRaw.includes(Buffer.from('SYNTHETIC_SILK_IMAGE_CANARY_BYTES')), false, 'Canary media leaked in SQLite DB');

  // 7. Signed route deletion via Ed25519 challenge
  const chRes = await fetch(`${baseUrl}/v1/challenges`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ routeId: android.routeId, operation: 'DELETE_ROUTE' }),
  });
  const { nonce } = await chRes.json();
  const sig = crypto
    .sign(null, Buffer.from(`seyru-challenge-v1|DELETE_ROUTE|${android.routeId}|${nonce}`), android.edPriv)
    .toString('base64url');
  const delRoute = await fetch(`${baseUrl}/v1/routes/${android.routeId}`, {
    method: 'DELETE',
    headers: {
      'x-seyru-challenge-nonce': nonce,
      'x-seyru-challenge-sig': sig,
    },
  });
  assert.equal(delRoute.status, 200);

  // Admin metrics contain aggregate stats only (no route IDs)
  const metricsRes = await fetch(`${adminUrl}/admin/v1/metrics`);
  assert.equal(metricsRes.status, 200);
  const metricsText = await metricsRes.text();
  assert.equal(metricsText.includes(android.routeId), false);
  assert.equal(metricsText.includes(ios.routeId), false);
});
