import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import vm from 'node:vm';

const file = (name) => readFileSync(new URL('../server/internal/api/web/' + name, import.meta.url), 'utf8');

test('Standalone PWA crypto, Seyru ID derivation, and low-bandwidth SDP tuning work without any phone link', async () => {
  const ctx = vm.createContext({
    crypto: webcrypto,
    Blob,
    TextEncoder,
    TextDecoder,
    atob,
    btoa,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    location: { origin: 'https://seyru.varjiis.com' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  });
  ctx.window = ctx;
  vm.runInContext(file('qr.js'), ctx);
  vm.runInContext(file('app.js'), ctx);
  const api = ctx.__seyruWeb;
  assert.ok(api, 'Expected standalone PWA helpers exported');

  // 1. Short Seyru ID normalization, lookalike tolerance (O->0, I/L->1), pasted message extraction & derivation
  const id = api.newShortId();
  assert.match(id, /^SRY-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
  const core = api.normalizeShortId(id.toLowerCase().replace(/-/g, ' '));
  assert.equal(core.length, 10);
  assert.equal(api.normalizeShortId('Add me on Seyru: sry o1l23-p2x8q'), '01123P2X8Q');
  const derived = await api.deriveFromShortCode(core);
  assert.equal(derived.codeDigest.length, 64);
  assert.equal(derived.digest.length, 64);

  // 2. E2EE seal/open roundtrip (WebCrypto AES-256-GCM)
  const sealed = await api.sealJson(derived.key, { type: 'text', text: 'hello standalone' });
  const opened = await api.openJson(derived.key, sealed);
  assert.equal(opened.type, 'text');
  assert.equal(opened.text, 'hello standalone');

  // 3. Low-bandwidth SDP Opus DTX/FEC & video bitrate cap
  const tuned = api.tuneSdp(
    'm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=fmtp:111 minptime=10;useinbandfec=1\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\nb=AS:1200',
    'saver_video',
  );
  assert.match(tuned, /usedtx=0/);
  assert.match(tuned, /useinbandfec=1/);
  assert.match(tuned, /maxaveragebitrate=32000/);
  assert.match(tuned, /b=AS:140/);

  // 4. QR canvas rendering actually draws dark modules via window.QRCode (never blank white square)
  let darkRects = 0;
  let bgRects = 0;
  const mockCanvas = {
    width: 0,
    height: 0,
    style: {},
    getContext: () => ({
      fillStyle: '',
      fillRect() {
        if (this.fillStyle === '#ffffff') bgRects += 1;
        else darkRects += 1;
      },
    }),
  };
  const drew = api.drawQr(mockCanvas, 'SEYRU2.abc123.def456.key789');
  assert.equal(drew, true);
  assert.equal(bgRects, 1);
  assert.ok(darkRects > 100, `Expected >100 QR dark modules drawn, got ${darkRects}`);
  assert.ok(mockCanvas.width >= 150 && mockCanvas.height === mockCanvas.width);

  // 5. Cross-platform ECDH P-256 + HKDF-SHA256 shared key is symmetric and seals/opens cleanly
  const alice = await api.generateP256Pair();
  const bob = await api.generateP256Pair();
  const keyA = await api.deriveCrossSharedKey(alice.privJwk, alice.pubB64, bob.pubB64);
  const keyB = await api.deriveCrossSharedKey(bob.privJwk, bob.pubB64, alice.pubB64);
  assert.equal(keyA.length, 32);
  assert.equal(Buffer.from(keyA).toString('hex'), Buffer.from(keyB).toString('hex'));
  const knock = await api.sealJson(keyA, { type: 'xpair', routeId: 'a'.repeat(32), name: 'Alice' });
  const receivedKnock = await api.openJson(keyB, knock);
  assert.equal(receivedKnock.type, 'xpair');
  assert.equal(receivedKnock.name, 'Alice');

  // 6. Permanent QR payload (SEYRU3.SRY-XXXXX-XXXXX) renders cleanly and compactly
  let qr3Dark = 0;
  const drew3 = api.drawQr({
    width: 0,
    height: 0,
    style: {},
    getContext: () => ({ fillStyle: '', fillRect() { if (this.fillStyle !== '#ffffff') qr3Dark += 1; } }),
  }, 'SEYRU3.SRY-7K4M9-P2X8Q');
  assert.equal(drew3, true);
  assert.ok(qr3Dark > 50);

  // 7. Standalone PWA speaks exact seyru-mux-v1 protocol (hello -> subscribe -> ack by channel)
  assert.equal(api.buildMuxHello().type, 'hello');
  assert.equal(api.buildMuxHello().version, 1);
  const sub = api.buildMuxSubscribe([{ routeId: 'r1', readCapability: 'rc', afterSeq: 0, liveActive: true }], 'sub-1');
  assert.equal(sub.type, 'subscribe');
  assert.equal(sub.subscriptions.length, 1);
  assert.equal(sub.subscriptions[0].routeId, 'r1');
  const ack = api.buildMuxAck('ch-9', ['d1'], 'ack-1');
  assert.equal(ack.type, 'ack');
  assert.equal(ack.channel, 'ch-9');

  // 8. Offline delivery cursor safety: NEVER advance afterSeq on RAM liveRelay/liveOnly frames
  assert.equal(api.shouldAdvanceCursor({ seq: 5, liveRelay: true }), false);
  assert.equal(api.shouldAdvanceCursor({ seq: 5, liveOnly: true }), false);
  assert.equal(api.shouldAdvanceCursor({ seq: 0 }), false);
  assert.equal(api.shouldAdvanceCursor({ seq: 5, liveRelay: false, liveOnly: false }), true);

  // 9. Call route resolution & TURN password compatibility
  assert.equal(api.extractTurnCredential({ password: 'p1' }), 'p1');
  assert.equal(api.extractTurnCredential({ credential: 'c1' }), 'c1');
  const initiator = api.getCallRoutes(
    { xpair: true, routeId: 'rA', readCapability: 'capA', peerRouteId: 'rB', peerWriteCap: 'wB' },
    { inboxRouteId: 'inA', inboxReadCap: 'inCapA' },
  );
  assert.equal(initiator.myRouteId, 'rA');
  assert.equal(initiator.myReadCap, 'capA');
  assert.equal(initiator.peerRouteId, 'rB');
  const responder = api.getCallRoutes(
    { xpair: true, routeId: 'rA', readCapability: 'inCapB', peerRouteId: 'rA', peerWriteCap: 'wA' },
    { inboxRouteId: 'inB', inboxReadCap: 'inCapB' },
  );
  assert.equal(responder.myRouteId, 'inB');
  assert.equal(responder.myReadCap, 'inCapB');
  assert.equal(responder.peerRouteId, 'rA');
  assert.notEqual(responder.myRouteId, responder.peerRouteId);

  // 10. PWA viewport zoom fix, lightbox viewer, true view-once, and notificationclick SW handler
  const html = file('index.html');
  const css = file('style.css');
  const sw = file('sw.js');
  const js = file('app.js');
  assert.ok(html.includes('maximum-scale=1'), 'viewport must prevent input zoom');
  assert.ok(html.includes('id="dlg-media"'), 'full-screen media lightbox must exist');
  assert.ok(css.includes('font-size: 16px'), 'inputs must be 16px to stop mobile auto-zoom');
  assert.ok(sw.includes("addEventListener('notificationclick'"), 'SW must handle notificationclick');
  assert.ok(!js.includes("'Opened and cleared'"), 'view-once must NOT auto-delete on timer before opened');
  assert.ok(js.includes('Tap to view'), 'view-once must wait for explicit tap');

  // 11. Bulletproof media persistence & seamless recovery (ArrayBuffer records, no broken icons, retry)
  assert.equal(api.decodeStoredMediaRecord(null), null);
  const ab = new Uint8Array([1, 2, 3, 4]).buffer;
  const decoded = api.decodeStoredMediaRecord({ v: 2, buf: ab, mime: 'image/png' });
  assert.equal(decoded.size, 4);
  assert.equal(decoded.type, 'image/png');
  assert.equal(api.formatFileSize(512), '512 B');
  assert.equal(api.formatFileSize(2048), '2 KB');
  assert.equal(api.formatFileSize(2 * 1024 * 1024), '2.0 MB');
  assert.ok(js.includes('navigator.storage.persist'), 'should request persistent storage');
  assert.ok(js.includes('img.onerror = recoverOnce'), 'images must recover gracefully instead of showing broken icon');
  assert.ok(js.includes('retryPendingBlobDownload'), 'transient media download failures must be retryable');
  assert.ok(js.includes('retryFailedMediaUpload'), 'failed media uploads must be retryable');
  assert.ok(html.includes('id="btn-lightbox-delete"'), 'lightbox must support media deletion');
  assert.ok(html.includes('id="attach-thumb"'), 'attachment preview must show thumbnail');

  // 12. Snapchat-style disappearing messages (after_view / 6h / 24h), fullscreen video call, corporate copy
  assert.equal(api.normalizeRetention('6h'), '6h');
  assert.equal(api.normalizeRetention('24h'), '24h');
  assert.equal(api.normalizeRetention('other'), 'after_view');
  const now = 1_700_000_000_000;
  const msgs = [
    { id: 'm1', out: false, kind: 'text', text: 'hi', viewedAt: now - 1000 },
    { id: 'm2', out: false, kind: 'media', once: true, opened: false, viewedAt: now - 1000 },
    { id: 'm3', out: true, kind: 'text', status: 'failed', text: 'draft', viewedAt: now - 1000 },
    { id: 'm4', out: false, kind: 'text', text: 'old', viewedAt: now - 7 * 3600_000 },
    { id: 'm5', out: false, kind: 'text', text: 'very-old', viewedAt: now - 25 * 3600_000 },
  ];
  const avLeave = api.filterExpiredMessages(msgs, 'after_view', now, true);
  assert.equal(JSON.stringify(avLeave.keep.map((m) => m.id)), JSON.stringify(['m2', 'm3']), 'after_view must delete viewed msgs on leave while keeping unopened view-once & failed drafts');
  const avStay = api.filterExpiredMessages(msgs, 'after_view', now, false);
  assert.equal(avStay.keep.length, 5, 'after_view must keep messages while still inside chat');
  const sixH = api.filterExpiredMessages(msgs, '6h', now, true);
  assert.equal(JSON.stringify(sixH.removed.map((m) => m.id)), JSON.stringify(['m4', 'm5']), '6h mode must delete only msgs viewed >=6h ago');
  const day = api.filterExpiredMessages(msgs, '24h', now, true);
  assert.equal(JSON.stringify(day.removed.map((m) => m.id)), JSON.stringify(['m5']), '24h mode must delete only msgs viewed >=24h ago');

  const manifest = file('app.webmanifest');
  assert.ok(html.includes('id="chat-retention"'), 'retention selector must exist');
  assert.ok(html.includes('class="chat-subbar"'), 'retention selector must live in dedicated subbar to avoid header overlap');
  assert.ok(html.includes('class="call-fullscreen"'), 'video calls must be full-screen');
  assert.ok(html.includes('id="btn-call-fullscreen"'), 'fullscreen call toggle must exist');
  assert.ok(!html.includes('Private Messenger') && !manifest.includes('Private Messenger'), 'must use smooth corporate copy instead of Private Messenger');
  assert.ok(html.includes('Secure Messaging') && manifest.includes('Secure Messaging'), 'manifest and title must use Secure Messaging');
});
