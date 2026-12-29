/* Seyru Standalone PWA — works independently with zero phone dependency.
 * E2EE: WebCrypto ECDH P-256 + HKDF-SHA256 + AES-256-GCM.
 * Signaling, messaging, profile sync, media blobs, voice notes, and WebRTC calls all run same-origin.
 */
(() => {
  'use strict';

  const STORE_KEY = 'seyru_standalone_state_v1';
  const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  const MAX_FILE_BYTES = 8 * 1024 * 1024;
  const CHUNK_BYTES = 512 * 1024;
  const QUALITY_PROFILES = {
    ultra_low_audio: { label: 'Ultra-low audio', audioOnly: true, opus: 24000, ptime: 20, w: 0, h: 0, fps: 0, bps: 0 },
    low_audio: { label: 'Audio (32 kbps)', audioOnly: true, opus: 32000, ptime: 20, w: 0, h: 0, fps: 0, bps: 0 },
    saver_video: { label: 'Data saver (180p)', audioOnly: false, opus: 32000, ptime: 20, w: 320, h: 180, fps: 10, bps: 140000 },
    balanced_video: { label: 'Balanced (360p)', audioOnly: false, opus: 40000, ptime: 20, w: 640, h: 360, fps: 18, bps: 420000 },
    hd_video: { label: 'HD (720p)', audioOnly: false, opus: 64000, ptime: 20, w: 1280, h: 720, fps: 24, bps: 1100000 },
  };

  const $ = (id) => document.getElementById(id);
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  let state = null;
  let activeRoute = null;
  let mux = null;
  let muxTimer = null;
  let pairSession = null;
  let pairTimer = null;
  let pendingFile = null;
  let recorder = null;
  let recChunks = [];
  let callState = null;
  let installEvent = null;
  let mediaDbPromise = null;
  let activeLightbox = null;
  const mediaObjectUrls = new Map();

  // ---- IndexedDB Media Persistence (keeps offline/reloaded photos, videos, voice notes & unopened view-once) ----
  function openMediaDb() {
    if (typeof indexedDB === 'undefined') return Promise.resolve(null);
    if (!mediaDbPromise) {
      mediaDbPromise = new Promise((resolve) => {
        try {
          const req = indexedDB.open('seyru_media_v1', 1);
          req.onupgradeneeded = () => {
            if (!req.result.objectStoreNames.contains('blobs')) {
              req.result.createObjectStore('blobs');
            }
          };
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => resolve(null);
        } catch { resolve(null); }
      });
    }
    return mediaDbPromise;
  }

  async function idbPutBlob(id, blob, meta = {}) {
    if (!id || !blob) return;
    const db = await openMediaDb();
    if (!db) return;
    let buf = null;
    try {
      buf = await blob.arrayBuffer();
    } catch {
      return;
    }
    const record = {
      v: 2,
      buf,
      mime: meta.mime || blob.type || 'application/octet-stream',
      name: meta.name || 'file',
      size: buf.byteLength,
      ts: Date.now(),
    };
    await new Promise((resolve) => {
      try {
        const tx = db.transaction('blobs', 'readwrite');
        tx.objectStore('blobs').put(record, id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch { resolve(); }
    });
  }

  function decodeStoredMediaRecord(rec) {
    if (!rec) return null;
    if (typeof Blob !== 'undefined' && rec instanceof Blob) return rec;
    if (rec && rec.buf) {
      try {
        return new Blob([rec.buf], { type: rec.mime || 'application/octet-stream' });
      } catch { return null; }
    }
    return null;
  }

  async function idbGetBlob(id) {
    if (!id) return null;
    const db = await openMediaDb();
    if (!db) return null;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction('blobs', 'readonly');
        const req = tx.objectStore('blobs').get(id);
        req.onsuccess = () => resolve(decodeStoredMediaRecord(req.result));
        req.onerror = () => resolve(null);
      } catch { resolve(null); }
    });
  }

  function requestPersistentStorage() {
    try {
      if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.persist === 'function') {
        void navigator.storage.persist().catch(() => undefined);
      }
    } catch {}
  }

  function formatFileSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${Math.ceil(n / 1024)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }

  async function idbDeleteBlob(id) {
    if (!id) return;
    const old = mediaObjectUrls.get(id);
    if (old) { try { URL.revokeObjectURL(old); } catch {} mediaObjectUrls.delete(id); }
    const db = await openMediaDb();
    if (!db) return;
    await new Promise((resolve) => {
      try {
        const tx = db.transaction('blobs', 'readwrite');
        tx.objectStore('blobs').delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch { resolve(); }
    });
  }

  async function idbClearAllBlobs() {
    for (const url of mediaObjectUrls.values()) {
      try { URL.revokeObjectURL(url); } catch {}
    }
    mediaObjectUrls.clear();
    const db = await openMediaDb();
    if (!db) return;
    await new Promise((resolve) => {
      try {
        const tx = db.transaction('blobs', 'readwrite');
        tx.objectStore('blobs').clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch { resolve(); }
    });
  }

  async function ensureMediaObjectUrl(m) {
    if (m.objectUrl) return m.objectUrl;
    if (mediaObjectUrls.has(m.id)) {
      m.objectUrl = mediaObjectUrls.get(m.id);
      return m.objectUrl;
    }
    const blob = await idbGetBlob(m.id);
    if (!blob) return '';
    const url = URL.createObjectURL(blob);
    mediaObjectUrls.set(m.id, url);
    m.objectUrl = url;
    return url;
  }

  // ---- Pure Helpers (exposed for unit testing) ----
  function shouldAdvanceCursor(frame) {
    if (!frame || !frame.seq || frame.seq <= 0) return false;
    return frame.liveRelay !== true && frame.liveOnly !== true;
  }

  function extractTurnCredential(turn) {
    if (!turn || typeof turn !== 'object') return '';
    return String(turn.password || turn.credential || '');
  }

  function getCallRoutes(c, handle) {
    if (!c) return null;
    const h = handle !== undefined ? handle : (state ? state.handle : null);
    const sameRoute = Boolean(c.xpair && c.routeId && c.peerRouteId && c.routeId === c.peerRouteId);
    const myRouteId = sameRoute && h?.inboxRouteId ? h.inboxRouteId : (c.myRouteId || c.routeId);
    const myReadCap = sameRoute && h?.inboxReadCap ? h.inboxReadCap : (c.myReadCap || c.readCapability);
    const peerRouteId = c.peerRouteId;
    const peerWriteCap = c.peerWriteCap;
    if (!myRouteId || !myReadCap || !peerRouteId || myRouteId === peerRouteId) return null;
    return { myRouteId, myReadCap, peerRouteId, peerWriteCap };
  }

  function rememberDeliveryId(id) {
    if (!state || !id) return false;
    state.seenIds = state.seenIds || [];
    if (state.seenIds.includes(id)) return true;
    state.seenIds.push(id);
    if (state.seenIds.length > 500) state.seenIds.splice(0, state.seenIds.length - 500);
    return false;
  }

  // ---- Notifications & Audio Chime ----
  function updateNotifyButton() {
    const btn = $('btn-notify');
    if (!btn) return;
    if (typeof Notification === 'undefined' || !state) {
      btn.hidden = true;
      return;
    }
    btn.hidden = Notification.permission !== 'default';
  }

  async function requestNotifyPermission() {
    if (typeof Notification === 'undefined') {
      toast('Notifications are not supported in this browser.');
      return false;
    }
    try {
      const perm = await Notification.requestPermission();
      if (state) {
        state.notificationsEnabled = perm === 'granted';
        saveState();
      }
      updateNotifyButton();
      toast(perm === 'granted' ? 'Alerts enabled' : 'Alerts blocked in browser settings');
      return perm === 'granted';
    } catch {
      return false;
    }
  }

  function playAlertTone(isCall = false) {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = isCall ? 660 : 520;
      gain.gain.setValueAtTime(0.001, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.09, ctx.currentTime + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + (isCall ? 0.35 : 0.16));
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + (isCall ? 0.38 : 0.18));
      setTimeout(() => { ctx.close?.().catch(() => undefined); }, 500);
    } catch {}
  }

  async function notifyUser({ title, body, routeId = '', isCall = false, force = false }) {
    if (!state || state.notificationsEnabled === false) return;
    const isHidden = typeof document !== 'undefined' && (document.hidden || !document.hasFocus());
    if (!force && !isHidden && activeRoute === routeId) return;
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        navigator.vibrate(isCall ? [220, 120, 220] : [80]);
      }
    } catch {}
    playAlertTone(isCall);
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    const opts = {
      body,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      tag: isCall ? `seyru-call-${routeId}` : `seyru-msg-${routeId || 'general'}`,
      renotify: true,
      requireInteraction: isCall,
      data: { routeId },
    };
    try {
      if (navigator.serviceWorker?.ready) {
        const reg = await navigator.serviceWorker.ready;
        if (reg && typeof reg.showNotification === 'function') {
          await reg.showNotification(title, opts);
          return;
        }
      }
      const n = new Notification(title, opts);
      n.onclick = () => {
        window.focus();
        if (routeId) openChat(routeId);
        n.close();
      };
    } catch {}
  }

  // ---- Full-screen Media Lightbox (also powers true view-once lifecycle) ----
  function openLightbox({ title, url, mime, name, once = false, message = null, contact = null }) {
    const dlg = $('dlg-media');
    const stage = $('lightbox-stage');
    if (!dlg || !stage || !url) return;
    stage.replaceChildren();
    $('lightbox-title').textContent = title || name || 'Media';
    $('lightbox-badge').hidden = !once;
    const dl = $('lightbox-download');
    if (once) {
      dl.hidden = true;
      dl.removeAttribute('href');
    } else {
      dl.hidden = false;
      dl.href = url;
      dl.download = name || 'seyru-media';
    }
    if (mime && mime.startsWith('video/')) {
      const video = document.createElement('video');
      video.src = url;
      video.controls = true;
      video.autoplay = true;
      video.playsInline = true;
      stage.append(video);
    } else {
      const img = document.createElement('img');
      img.src = url;
      img.alt = once ? 'View-once photo' : (name || 'Photo');
      stage.append(img);
    }
    activeLightbox = { once, message, contact };
    const delBtn = $('btn-lightbox-delete');
    if (delBtn) delBtn.hidden = Boolean(once || !message || !contact);
    if (!dlg.open) dlg.showModal();
  }

  async function deleteMessage(c, m) {
    if (!c || !m) return;
    if (m.kind === 'media' && m.id) await idbDeleteBlob(m.id);
    c.messages = (c.messages || []).filter((x) => x.id !== m.id);
    saveState();
    renderApp();
  }

  async function closeLightbox() {
    const dlg = $('dlg-media');
    const stage = $('lightbox-stage');
    const current = activeLightbox;
    activeLightbox = null;
    if (stage) {
      stage.querySelectorAll('video').forEach((v) => { try { v.pause(); v.src = ''; } catch {} });
      stage.replaceChildren();
    }
    if (dlg && dlg.open) dlg.close();
    if (current && current.once && current.message && !current.message.out && !current.message.opened) {
      const m = current.message;
      const c = current.contact;
      m.opened = true;
      m.objectUrl = '';
      m.text = 'Opened';
      await idbDeleteBlob(m.id);
      if (c && m.id) {
        sendEnvelope(c, { type: 'viewed', target: m.id }).catch(() => undefined);
      }
      saveState();
      renderApp();
    }
  }

  const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const b64 = (buf) => {
    const bytes = new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(s);
  };
  const fromB64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  const hex = (buf) => Array.from(new Uint8Array(buf), (x) => x.toString(16).padStart(2, '0')).join('');
  const randHex = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));
  const randToken = () => b64u(crypto.getRandomValues(new Uint8Array(32)));
  const sha256 = async (data) => new Uint8Array(await crypto.subtle.digest('SHA-256', typeof data === 'string' ? enc.encode(data) : data));
  const sha256Hex = async (s) => hex(await sha256(s));

  const toast = (msg) => {
    const el = $('toast');
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { el.hidden = true; }, 3200);
  };

  const apiBase = () => {
    if (typeof location !== 'undefined' && (location.origin.startsWith('http://') || location.origin.startsWith('https://'))) {
      return location.origin;
    }
    return 'https://seyru.varjiis.com';
  };

  const wsUrl = (path) => apiBase().replace(/^http/, 'ws') + path;

  async function api(path, { method = 'GET', bearer = '', body } = {}) {
    const headers = {};
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(apiBase() + path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && !parsed.seqFixV2) {
        // One-time repair: older builds advanced afterSeq on RAM liveRelay frames,
        // which could hide durable offline SQLite envelopes with lower autoincrement seq.
        if (parsed.handle) parsed.handle.afterSeq = 0;
        if (Array.isArray(parsed.contacts)) {
          for (const c of parsed.contacts) c.afterSeq = 0;
        }
        parsed.seqFixV2 = true;
      }
      return parsed;
    } catch { return null; }
  }

  function saveState() {
    if (!state) return;
    // Strip ephemeral blob: URLs before serializing (real blobs live in IndexedDB).
    const clone = {
      ...state,
      contacts: (state.contacts || []).map((c) => ({
        ...c,
        messages: (c.messages || []).map((m) => {
          if (!m.objectUrl) return m;
          const copy = { ...m };
          delete copy.objectUrl;
          return copy;
        }),
      })),
    };
    localStorage.setItem(STORE_KEY, JSON.stringify(clone));
  }

  async function deriveAesKeyFromRaw(raw32) {
    return crypto.subtle.importKey('raw', raw32, 'AES-GCM', false, ['encrypt', 'decrypt']);
  }

  async function sealJson(raw32, obj) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveAesKeyFromRaw(raw32);
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(obj)));
    const out = new Uint8Array(12 + ct.byteLength);
    out.set(iv, 0);
    out.set(new Uint8Array(ct), 12);
    return b64(out);
  }

  async function openJson(raw32, b64Text) {
    const raw = fromB64(b64Text);
    const key = await deriveAesKeyFromRaw(raw32);
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.subarray(0, 12) }, key, raw.subarray(12));
    return JSON.parse(dec.decode(pt));
  }

  async function deriveSharedKey(myPrivJwk, peerPubB64, saltText) {
    const priv = await crypto.subtle.importKey('jwk', myPrivJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
    const peer = await crypto.subtle.importKey('raw', fromB64(peerPubB64), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, priv, 256);
    const hkdfKey = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveBits']);
    const derived = await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: enc.encode(saltText), info: enc.encode('seyru-pwa-e2ee-v1') },
      hkdfKey,
      256,
    );
    return new Uint8Array(derived);
  }

  async function deriveCrossSharedKey(myPrivJwk, myPubB64, peerPubB64) {
    const priv = await crypto.subtle.importKey('jwk', myPrivJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
    const peer = await crypto.subtle.importKey('raw', fromB64(peerPubB64), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, priv, 256);
    const hkdfKey = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveBits']);
    const [p1, p2] = myPubB64 <= peerPubB64 ? [myPubB64, peerPubB64] : [peerPubB64, myPubB64];
    const derived = await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('seyru-xchat-v1'), info: enc.encode(`seyru-xpair-v1|${p1}|${p2}`) },
      hkdfKey,
      256,
    );
    return new Uint8Array(derived);
  }

  async function ensurePermanentHandle() {
    if (!state) return null;
    if (!state.handle) {
      const code = newShortId();
      const core = normalizeShortId(code);
      const kp = await generateP256Pair();
      state.handle = {
        code,
        core,
        pubB64: kp.pubB64,
        privJwk: kp.privJwk,
        ownerSecret: randToken(),
        inboxRouteId: '',
        inboxReadCap: '',
        inboxWriteCap: '',
        registered: false,
      };
      saveState();
    }
    const h = state.handle;
    if (!h.inboxRouteId || !h.inboxReadCap || !h.inboxWriteCap || !h.registered) {
      if (!h.inboxRouteId || !h.inboxReadCap || !h.inboxWriteCap) {
        const route = await createLocalRoute(state.mode || 'standard');
        h.inboxRouteId = route.routeId;
        h.inboxReadCap = route.readCapability;
        h.inboxWriteCap = route.writeCapability;
      }
      const codeDigestHex = await sha256Hex(`seyru-handle-v1|${h.core}`);
      const ownerDigestHex = await sha256Hex(h.ownerSecret);
      const handleKey = await sha256(`seyru-handle-key-v1|${h.core}`);
      const cardEnc = await sealJson(handleKey, {
        v: 1,
        routeId: h.inboxRouteId,
        writeCap: h.inboxWriteCap,
        pubB64: h.pubB64,
        proto: 'xpair-v1',
      });
      await api('/v1/handles', {
        method: 'POST',
        bearer: h.inboxReadCap,
        body: { routeId: h.inboxRouteId, codeDigestHex, ownerDigestHex, cardEnc },
      });
      h.registered = true;
      saveState();
      connectMux();
    }
    return h;
  }

  async function generateP256Pair() {
    const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const pubRaw = await crypto.subtle.exportKey('raw', pair.publicKey);
    const privJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
    return { pubB64: b64(pubRaw), privJwk };
  }

  function newShortId() {
    const bytes = crypto.getRandomValues(new Uint8Array(10));
    const chars = Array.from(bytes, (b) => CROCKFORD[b % CROCKFORD.length]).join('');
    return `SRY-${chars.slice(0, 5)}-${chars.slice(5, 10)}`;
  }

  function extractInviteInput(input) {
    const trimmed = String(input || '').trim();
    const ticketMatch = trimmed.match(/SEYRU2\.[A-Za-z0-9._-]+/);
    if (ticketMatch) return ticketMatch[0];
    const idMatch = trimmed.match(/SRY[\s-]?[0-9A-Za-z]{5}[\s-]?[0-9A-Za-z]{5}/i);
    if (idMatch) return idMatch[0];
    return trimmed;
  }

  function normalizeShortId(input) {
    const extracted = extractInviteInput(input);
    if (extracted.startsWith('SEYRU2.')) return null;
    const cleaned = extracted.toUpperCase().replace(/O/g, '0').replace(/[IL]/g, '1').replace(/[^0-9A-Z]/g, '');
    const core = cleaned.startsWith('SRY') && cleaned.length === 13 ? cleaned.slice(3) : cleaned;
    if (!/^[0-9A-HJKMNP-TV-Z]{10}$/.test(core)) return null;
    return core;
  }

  function formatCountdown(ms) {
    const totalSec = Math.max(0, Math.ceil(ms / 1000));
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  async function deriveFromShortCode(core) {
    const key = await sha256(`seyru-bundle-key-v1|${core}`);
    const secret = b64u(await sha256(`seyru-secret-v1|${core}`));
    const digest = await sha256Hex(secret);
    const codeDigest = await sha256Hex(`seyru-code-v1|${core}`);
    return { code: `SRY-${core.slice(0, 5)}-${core.slice(5, 10)}`, key, secret, digest, codeDigest };
  }

  async function createLocalRoute(mode) {
    const ownerPub = randToken();
    const res = await api('/v1/routes', {
      method: 'POST',
      body: { ownerPubKey: ownerPub, mode },
    });
    return { ...res, ownerPub };
  }

  function renderAvatar(el, alias, photoUri) {
    el.replaceChildren();
    if (photoUri && (photoUri.startsWith('data:image/jpeg;base64,') || photoUri.startsWith('data:image/png;base64,'))) {
      const img = document.createElement('img');
      img.src = photoUri;
      img.alt = '';
      el.append(img);
    } else {
      el.textContent = (alias || '?').trim().charAt(0).toUpperCase() || '?';
    }
  }

  const formatTime = (ts) => {
    const d = ts ? new Date(ts) : new Date();
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };

  function renderApp() {
    if (!state) {
      $('welcome').hidden = false;
      $('app').hidden = true;
      $('btn-settings').hidden = true;
      return;
    }
    $('welcome').hidden = true;
    $('app').hidden = false;
    $('btn-settings').hidden = false;
    $('mode-select').value = state.mode || 'standard';

    // Me footer
    const me = $('me-preview');
    me.replaceChildren();
    const av = document.createElement('div');
    av.className = 'avatar';
    renderAvatar(av, state.profile.displayName || 'You', state.profile.photoDataUri);
    const txtWrap = document.createElement('div');
    txtWrap.className = 'me-meta';
    const txt = document.createElement('b');
    txt.textContent = state.profile.displayName || 'Anonymous identity';
    const subMe = document.createElement('small');
    subMe.textContent = state.handle?.code ? state.handle.code : 'Tap Profile to customize';
    txtWrap.append(txt, subMe);
    me.append(av, txtWrap);

    // Contacts
    const list = $('contact-list');
    list.replaceChildren();
    if (state.contacts.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-list';
      empty.innerHTML = '<b>No chats yet</b><span>Tap <strong>+ Add</strong> to share your permanent Seyru ID or scan a QR code.</span>';
      list.append(empty);
    }
    for (const c of state.contacts) {
      const row = document.createElement('div');
      row.className = 'contact-row' + (activeRoute === c.routeId ? ' active' : '');
      const avEl = document.createElement('div');
      avEl.className = 'avatar';
      renderAvatar(avEl, c.alias, c.peerPhoto);
      const meta = document.createElement('div');
      meta.className = 'meta';
      const top = document.createElement('div');
      top.className = 'row-top';
      const title = document.createElement('b');
      title.textContent = c.peerName && c.peerName !== c.alias ? `${c.alias} (~${c.peerName})` : c.alias;
      const last = (c.messages || []).slice(-1)[0];
      const time = document.createElement('span');
      time.className = 'row-time';
      time.textContent = last?.ts ? formatTime(last.ts) : '';
      top.append(title, time);
      const bottom = document.createElement('div');
      bottom.className = 'row-bottom';
      const sub = document.createElement('small');
      sub.textContent = last
        ? (last.out ? 'You: ' : '') + (last.kind === 'media'
          ? (last.once ? (last.opened ? 'Opened view-once' : 'View-once media') : 'Attachment')
          : String(last.text || ''))
        : 'End-to-end encrypted';
      bottom.append(sub);
      if (c.unread > 0) {
        const badge = document.createElement('span');
        badge.className = 'unread-badge';
        badge.textContent = c.unread > 99 ? '99+' : String(c.unread);
        bottom.append(badge);
      }
      meta.append(top, bottom);
      row.append(avEl, meta);
      row.onclick = () => openChat(c.routeId);
      list.append(row);
    }

    if (activeRoute) {
      const c = state.contacts.find((x) => x.routeId === activeRoute);
      if (c) {
        const msgInputEl = $('msg-input');
        const wasInputFocused = document.activeElement === msgInputEl;
        $('app').classList.add('chat-open');
        $('chat-empty').hidden = true;
        $('chat-active').hidden = false;
        renderAvatar($('peer-avatar'), c.alias, c.peerPhoto);
        $('peer-name').textContent = c.alias;
        $('peer-sub').textContent = c.peerName && c.peerName !== c.alias ? `~${c.peerName} · Encrypted` : 'Encrypted';
        if ($('chat-retention')) $('chat-retention').value = normalizeRetention(c.retention);
        if ($('retention-label')) $('retention-label').textContent = retentionLabel(normalizeRetention(c.retention));
        renderMessages(c);
        // Never let incoming message updates steal focus / close the keyboard
        if (wasInputFocused && document.activeElement !== msgInputEl) {
          try { msgInputEl.focus({ preventScroll: true }); } catch { msgInputEl.focus(); }
        }
        return;
      }
    }
    $('app').classList.remove('chat-open');
    $('chat-empty').hidden = false;
    $('chat-active').hidden = true;
  }

  function buildMediaElement(c, m, url, slot) {
    const mime = m.mime || '';
    const isImg = mime.startsWith('image/');
    const isVid = mime.startsWith('video/');
    const isAud = mime.startsWith('audio/');
    const mediaNoun = isImg ? 'photo' : isVid ? 'video' : isAud ? 'voice note' : 'file';

    const showGone = () => {
      slot.replaceChildren();
      const ph = document.createElement('div');
      ph.className = 'media-placeholder gone';
      ph.textContent = m.unavailableReason || `This ${mediaNoun} is no longer stored in this browser`;
      slot.append(ph);
    };

    const recoverOnce = (ev) => {
      if (ev.target && ev.target.dataset.retried) {
        showGone();
        return;
      }
      if (ev.target) ev.target.dataset.retried = '1';
      mediaObjectUrls.delete(m.id);
      m.objectUrl = '';
      void ensureMediaObjectUrl(m).then((fresh) => {
        if (!fresh) {
          showGone();
          return;
        }
        slot.replaceChildren(buildMediaElement(c, m, fresh, slot));
      });
    };

    if (isImg) {
      const img = document.createElement('img');
      img.className = 'media';
      img.src = url;
      img.alt = m.name || 'Photo';
      img.title = 'Tap to view full screen';
      img.onerror = recoverOnce;
      img.onclick = () => openLightbox({ title: m.name || 'Photo', url: img.src, mime, name: m.name || 'photo.jpg', message: m, contact: c });
      return img;
    }
    if (isAud) {
      const audio = document.createElement('audio');
      audio.controls = true;
      audio.preload = 'metadata';
      audio.src = url;
      audio.onerror = recoverOnce;
      return audio;
    }
    if (isVid) {
      const wrap = document.createElement('div');
      wrap.className = 'video-wrap';
      const video = document.createElement('video');
      video.controls = true;
      video.playsInline = true;
      video.preload = 'metadata';
      video.src = url;
      video.onerror = recoverOnce;
      const expand = document.createElement('button');
      expand.type = 'button';
      expand.className = 'video-expand-btn';
      expand.textContent = 'Full screen';
      expand.onclick = () => {
        video.pause();
        openLightbox({ title: m.name || 'Video', url: video.src, mime, name: m.name || 'video.mp4', message: m, contact: c });
      };
      wrap.append(video, expand);
      return wrap;
    }
    const a = document.createElement('a');
    a.className = 'file-card';
    a.href = url;
    a.download = m.name || 'attachment';
    a.textContent = `↓ ${m.name || 'Download file'}${m.size ? ` · ${formatFileSize(m.size)}` : ''}`;
    return a;
  }

  const RETENTION_MS = { after_view: 0, '6h': 6 * 3600_000, '24h': 24 * 3600_000 };
  const normalizeRetention = (v) => (v === '6h' || v === '24h' ? v : 'after_view');
  const retentionLabel = (v) => (
    v === '6h' ? 'Messages clear 6 hours after view'
      : v === '24h' ? 'Messages clear 24 hours after view'
        : 'Messages clear after view'
  );

  function filterExpiredMessages(messages, mode, now, leaving) {
    const mMode = normalizeRetention(mode);
    const keep = [];
    const removed = [];
    for (const m of messages || []) {
      const isUnsent = m.out && (m.status === 'sending' || m.status === 'failed');
      const isUnopenedOnce = m.kind === 'media' && m.once && !m.out && !m.opened;
      if (isUnsent || isUnopenedOnce || !m.viewedAt) {
        keep.push(m);
        continue;
      }
      if (mMode === 'after_view') {
        if (leaving) removed.push(m);
        else keep.push(m);
      } else {
        const ttl = RETENTION_MS[mMode];
        if (now >= m.viewedAt + ttl) removed.push(m);
        else keep.push(m);
      }
    }
    return { keep, removed };
  }

  function markChatMessagesViewed(c, now = Date.now()) {
    if (!c || !Array.isArray(c.messages)) return false;
    let changed = false;
    for (const m of c.messages) {
      if (m.viewedAt) continue;
      if (m.out && (m.status === 'sending' || m.status === 'failed')) continue;
      if (m.kind === 'media' && m.once && !m.out && !m.opened) continue;
      m.viewedAt = now;
      changed = true;
    }
    return changed;
  }

  function sweepContactMessages(c, leaving = false, now = Date.now()) {
    if (!c || !Array.isArray(c.messages) || !c.messages.length) return false;
    const { keep, removed } = filterExpiredMessages(c.messages, c.retention, now, leaving);
    if (!removed.length) return false;
    c.messages = keep;
    for (const m of removed) {
      if (m.kind === 'media' && m.id) void idbDeleteBlob(m.id);
    }
    return true;
  }

  function sweepAllContacts(leavingAll = false, now = Date.now()) {
    if (!state || !Array.isArray(state.contacts)) return false;
    let dirty = false;
    for (const c of state.contacts) {
      const leaving = leavingAll || activeRoute !== c.routeId;
      if (sweepContactMessages(c, leaving, now)) dirty = true;
    }
    if (dirty) saveState();
    return dirty;
  }

  function renderMessages(c) {
    const box = $('messages');
    box.replaceChildren();
    if ($('retention-label')) $('retention-label').textContent = retentionLabel(normalizeRetention(c.retention));
    if (activeRoute === c.routeId && (typeof document === 'undefined' || document.visibilityState === 'visible')) {
      if (markChatMessagesViewed(c)) saveState();
    }
    if (!(c.messages || []).length) {
      const intro = document.createElement('div');
      intro.className = 'enc-banner';
      intro.textContent = 'Messages, media, voice notes, and HD calls are end-to-end encrypted.';
      box.append(intro);
      return;
    }
    for (const m of c.messages || []) {
      const wrap = document.createElement('div');
      wrap.className = 'bubble-wrap ' + (m.out ? 'out' : 'in');
      const art = document.createElement('div');
      art.className = 'bubble' + (m.out ? ' out' : '');
      const body = document.createElement('div');
      body.className = 'bubble-body';
      if (m.kind === 'media') {
        const mime = m.mime || '';
        const isImg = mime.startsWith('image/');
        const isVid = mime.startsWith('video/');
        const isAud = mime.startsWith('audio/');
        const mediaNoun = isImg ? 'photo' : isVid ? 'video' : isAud ? 'voice note' : 'file';
        if (m.once) {
          const card = document.createElement('button');
          card.type = 'button';
          if (m.out) {
            card.className = 'view-once-card' + (m.opened ? ' opened' : '');
            card.disabled = true;
            const icon = document.createElement('span');
            icon.className = 'view-once-icon';
            icon.textContent = m.opened ? '✓' : '1';
            const lbl = document.createElement('span');
            lbl.textContent = m.opened
              ? `View-once ${mediaNoun} · Opened`
              : m.status === 'failed'
                ? `View-once ${mediaNoun} · Upload failed`
                : m.status === 'sending'
                  ? `Sending view-once ${mediaNoun}…`
                  : `View-once ${mediaNoun} · Sent`;
            card.append(icon, lbl);
          } else if (m.opened) {
            card.className = 'view-once-card opened';
            card.disabled = true;
            const icon = document.createElement('span');
            icon.className = 'view-once-icon';
            icon.textContent = '✓';
            const lbl = document.createElement('span');
            lbl.textContent = 'Opened';
            card.append(icon, lbl);
          } else if (m.unavailable) {
            card.className = 'view-once-card opened';
            card.disabled = true;
            const icon = document.createElement('span');
            icon.className = 'view-once-icon';
            icon.textContent = '!';
            const lbl = document.createElement('span');
            lbl.textContent = m.unavailableReason || `View-once ${mediaNoun} expired`;
            card.append(icon, lbl);
          } else {
            card.className = 'view-once-card tap';
            const icon = document.createElement('span');
            icon.className = 'view-once-icon';
            icon.textContent = '1';
            const lbl = document.createElement('span');
            lbl.textContent = m.pendingBlob ? `View-once ${mediaNoun} · Tap to retry download` : `View-once ${mediaNoun} · Tap to view`;
            card.append(icon, lbl);
            card.onclick = async () => {
              if (m.pendingBlob) {
                card.disabled = true;
                lbl.textContent = 'Downloading…';
                await retryPendingBlobDownload(c, m);
                return;
              }
              const url = await ensureMediaObjectUrl(m);
              if (!url) {
                m.unavailable = true;
                m.unavailableReason = `View-once ${mediaNoun} no longer stored here`;
                saveState();
                renderMessages(c);
                return;
              }
              if (isImg || isVid) {
                openLightbox({ title: `View-once ${mediaNoun}`, url, mime, name: m.name, once: true, message: m, contact: c });
              } else {
                const a = document.createElement('a');
                a.href = url;
                a.download = m.name || 'attachment';
                a.click();
                m.opened = true;
                m.objectUrl = '';
                await idbDeleteBlob(m.id);
                sendEnvelope(c, { type: 'viewed', target: m.id }).catch(() => undefined);
                saveState();
                renderApp();
              }
            };
          }
          body.append(card);
        } else if (m.pendingBlob) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'media-placeholder error';
          btn.textContent = `Download failed · Tap to retry ${mediaNoun}`;
          btn.onclick = () => {
            btn.disabled = true;
            btn.textContent = 'Downloading…';
            void retryPendingBlobDownload(c, m);
          };
          body.append(btn);
        } else if (m.unavailable) {
          const ph = document.createElement('div');
          ph.className = 'media-placeholder gone';
          ph.textContent = m.unavailableReason || `This ${mediaNoun} is no longer stored in this browser`;
          body.append(ph);
        } else {
          const slot = document.createElement('div');
          slot.className = 'media-slot';
          const cachedUrl = m.objectUrl || mediaObjectUrls.get(m.id) || '';
          if (cachedUrl) {
            m.objectUrl = cachedUrl;
            slot.append(buildMediaElement(c, m, cachedUrl, slot));
          } else {
            const ph = document.createElement('div');
            ph.className = 'media-placeholder';
            ph.textContent = `Restoring ${mediaNoun}…`;
            slot.append(ph);
            const expectedRoute = c.routeId;
            void ensureMediaObjectUrl(m).then((url) => {
              if (activeRoute !== expectedRoute || !slot.isConnected) return;
              if (!url) {
                ph.className = 'media-placeholder gone';
                ph.textContent = `This ${mediaNoun} is no longer stored in this browser`;
                return;
              }
              slot.replaceChildren(buildMediaElement(c, m, url, slot));
            });
          }
          body.append(slot);
        }
        if (m.out && m.status === 'sending' && m.progressText) {
          const prog = document.createElement('div');
          prog.className = 'media-progress';
          prog.textContent = m.progressText;
          body.append(prog);
        } else if (m.out && m.status === 'failed') {
          const retry = document.createElement('button');
          retry.type = 'button';
          retry.className = 'retry-link';
          retry.textContent = 'Upload failed · Tap to retry';
          retry.onclick = () => { void retryFailedMediaUpload(c, m); };
          body.append(retry);
        }
      } else {
        body.textContent = m.text || '';
      }
      const meta = document.createElement('div');
      meta.className = 'bubble-meta';
      const tm = document.createElement('span');
      tm.className = 'bubble-time';
      tm.textContent = formatTime(m.ts);
      meta.append(tm);
      if (m.out) {
        const st = document.createElement('span');
        st.className = 'bubble-tick' + (m.status === 'delivered' ? ' delivered' : m.status === 'failed' ? ' failed' : '');
        st.textContent = m.status === 'delivered' ? '✓✓' : m.status === 'failed' ? '!' : m.status === 'sending' ? '·' : '✓';
        st.title = m.status || 'sent';
        meta.append(st);
      }
      art.append(body, meta);
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'bubble-del';
      del.title = 'Delete message';
      del.setAttribute('aria-label', 'Delete message');
      del.textContent = '×';
      del.onclick = () => { void deleteMessage(c, m); };
      wrap.append(art, del);
      box.append(wrap);
    }
    box.scrollTop = box.scrollHeight;
  }

  function openChat(routeId) {
    if (activeRoute && activeRoute !== routeId && state) {
      const prev = state.contacts.find((x) => x.routeId === activeRoute);
      if (prev && sweepContactMessages(prev, true)) saveState();
    }
    activeRoute = routeId;
    const c = state.contacts.find((x) => x.routeId === routeId);
    if (c) {
      sweepContactMessages(c, false);
      c.unread = 0;
    }
    saveState();
    renderApp();
  }

  let muxHeartbeat = null;
  let muxRetry = 0;
  let muxReqId = 0;
  let muxLastTraffic = 0;
  const routeToChannel = new Map();
  const channelToRoute = new Map();

  const buildMuxHello = () => ({ type: 'hello', version: 1 });
  const buildMuxSubscribe = (routes, reqId) => ({
    type: 'subscribe',
    requestId: reqId,
    subscriptions: routes,
  });
  const buildMuxAck = (channel, deliveryIds, reqId) => ({
    type: 'ack',
    requestId: reqId,
    channel,
    deliveryIds,
  });

  function setConnStatus(label, isWarn = false, isOnline = false) {
    const el = $('conn-pill');
    if (!el) return;
    el.textContent = label;
    el.classList.toggle('warn', isWarn);
    el.classList.toggle('online', isOnline);
  }

  function desiredMuxRoutes() {
    if (!state) return [];
    const routes = [];
    const seen = new Set();
    if (state.handle?.inboxRouteId && state.handle?.inboxReadCap) {
      seen.add(state.handle.inboxRouteId);
      routes.push({
        routeId: state.handle.inboxRouteId,
        readCapability: state.handle.inboxReadCap,
        afterSeq: state.handle.afterSeq || 0,
        liveActive: true,
      });
    }
    for (const c of state.contacts) {
      // Incoming xpair contacts share our permanent inboxRouteId (don't subscribe to peer's route with our cap).
      if (c.xpair && c.routeId === c.peerRouteId) continue;
      if (!c.routeId || !c.readCapability || seen.has(c.routeId)) continue;
      seen.add(c.routeId);
      routes.push({
        routeId: c.routeId,
        readCapability: c.readCapability,
        afterSeq: c.afterSeq || 0,
        liveActive: true,
      });
    }
    return routes;
  }

  function connectMux() {
    if (!state) return;
    const routes = desiredMuxRoutes();
    if (!routes.length) {
      setConnStatus('Ready', false, false);
      return;
    }
    clearTimeout(muxTimer);
    clearInterval(muxHeartbeat);
    routeToChannel.clear();
    channelToRoute.clear();
    if (mux) {
      const prev = mux;
      mux = null;
      try { prev.close(1000, 'refresh'); } catch {}
    }
    setConnStatus('Connecting…', true, false);
    const ws = new WebSocket(wsUrl('/v1/mux'));
    mux = ws;
    ws.onopen = () => {
      if (mux !== ws) { try { ws.close(1000, 'stale'); } catch {} return; }
      ws.send(JSON.stringify(buildMuxHello()));
    };
    ws.onmessage = async (ev) => {
      if (mux !== ws) return;
      muxLastTraffic = Date.now();
      let frame;
      try { frame = JSON.parse(ev.data); } catch { return; }
      if (frame.type === 'hello_ok') {
        muxRetry = 0;
        setConnStatus('Online', false, true);
        const list = desiredMuxRoutes();
        if (list.length) {
          muxReqId += 1;
          ws.send(JSON.stringify(buildMuxSubscribe(list, `sub-${muxReqId}`)));
        }
        const pingMs = typeof frame.pingIntervalMs === 'number' && frame.pingIntervalMs > 5000
          ? frame.pingIntervalMs
          : 40000;
        clearInterval(muxHeartbeat);
        muxHeartbeat = setInterval(() => {
          if (mux === ws && ws.readyState === 1 && Date.now() - muxLastTraffic >= pingMs * 0.6) {
            muxReqId += 1;
            muxLastTraffic = Date.now();
            ws.send(JSON.stringify({ type: 'ping', id: `p-${muxReqId}` }));
          }
        }, Math.max(5000, Math.round(pingMs * 0.4)));
        return;
      }
      if (frame.type === 'subscribe_result' && Array.isArray(frame.results)) {
        for (const r of frame.results) {
          if (r && r.ok && r.routeId && r.channel) {
            routeToChannel.set(r.routeId, r.channel);
            channelToRoute.set(r.channel, r.routeId);
          }
        }
        return;
      }
      if (frame.type === 'envelope' && frame.channel && frame.deliveryId && frame.payloadBase64) {
        const routeId = channelToRoute.get(frame.channel);
        if (!routeId) return;
        try {
          await handleIncoming({ ...frame, routeId });
        } catch (err) {
          console.warn('Incoming message decrypt failed', err);
        }
        muxReqId += 1;
        if (ws.readyState === 1) {
          ws.send(JSON.stringify(buildMuxAck(frame.channel, [frame.deliveryId], `ack-${muxReqId}`)));
        }
      }
    };
    ws.onerror = () => {};
    ws.onclose = () => {
      if (mux !== ws) return;
      mux = null;
      clearInterval(muxHeartbeat);
      routeToChannel.clear();
      channelToRoute.clear();
      setConnStatus('Reconnecting…', true, false);
      const waitMs = Math.min(15000, 1000 * Math.pow(2, Math.min(muxRetry, 4)));
      muxRetry += 1;
      muxTimer = setTimeout(connectMux, waitMs);
    };
  }

  async function sendEnvelope(contact, obj, liveOnly = false, wakeKind = 'message', fixedDeliveryId = '') {
    const shared = fromB64(contact.sharedKeyB64);
    const deliveryId = fixedDeliveryId || randHex(16);
    let payloadBase64;
    if (contact.xpair && state?.handle?.pubB64) {
      const inner = {
        ...obj,
        deliveryId,
        body: obj.type === 'text' ? String(obj.text || '')
          : obj.type === 'receipt' ? String(obj.target || '')
            : obj.type === 'call' ? JSON.stringify(obj)
              : obj.type === 'profile' ? JSON.stringify(obj)
                : '',
      };
      const ct = await sealJson(shared, inner);
      payloadBase64 = b64(enc.encode(JSON.stringify({ xp: 1, fromPub: state.handle.pubB64, ct })));
    } else {
      payloadBase64 = await sealJson(shared, { ...obj, deliveryId });
    }
    return api('/v1/envelopes', {
      method: 'POST',
      bearer: contact.peerWriteCap,
      body: { routeId: contact.peerRouteId, deliveryId, payloadBase64, liveOnly, wakeKind },
    });
  }

  async function handleIncoming(frame) {
    let msg = null;
    let c = state.contacts.find((x) => x.routeId === frame.routeId);
    let xpOuter = null;
    try {
      const rawText = dec.decode(fromB64(frame.payloadBase64));
      const parsed = JSON.parse(rawText);
      if (parsed && parsed.xp === 1 && parsed.fromPub && parsed.ct) xpOuter = parsed;
    } catch {}

    if (xpOuter && state.handle) {
      const existingByPub = state.contacts.find((x) => x.peerPubB64 === xpOuter.fromPub);
      if (existingByPub) c = existingByPub;
      const shared = existingByPub
        ? fromB64(existingByPub.sharedKeyB64)
        : await deriveCrossSharedKey(state.handle.privJwk, state.handle.pubB64, xpOuter.fromPub);
      msg = await openJson(shared, xpOuter.ct);
      if (msg.type === 'xpair') {
        const peerRouteId = msg.routeId;
        if (!state.contacts.some((x) => x.routeId === peerRouteId)) {
          state.contacts.push({
            routeId: peerRouteId,
            myRouteId: state.handle.inboxRouteId,
            myReadCap: state.handle.inboxReadCap,
            readCapability: state.handle.inboxReadCap,
            writeCapability: state.handle.inboxWriteCap,
            peerRouteId,
            peerWriteCap: msg.writeCap,
            peerPubB64: xpOuter.fromPub,
            sharedKeyB64: b64(shared),
            xpair: true,
            alias: String(msg.name || 'New contact').slice(0, 48),
            peerName: '',
            peerPhoto: '',
            afterSeq: 0,
            messages: [],
          });
          if (shouldAdvanceCursor(frame) && frame.seq > (state.handle.afterSeq || 0)) state.handle.afterSeq = frame.seq;
          saveState();
          renderApp();
          toast('New contact added!');
          void notifyUser({ title: 'Seyru', body: 'New contact added', routeId: peerRouteId });
          const added = state.contacts.find((x) => x.routeId === peerRouteId);
          if (added) await sendEnvelope(added, {
            type: 'profile',
            displayName: state.profile.shareName ? state.profile.displayName : '',
            photoDataUri: state.profile.sharePhoto ? state.profile.photoDataUri : '',
          }).catch(() => undefined);
        }
        return;
      }
      if (frame.routeId === state.handle.inboxRouteId && shouldAdvanceCursor(frame) && frame.seq > (state.handle.afterSeq || 0)) {
        state.handle.afterSeq = frame.seq;
      }
    }

    if (!c) return;
    if (!msg) {
      if (shouldAdvanceCursor(frame) && frame.seq > (c.afterSeq || 0)) c.afterSeq = frame.seq;
      const shared = fromB64(c.sharedKeyB64);
      msg = await openJson(shared, frame.payloadBase64);
    }

    const msgId = msg.deliveryId || frame.deliveryId;
    if ((msg.type === 'text' || msg.type === 'blob') && msgId && rememberDeliveryId(msgId)) {
      return;
    }

    if (msg.type === 'text') {
      const textVal = String(msg.text || msg.body || '');
      c.messages = c.messages || [];
      c.messages.push({ id: msgId, out: false, kind: 'text', text: textVal, ts: Date.now() });
      if (activeRoute !== c.routeId) c.unread = (c.unread || 0) + 1;
      await sendEnvelope(c, { type: 'receipt', target: msgId }).catch(() => undefined);
      const alertTitle = state.notifyShowName ? (c.alias || 'Seyru') : 'Seyru';
      void notifyUser({ title: alertTitle, body: 'New message', routeId: c.routeId });
    } else if (msg.type === 'receipt') {
      const targetId = msg.target || msg.body;
      const m = (c.messages || []).find((x) => x.id === targetId);
      if (m && m.status !== 'failed') m.status = 'delivered';
    } else if (msg.type === 'viewed') {
      const targetId = msg.target || msg.body;
      const m = (c.messages || []).find((x) => x.id === targetId);
      if (m) m.opened = true;
    } else if (msg.type === 'retention') {
      const nextMode = normalizeRetention(msg.mode || msg.body);
      c.retention = nextMode;
      sweepContactMessages(c, false);
      toast(retentionLabel(nextMode));
    } else if (msg.type === 'profile') {
      let p = msg;
      if (typeof msg.body === 'string' && msg.body.startsWith('{')) {
        try { p = JSON.parse(msg.body); } catch {}
      }
      c.peerName = String(p.displayName || '').slice(0, 48);
      c.peerPhoto = String(p.photoDataUri || '');
    } else if (msg.type === 'blob') {
      await receiveEncryptedBlob(c, { ...msg, deliveryId: msgId });
      if (activeRoute !== c.routeId) c.unread = (c.unread || 0) + 1;
      const alertTitle = state.notifyShowName ? (c.alias || 'Seyru') : 'Seyru';
      void notifyUser({ title: alertTitle, body: msg.once ? 'View-once media' : 'New attachment', routeId: c.routeId });
    } else if (msg.type === 'call') {
      let cs = msg;
      if (typeof msg.body === 'string' && msg.body.startsWith('{')) {
        try { cs = { ...msg, ...JSON.parse(msg.body) }; } catch {}
      }
      await handleCallSignal(c, cs);
    }
    saveState();
    renderApp();
  }

  async function uploadEncryptedBlobForMessage(contact, fileOrBlob, msg) {
    const cek = crypto.getRandomValues(new Uint8Array(32));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const aes = await deriveAesKeyFromRaw(cek);
    msg.progressText = 'Encrypting…';
    if (activeRoute === contact.routeId) renderMessages(contact);
    const buf = new Uint8Array(await fileOrBlob.arrayBuffer());
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aes, buf));
    const blobBytes = new Uint8Array(12 + ct.length);
    blobBytes.set(iv, 0);
    blobBytes.set(ct, 12);
    const shaHex = hex(await sha256(blobBytes));
    const created = await api('/v1/blobs', {
      method: 'POST',
      bearer: contact.peerWriteCap,
      body: { routeId: contact.peerRouteId, sizeBytes: blobBytes.length, sha256Expected: shaHex },
    });
    const totalChunks = Math.ceil(blobBytes.length / CHUNK_BYTES);
    for (let offset = 0, idx = 0; offset < blobBytes.length; offset += CHUNK_BYTES, idx++) {
      msg.progressText = `Uploading ${Math.min(99, Math.round((idx / Math.max(1, totalChunks)) * 100))}%…`;
      if (activeRoute === contact.routeId) renderMessages(contact);
      const chunk = blobBytes.subarray(offset, Math.min(offset + CHUNK_BYTES, blobBytes.length));
      const res = await fetch(`${apiBase()}/v1/blobs/${created.blobId}/chunks/${idx}`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${created.uploadToken}` },
        body: chunk,
      });
      if (!res.ok) throw new Error('Chunk upload failed');
    }
    await api(`/v1/blobs/${created.blobId}/finalize`, { method: 'POST', bearer: created.uploadToken });
    await sendEnvelope(contact, {
      type: 'blob',
      blobId: created.blobId,
      downloadToken: created.downloadToken,
      deleteToken: created.deleteToken,
      cekB64: b64(cek),
      chunks: totalChunks,
      mime: msg.mime || 'application/octet-stream',
      name: String(msg.name || 'file').slice(0, 64),
      once: Boolean(msg.once),
    }, false, 'message', msg.id);
  }

  async function sendEncryptedBlob(contact, fileOrBlob, name, mime, once = false) {
    if (fileOrBlob.size > MAX_FILE_BYTES) {
      toast('File exceeds 8 MB limit.');
      return;
    }
    const msgId = randHex(16);
    const safeMime = mime || 'application/octet-stream';
    const safeName = String(name || 'file').slice(0, 64);
    // Always persist bytes in IndexedDB (even temporarily for view-once retry until send succeeds).
    await idbPutBlob(msgId, fileOrBlob, { mime: safeMime, name: safeName });
    const url = once ? '' : URL.createObjectURL(fileOrBlob);
    if (url) mediaObjectUrls.set(msgId, url);
    const msg = {
      id: msgId,
      out: true,
      kind: 'media',
      mime: safeMime,
      name: safeName,
      size: fileOrBlob.size,
      once: Boolean(once),
      opened: false,
      objectUrl: url,
      status: 'sending',
      progressText: 'Preparing…',
      ts: Date.now(),
    };
    contact.messages = contact.messages || [];
    contact.messages.push(msg);
    saveState();
    renderApp();
    try {
      await uploadEncryptedBlobForMessage(contact, fileOrBlob, msg);
      msg.status = 'sent';
      delete msg.progressText;
      if (once) await idbDeleteBlob(msgId);
    } catch {
      msg.status = 'failed';
      delete msg.progressText;
      toast('Upload failed — tap the message to retry.');
    }
    saveState();
    renderApp();
  }

  async function retryFailedMediaUpload(contact, msg) {
    const blob = await idbGetBlob(msg.id);
    if (!blob) {
      toast('File bytes are no longer available to retry.');
      return;
    }
    msg.status = 'sending';
    msg.progressText = 'Retrying…';
    saveState();
    renderApp();
    try {
      await uploadEncryptedBlobForMessage(contact, blob, msg);
      msg.status = 'sent';
      delete msg.progressText;
      if (msg.once) await idbDeleteBlob(msg.id);
    } catch {
      msg.status = 'failed';
      delete msg.progressText;
      toast('Retry failed. Check your connection.');
    }
    saveState();
    renderApp();
  }

  async function fetchBlobBytesWithRetry(meta) {
    let lastStatus = 0;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const parts = [];
        let total = 0;
        for (let i = 0; i < meta.chunks; i++) {
          const res = await fetch(`${apiBase()}/v1/blobs/${meta.blobId}/chunks/${i}`, {
            headers: { authorization: `Bearer ${meta.downloadToken}` },
          });
          if (!res.ok) {
            lastStatus = res.status;
            if (res.status === 404 || res.status === 410) {
              const err = new Error('blob_expired');
              err.status = res.status;
              throw err;
            }
            throw new Error(`HTTP ${res.status}`);
          }
          const arr = new Uint8Array(await res.arrayBuffer());
          parts.push(arr);
          total += arr.length;
        }
        const joined = new Uint8Array(total);
        let pos = 0;
        for (const p of parts) { joined.set(p, pos); pos += p.length; }
        return joined;
      } catch (err) {
        if (err && (err.status === 404 || err.status === 410)) throw err;
        if (attempt < 2) await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
        else throw new Error(lastStatus ? `HTTP ${lastStatus}` : 'download_failed');
      }
    }
    throw new Error('download_failed');
  }

  async function receiveEncryptedBlob(contact, msg) {
    const msgId = msg.deliveryId || randHex(16);
    const mime = msg.mime || 'application/octet-stream';
    const name = msg.name || 'file';
    const meta = {
      blobId: msg.blobId,
      downloadToken: msg.downloadToken,
      deleteToken: msg.deleteToken,
      cekB64: msg.cekB64,
      chunks: msg.chunks,
    };
    contact.messages = contact.messages || [];
    try {
      const joined = await fetchBlobBytesWithRetry(meta);
      const aes = await deriveAesKeyFromRaw(fromB64(msg.cekB64));
      const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: joined.subarray(0, 12) }, aes, joined.subarray(12));
      const blob = new Blob([pt], { type: mime });
      await idbPutBlob(msgId, blob, { mime, name });
      const url = URL.createObjectURL(blob);
      mediaObjectUrls.set(msgId, url);
      contact.messages.push({
        id: msgId,
        out: false,
        kind: 'media',
        mime,
        name,
        size: pt.byteLength,
        once: Boolean(msg.once),
        opened: false,
        objectUrl: msg.once ? '' : url,
        ts: Date.now(),
      });
      await sendEnvelope(contact, { type: 'receipt', target: msgId }).catch(() => undefined);
      await fetch(`${apiBase()}/v1/blobs/${msg.blobId}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${msg.deleteToken}` },
      }).catch(() => undefined);
    } catch (err) {
      if (err && (err.status === 404 || err.status === 410)) {
        contact.messages.push({
          id: msgId,
          out: false,
          kind: 'media',
          mime,
          name,
          once: Boolean(msg.once),
          unavailable: true,
          unavailableReason: 'Media expired before it could be downloaded',
          ts: Date.now(),
        });
      } else {
        contact.messages.push({
          id: msgId,
          out: false,
          kind: 'media',
          mime,
          name,
          once: Boolean(msg.once),
          pendingBlob: meta,
          ts: Date.now(),
        });
        toast('Could not download attachment — tap it to retry.');
      }
    }
  }

  async function retryPendingBlobDownload(contact, m) {
    if (!m.pendingBlob) return;
    const meta = m.pendingBlob;
    try {
      const joined = await fetchBlobBytesWithRetry(meta);
      const aes = await deriveAesKeyFromRaw(fromB64(meta.cekB64));
      const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: joined.subarray(0, 12) }, aes, joined.subarray(12));
      const mime = m.mime || 'application/octet-stream';
      const blob = new Blob([pt], { type: mime });
      await idbPutBlob(m.id, blob, { mime, name: m.name || 'file' });
      const url = URL.createObjectURL(blob);
      mediaObjectUrls.set(m.id, url);
      delete m.pendingBlob;
      m.size = pt.byteLength;
      m.objectUrl = m.once ? '' : url;
      await sendEnvelope(contact, { type: 'receipt', target: m.id }).catch(() => undefined);
      await fetch(`${apiBase()}/v1/blobs/${meta.blobId}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${meta.deleteToken}` },
      }).catch(() => undefined);
    } catch (err) {
      if (err && (err.status === 404 || err.status === 410)) {
        delete m.pendingBlob;
        m.unavailable = true;
        m.unavailableReason = 'Media expired before it could be downloaded';
      } else {
        toast('Download failed again — check your connection.');
      }
    }
    saveState();
    renderApp();
  }

  // ---- Independent Pairing (QR + SRY-XXXXX-XXXXX Seyru ID + full SEYRU2 link) ----
  function resetPairModal(msg = '') {
    clearInterval(pairTimer);
    pairSession = null;
    if ($('pair-status')) $('pair-status').textContent = msg;
    if ($('pair-input')) $('pair-input').value = '';
  }

  async function openPairModal() {
    resetPairModal();
    $('dlg-pair').showModal();
    try {
      const h = await ensurePermanentHandle();
      if (h) {
        $('pair-short-code').textContent = h.code;
        drawQr($('pair-qr'), `SEYRU3.${h.code}`);
      }
    } catch {
      $('pair-short-code').textContent = 'Offline';
      $('pair-status').textContent = 'Could not register your permanent ID. Check your connection.';
    }
  }

  async function addByPermanentId(rawOverride) {
    const raw = extractInviteInput(typeof rawOverride === 'string' ? rawOverride : $('pair-input').value);
    const withoutPrefix = raw.startsWith('SEYRU3.') ? raw.slice(7) : raw;
    const core = normalizeShortId(withoutPrefix);
    if (!core) {
      $('pair-status').textContent = 'Enter a valid Seyru ID (like SRY-7K4M9-P2X8Q).';
      return;
    }
    $('pair-status').textContent = 'Adding contact…';
    try {
      const h = await ensurePermanentHandle();
      if (h && core === h.core) {
        $('pair-status').textContent = 'That is your own Seyru ID.';
        return;
      }
      const codeDigestHex = await sha256Hex(`seyru-handle-v1|${core}`);
      const found = await api('/v1/handles/lookup', {
        method: 'POST',
        body: { codeDigestHex },
      });
      const handleKey = await sha256(`seyru-handle-key-v1|${core}`);
      const card = await openJson(handleKey, found.cardEnc);
      const myRoute = await createLocalRoute(state.mode || 'standard');
      const shared = await deriveCrossSharedKey(h.privJwk, h.pubB64, card.pubB64);
      const contact = {
        routeId: myRoute.routeId,
        readCapability: myRoute.readCapability,
        writeCapability: myRoute.writeCapability,
        peerRouteId: card.routeId,
        peerWriteCap: card.writeCap,
        peerPubB64: card.pubB64,
        sharedKeyB64: b64(shared),
        xpair: true,
        alias: 'New contact',
        peerName: '',
        peerPhoto: '',
        afterSeq: 0,
        messages: [],
      };
      const knockInner = {
        type: 'xpair',
        routeId: myRoute.routeId,
        writeCap: myRoute.writeCapability,
        pubB64: h.pubB64,
        name: state.profile.shareName && state.profile.displayName ? state.profile.displayName : 'New contact',
      };
      const knockWire = b64(enc.encode(JSON.stringify({ xp: 1, fromPub: h.pubB64, ct: await sealJson(shared, knockInner) })));
      await api('/v1/envelopes', {
        method: 'POST',
        bearer: card.writeCap,
        body: { routeId: card.routeId, deliveryId: randHex(16), payloadBase64: knockWire, liveOnly: false, wakeKind: 'message' },
      });
      state.contacts.push(contact);
      activeRoute = contact.routeId;
      saveState();
      $('dlg-pair').close();
      toast('Contact added!');
      connectMux();
      renderApp();
      await sendEnvelope(contact, {
        type: 'profile',
        displayName: state.profile.shareName ? state.profile.displayName : '',
        photoDataUri: state.profile.sharePhoto ? state.profile.photoDataUri : '',
      }).catch(() => undefined);
    } catch (err) {
      const m = err && err.message ? err.message : '';
      if (m.includes('404')) $('pair-status').textContent = 'Seyru ID not found. Double-check and try again.';
      else if (m.includes('429')) $('pair-status').textContent = 'Too many attempts. Wait a few seconds.';
      else $('pair-status').textContent = 'Could not add contact. Check your connection.';
    }
  }

  async function computeSafetyCode(inviteId, role, mine, peerSealed) {
    const ordered = role === 'creator' ? `${mine}|${peerSealed}` : `${peerSealed}|${mine}`;
    const h = (await sha256Hex(`seyru-pair-v2|${inviteId}|${ordered}`)).slice(0, 24).toUpperCase();
    return h.match(/.{1,4}/g).join(' ');
  }

  async function startCreateInvite() {
    $('pair-status').textContent = 'Creating secure invite…';
    try {
      const codeCore = normalizeShortId(newShortId());
      const derived = await deriveFromShortCode(codeCore);
      const route = await createLocalRoute(state.mode || 'standard');
      const ecdh = await generateP256Pair();
      const myBundle = { routeId: route.routeId, writeCap: route.writeCapability, pubB64: ecdh.pubB64, role: 'creator' };
      const sealed = await sealJson(derived.key, myBundle);
      const inv = await api('/v1/invites', {
        method: 'POST',
        bearer: route.readCapability,
        body: {
          routeId: route.routeId,
          inviteSecretDigestHex: derived.digest,
          shortCodeDigestHex: derived.codeDigest,
          creatorBundleEnc: sealed,
        },
      });
      const until = Date.parse(inv.expiresAtUtc);
      const ticket = ['SEYRU2', inv.inviteId, derived.secret, b64u(derived.key), state.mode || 'standard', until].join('.');
      pairSession = { role: 'creator', route, ecdh, derived, sealed, inviteId: inv.inviteId, ticket, until, done: false };
      $('pair-start').hidden = true;
      $('pair-waiting').hidden = false;
      $('btn-pair-cancel').hidden = false;
      $('pair-short-code').textContent = derived.code;
      drawQr($('pair-qr'), ticket);
      if ($('pair-timer')) $('pair-timer').textContent = `Valid for ${formatCountdown(until - Date.now())} — chat opens automatically when your friend adds you.`;
      pairTimer = setInterval(pollPair, 1500);
    } catch { resetPairModal('Could not create invite. Check your connection.'); }
  }

  async function finalizePair(ps) {
    if (!ps || ps.done) return;
    const shared = await deriveSharedKey(ps.ecdh.privJwk, ps.peerBundle.pubB64, ps.inviteId);
    state.contacts.push({
      routeId: ps.route.routeId,
      readCapability: ps.route.readCapability,
      writeCapability: ps.route.writeCapability,
      peerRouteId: ps.peerBundle.routeId,
      peerWriteCap: ps.peerBundle.writeCap,
      sharedKeyB64: b64(shared),
      alias: ps.alias || 'New contact',
      peerName: '',
      peerPhoto: '',
      afterSeq: 0,
      messages: [],
    });
    ps.done = true;
    clearInterval(pairTimer);
    activeRoute = ps.route.routeId;
    saveState();
    $('dlg-pair').close();
    toast('Contact added!');
    connectMux();
    renderApp();
    await broadcastProfile();
  }

  async function startRedeemInvite(rawOverride) {
    const raw = extractInviteInput(typeof rawOverride === 'string' ? rawOverride : $('pair-input').value);
    if (!raw) { $('pair-status').textContent = 'Enter a Seyru ID or SEYRU2 invite link.'; return; }
    $('pair-status').textContent = 'Adding contact…';
    try {
      let inviteId, key, secret, mode = state.mode || 'standard', until;
      const core = normalizeShortId(raw);
      const route = await createLocalRoute(mode);
      if (core) {
        const derived = await deriveFromShortCode(core);
        const found = await api('/v1/invites/lookup', {
          method: 'POST',
          bearer: route.readCapability,
          body: { routeId: route.routeId, codeDigestHex: derived.codeDigest },
        });
        inviteId = found.inviteId;
        until = Date.parse(found.expiresAtUtc);
        key = derived.key;
        secret = derived.secret;
      } else {
        const parts = raw.split('.');
        if (parts.length !== 6 || parts[0] !== 'SEYRU2') throw new Error('Invalid format');
        inviteId = parts[1];
        secret = parts[2];
        key = fromB64(parts[3]);
        mode = parts[4];
        until = Number(parts[5]);
      }
      const ecdh = await generateP256Pair();
      const myBundle = { routeId: route.routeId, writeCap: route.writeCapability, pubB64: ecdh.pubB64, role: 'redeemer' };
      const sealed = await sealJson(key, myBundle);
      const reply = await api('/v1/invites/redeem', {
        method: 'POST',
        bearer: route.readCapability,
        body: { inviteId, inviteSecret: secret, redeemerRouteId: route.routeId, redeemerBundleEnc: sealed },
      });
      const peerBundle = await openJson(key, reply.creatorBundleEnc);
      if (!peerBundle || !peerBundle.pubB64) throw new Error('Cross-platform code');
      const safety = await computeSafetyCode(inviteId, 'redeemer', sealed, reply.creatorBundleEnc);
      pairSession = {
        role: 'redeemer', route, ecdh, key, sealed, inviteId, until,
        peerSealed: reply.creatorBundleEnc, peerBundle, safety,
        alias: 'New contact', approved: true, done: false,
      };
      $('pair-start').hidden = true;
      $('pair-compare').hidden = false;
      $('btn-pair-cancel').hidden = false;
      const conf = await api(`/v1/invites/${inviteId}/confirm`, {
        method: 'POST',
        bearer: route.readCapability,
        body: { routeId: route.routeId },
      });
      if (conf.status === 'confirmed' && conf.creatorConfirmed && conf.redeemerConfirmed) {
        await finalizePair(pairSession);
        return;
      }
      pairTimer = setInterval(pollPair, 1500);
    } catch (err) {
      const m = err && err.message ? err.message : '';
      if (m.includes('404') || m.includes('410')) {
        resetPairModal('Seyru ID not found or expired. Ask your friend for a fresh 30-minute code.');
      } else if (m.includes('409')) {
        resetPairModal('That code was already used. Ask your friend for a new code.');
      } else if (m.includes('429')) {
        resetPairModal('Too many attempts. Wait 30 seconds and try again.');
      } else if (m.includes('Cross-platform') || err?.name === 'OperationError') {
        resetPairModal('This code came from the mobile app. Use web-to-web or mobile-to-mobile codes for now.');
      } else {
        resetPairModal('Could not add contact. Check the ID and try again.');
      }
    }
  }

  async function pollPair() {
    if (!pairSession || pairSession.done) return;
    const remaining = pairSession.until - Date.now();
    if (remaining <= 0) { resetPairModal('Invite expired.'); return; }
    if (pairSession.role === 'creator' && $('pair-timer')) {
      $('pair-timer').textContent = `Valid for ${formatCountdown(remaining)} — chat opens automatically when your friend adds you.`;
    }
    try {
      const st = await api(`/v1/invites/${pairSession.inviteId}/status`, {
        method: 'POST',
        bearer: pairSession.route.readCapability,
        body: { routeId: pairSession.route.routeId },
      });
      if (pairSession.role === 'creator' && (st.status === 'redeemed' || st.status === 'confirmed') && !pairSession.peerBundle) {
        const peerBundle = await openJson(pairSession.derived.key, st.redeemerBundleEnc);
        const safety = await computeSafetyCode(pairSession.inviteId, 'creator', pairSession.sealed, st.redeemerBundleEnc);
        pairSession.peerSealed = st.redeemerBundleEnc;
        pairSession.peerBundle = peerBundle;
        pairSession.safety = safety;
        pairSession.alias = 'New contact';
        pairSession.approved = true;
        $('pair-waiting').hidden = true;
        $('pair-compare').hidden = false;
        const conf = await api(`/v1/invites/${pairSession.inviteId}/confirm`, {
          method: 'POST',
          bearer: pairSession.route.readCapability,
          body: { routeId: pairSession.route.routeId },
        });
        if (conf.status === 'confirmed' && conf.creatorConfirmed && conf.redeemerConfirmed) {
          await finalizePair(pairSession);
          return;
        }
      }
      if (pairSession.approved && st.status === 'confirmed' && st.creatorConfirmed && st.redeemerConfirmed) {
        await finalizePair(pairSession);
      }
    } catch {}
  }

  async function confirmPair() {
    if (!pairSession) return;
    const alias = $('pair-alias').value.trim();
    if (!alias) { toast('Enter a name for this contact.'); return; }
    pairSession.alias = alias;
    pairSession.approved = true;
    await api(`/v1/invites/${pairSession.inviteId}/confirm`, {
      method: 'POST',
      bearer: pairSession.route.readCapability,
      body: { routeId: pairSession.route.routeId },
    });
    toast('Waiting for their approval…');
    await pollPair();
  }

  function drawQr(canvas, text) {
    const QRCtor = typeof QRCode === 'function' ? QRCode : (typeof window !== 'undefined' ? window.QRCode : null);
    if (!QRCtor || !canvas) return false;
    // QRErrorCorrectLevel in bundled qr.js: L=1, M=0, Q=3, H=2
    const qr = new QRCtor(0, 0);
    qr.addData(text);
    qr.make();
    const count = qr.getModuleCount();
    const quiet = 4;
    const scale = Math.max(3, Math.floor(240 / (count + quiet * 2)));
    const size = (count + quiet * 2) * scale;
    canvas.width = size;
    canvas.height = size;
    if (canvas.style) {
      canvas.style.width = '240px';
      canvas.style.height = '240px';
      canvas.style.imageRendering = 'pixelated';
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return false;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, size, size);
    ctx.fillStyle = '#071719';
    for (let r = 0; r < count; r++) {
      for (let c = 0; c < count; c++) {
        if (qr.isDark(r, c)) ctx.fillRect((c + quiet) * scale, (r + quiet) * scale, scale, scale);
      }
    }
    return true;
  }

  // ---- Profile sync ----
  async function broadcastProfile() {
    if (!state) return;
    const payload = {
      type: 'profile',
      displayName: state.profile.shareName ? state.profile.displayName : '',
      photoDataUri: state.profile.sharePhoto ? state.profile.photoDataUri : '',
    };
    for (const c of state.contacts) {
      await sendEnvelope(c, payload).catch(() => undefined);
    }
  }

  // ---- Real WebRTC Calling + Adaptive Quality ----
  function tuneSdp(sdp, stageKey) {
    const p = QUALITY_PROFILES[stageKey] || QUALITY_PROFILES.balanced_video;
    return sdp.split(/\r?\n/).map((line) => {
      if (line.startsWith('a=fmtp:') && line.includes('minptime=')) {
        const spIdx = line.indexOf(' ');
        const prefix = line.slice(0, spIdx);
        const kv = new Map();
        for (const part of line.slice(spIdx + 1).split(';')) {
          const eq = part.indexOf('=');
          if (eq > 0) kv.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
        }
        // Keep DTX OFF and natural 10/20ms Opus framing to eliminate robotic/chirping audio artifacts.
        kv.set('minptime', '10');
        kv.set('useinbandfec', '1');
        kv.set('usedtx', '0');
        kv.set('stereo', '0');
        kv.set('maxaveragebitrate', String(p.opus));
        return `${prefix} ${Array.from(kv.entries()).map(([k, v]) => `${k}=${v}`).join(';')}`;
      }
      if (line.startsWith('b=AS:') && !p.audioOnly) return `b=AS:${Math.round(p.bps / 1000)}`;
      return line;
    }).join('\r\n');
  }

  async function applyQuality(stageKey) {
    if (!callState || !callState.pc) return;
    const key = stageKey === 'auto' ? (callState.video ? 'balanced_video' : 'low_audio') : stageKey;
    const p = QUALITY_PROFILES[key] || QUALITY_PROFILES.balanced_video;
    for (const sender of callState.pc.getSenders()) {
      if (!sender.track) continue;
      if (sender.track.kind === 'video') {
        sender.track.enabled = callState.camOn && !p.audioOnly;
        const params = sender.getParameters();
        if (params.encodings && params.encodings[0]) {
          params.encodings[0].maxBitrate = p.bps;
          params.encodings[0].maxFramerate = p.fps;
          await sender.setParameters(params).catch(() => undefined);
        }
      }
    }
    $('call-state').textContent = `Connected · ${p.label}`;
  }

  async function startCall(video) {
    const c = state.contacts.find((x) => x.routeId === activeRoute);
    if (!c) return;
    const routes = getCallRoutes(c);
    if (!routes) {
      toast('Could not start call. Re-open chat and try again.');
      return;
    }
    try {
      const created = await api('/v1/calls', {
        method: 'POST',
        bearer: routes.myReadCap,
        body: { callerRouteId: routes.myRouteId, calleeRouteId: routes.peerRouteId },
      });
      callState = { pc: null, stream: null, contact: c, routes, callId: created.callId, video, camOn: video, muted: false, pendingIce: [] };
      await sendEnvelope(c, { type: 'call', action: 'invite', callId: created.callId, video }, true, 'call');
      $('call-peer').textContent = c.alias;
      $('call-state').textContent = 'Calling…';
      $('btn-call-accept').hidden = true;
      $('btn-call-mute').textContent = 'Mute';
      $('btn-call-cam').textContent = video ? 'Camera off' : 'Camera on';
      if ($('call-audio-stage')) $('call-audio-stage').hidden = video;
      if ($('call-avatar')) renderAvatar($('call-avatar'), c.alias, c.peerPhoto);
      $('local-video').hidden = !video;
      $('dlg-call').showModal();
    } catch (err) {
      const msg = err && err.message ? err.message : '';
      if (msg.includes('409')) toast('Peer is offline right now — try again when they are online.');
      else toast('Could not start call. Check your connection and try again.');
      endCall(false);
    }
  }

  async function openCallPeerConnection(c, callId, video) {
    const routes = (callState && callState.routes) || getCallRoutes(c);
    if (!routes) throw new Error('Missing call routes');
    const turn = await api('/v1/turn', {
      method: 'POST',
      bearer: routes.myReadCap,
      body: { routeId: routes.myRouteId, callId },
    });
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
      },
      video: video ? { width: { ideal: 640 }, height: { ideal: 360 } } : false,
    });
    const turnCred = extractTurnCredential(turn);
    const iceServer = turnCred
      ? { urls: turn.uris, username: turn.username, credential: turnCred }
      : { urls: turn.uris };
    const pc = new RTCPeerConnection({
      iceServers: [iceServer],
      iceTransportPolicy: state.mode === 'standard' ? 'all' : 'relay',
    });
    callState.pc = pc;
    callState.stream = stream;
    callState.routes = routes;
    stream.getTracks().forEach((t) => pc.addTrack(t, stream));
    const localEl = $('local-video');
    localEl.muted = true;
    localEl.volume = 0;
    localEl.srcObject = stream;
    pc.ontrack = (ev) => {
      if (ev.streams && ev.streams[0]) {
        const remoteEl = $('remote-video');
        remoteEl.volume = 1;
        remoteEl.srcObject = ev.streams[0];
        remoteEl.play?.().catch(() => undefined);
      }
    };
    pc.onicecandidate = (ev) => {
      if (ev.candidate) sendEnvelope(c, { type: 'call', action: 'ice', callId, candidate: ev.candidate }, true, 'call').catch(() => undefined);
    };
    pc.onconnectionstatechange = () => {
      if (!callState || callState.pc !== pc) return;
      if (pc.connectionState === 'connected') $('call-state').textContent = 'Connected · Encrypted';
      else if (pc.connectionState === 'disconnected') $('call-state').textContent = 'Reconnecting…';
      else if (pc.connectionState === 'failed') {
        toast('Call connection lost.');
        endCall(true);
      }
    };
    return pc;
  }

  async function flushPendingIce(pc) {
    if (!callState || !callState.pendingIce?.length || !pc.remoteDescription) return;
    const queued = callState.pendingIce.splice(0);
    for (const cand of queued) {
      await pc.addIceCandidate(cand).catch(() => undefined);
    }
  }

  async function handleCallSignal(c, msg) {
    if (msg.action === 'invite') {
      if (callState) return;
      const routes = getCallRoutes(c);
      callState = { contact: c, routes, callId: msg.callId, video: Boolean(msg.video), camOn: Boolean(msg.video), muted: false, pendingIce: [] };
      $('call-peer').textContent = `${c.alias} (${msg.video ? 'Video' : 'Voice'} call)`;
      $('call-state').textContent = 'Incoming call…';
      $('btn-call-accept').hidden = false;
      $('btn-call-mute').textContent = 'Mute';
      $('btn-call-cam').textContent = msg.video ? 'Camera off' : 'Camera on';
      if ($('call-audio-stage')) $('call-audio-stage').hidden = Boolean(msg.video);
      if ($('call-avatar')) renderAvatar($('call-avatar'), c.alias, c.peerPhoto);
      $('local-video').hidden = !msg.video;
      $('dlg-call').showModal();
      const alertTitle = state.notifyShowName ? (c.alias || 'Seyru') : 'Seyru';
      void notifyUser({ title: alertTitle, body: msg.video ? 'Incoming video call' : 'Incoming voice call', routeId: c.routeId, isCall: true, force: true });
    } else if (msg.action === 'accepted' && callState && !callState.pc) {
      try {
        const pc = await openCallPeerConnection(c, callState.callId, callState.video);
        const offer = await pc.createOffer();
        offer.sdp = tuneSdp(offer.sdp, $('call-quality').value === 'auto' ? (callState.video ? 'balanced_video' : 'low_audio') : $('call-quality').value);
        await pc.setLocalDescription(offer);
        await sendEnvelope(c, { type: 'call', action: 'offer', callId: callState.callId, video: callState.video, sdp: offer.sdp }, true, 'call');
        $('call-state').textContent = 'Connecting encrypted media…';
      } catch (err) {
        const name = err && err.name ? err.name : '';
        toast(name === 'NotAllowedError' ? 'Allow microphone/camera permission to place calls.' : 'Could not connect call media.');
        endCall(true);
      }
    } else if (msg.action === 'offer' && callState) {
      try {
        const pc = callState.pc || await openCallPeerConnection(c, callState.callId, callState.video);
        await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
        await flushPendingIce(pc);
        const answer = await pc.createAnswer();
        answer.sdp = tuneSdp(answer.sdp, $('call-quality').value === 'auto' ? (callState.video ? 'balanced_video' : 'low_audio') : $('call-quality').value);
        await pc.setLocalDescription(answer);
        await sendEnvelope(c, { type: 'call', action: 'answer', callId: callState.callId, sdp: answer.sdp }, true, 'call');
        await applyQuality($('call-quality').value);
      } catch {
        toast('Could not answer call media.');
        endCall(true);
      }
    } else if (msg.action === 'answer' && callState?.pc) {
      await callState.pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
      await flushPendingIce(callState.pc);
      await applyQuality($('call-quality').value);
    } else if (msg.action === 'ice' && callState && msg.candidate) {
      if (callState.pc && callState.pc.remoteDescription) {
        await callState.pc.addIceCandidate(msg.candidate).catch(() => undefined);
      } else {
        callState.pendingIce = callState.pendingIce || [];
        callState.pendingIce.push(msg.candidate);
      }
    } else if (msg.action === 'end') {
      endCall(false);
      toast('Call ended');
    }
  }

  async function acceptCall() {
    if (!callState) return;
    const { contact: c, callId, video } = callState;
    const routes = callState.routes || getCallRoutes(c);
    if (!routes) { toast('Could not accept call.'); endCall(true); return; }
    try {
      await api(`/v1/calls/${callId}/accept`, { method: 'POST', bearer: routes.myReadCap, body: { routeId: routes.myRouteId } });
      await openCallPeerConnection(c, callId, video);
      $('btn-call-accept').hidden = true;
      $('call-state').textContent = 'Connecting encrypted media…';
      await sendEnvelope(c, { type: 'call', action: 'accepted', callId }, true, 'call');
    } catch (err) {
      const name = err && err.name ? err.name : '';
      toast(name === 'NotAllowedError' ? 'Allow microphone/camera permission to answer calls.' : 'Could not accept call.');
      endCall(true);
    }
  }

  function endCall(notify = true) {
    if (!callState) return;
    const routes = callState.routes || getCallRoutes(callState.contact);
    if (notify && callState.contact && callState.callId) {
      sendEnvelope(callState.contact, { type: 'call', action: 'end', callId: callState.callId }, true, 'call').catch(() => undefined);
      if (routes) {
        api(`/v1/calls/${callState.callId}/end`, { method: 'POST', bearer: routes.myReadCap, body: { routeId: routes.myRouteId } }).catch(() => undefined);
      }
    }
    callState.pc?.close();
    callState.stream?.getTracks().forEach((t) => t.stop());
    $('local-video').srcObject = null;
    $('remote-video').srcObject = null;
    callState = null;
    if (document.fullscreenElement) { document.exitFullscreen?.().catch(() => undefined); }
    if ($('dlg-call').open) $('dlg-call').close();
  }

  // ---- Wire DOM events ----
  function wire() {
    document.querySelectorAll('[data-close]').forEach((btn) => {
      btn.onclick = () => {
        const id = btn.getAttribute('data-close');
        if (id === 'dlg-pair') resetPairModal();
        $(id).close();
      };
    });

    $('btn-create-id').onclick = () => {
      state = {
        mode: 'standard',
        seqFixV2: true,
        notificationsEnabled: true,
        notifyShowName: false,
        profile: { displayName: '', photoDataUri: '', shareName: true, sharePhoto: true },
        contacts: [],
      };
      saveState();
      renderApp();
      updateNotifyButton();
      void ensurePermanentHandle().catch(() => undefined);
      connectMux();
    };

    if ($('btn-notify')) {
      $('btn-notify').onclick = () => { void requestNotifyPermission(); };
    }
    if ($('btn-lightbox-close')) {
      $('btn-lightbox-close').onclick = () => { void closeLightbox(); };
    }
    if ($('btn-lightbox-delete')) {
      $('btn-lightbox-delete').onclick = async () => {
        const cur = activeLightbox;
        if (!cur || !cur.contact || !cur.message) return;
        await closeLightbox();
        await deleteMessage(cur.contact, cur.message);
        toast('Media deleted');
      };
    }
    if ($('dlg-media')) {
      $('dlg-media').addEventListener('cancel', (e) => { e.preventDefault(); void closeLightbox(); });
      $('dlg-media').addEventListener('click', (e) => {
        if (e.target === $('dlg-media') || e.target === $('lightbox-stage')) {
          void closeLightbox();
        }
      });
    }

    $('btn-add-contact').onclick = () => { void openPairModal(); };
    $('btn-pair-redeem').onclick = () => { void addByPermanentId(); };
    $('btn-pair-qr-file').onclick = () => $('pair-qr-file').click();
    $('pair-qr-file').onchange = async () => {
      const file = $('pair-qr-file').files?.[0];
      $('pair-qr-file').value = '';
      if (!file) return;
      if (typeof BarcodeDetector === 'undefined') {
        $('pair-status').textContent = 'QR photo scanning is unavailable in this browser — paste the Seyru ID instead.';
        return;
      }
      try {
        const bmp = await createImageBitmap(file);
        const det = new BarcodeDetector({ formats: ['qr_code'] });
        const codes = await det.detect(bmp);
        bmp.close?.();
        const found = codes.find((c) => c.rawValue && (c.rawValue.includes('SEYRU3.') || c.rawValue.includes('SRY-')));
        if (!found) {
          $('pair-status').textContent = 'No Seyru QR code found in that image.';
          return;
        }
        await addByPermanentId(found.rawValue);
      } catch {
        $('pair-status').textContent = 'Could not read QR photo — paste the Seyru ID instead.';
      }
    };
    $('btn-copy-id').onclick = () => navigator.clipboard?.writeText($('pair-short-code').textContent).then(() => toast('Seyru ID copied'));
    $('btn-back-list').onclick = () => {
      if (activeRoute && state) {
        const prev = state.contacts.find((x) => x.routeId === activeRoute);
        if (prev && sweepContactMessages(prev, true)) saveState();
      }
      activeRoute = null;
      renderApp();
    };
    if ($('chat-retention')) {
      $('chat-retention').onchange = async () => {
        const c = state?.contacts.find((x) => x.routeId === activeRoute);
        if (!c) return;
        const nextMode = normalizeRetention($('chat-retention').value);
        c.retention = nextMode;
        sweepContactMessages(c, false);
        saveState();
        renderMessages(c);
        toast(retentionLabel(nextMode));
        await sendEnvelope(c, { type: 'retention', mode: nextMode }).catch(() => undefined);
      };
    }
    if ($('btn-call-fullscreen')) {
      $('btn-call-fullscreen').onclick = () => {
        const el = $('dlg-call');
        if (!el) return;
        if (document.fullscreenElement) document.exitFullscreen?.().catch(() => undefined);
        else el.requestFullscreen?.().catch(() => undefined);
      };
    }

    let previewThumbUrl = '';
    const clearAttachPreview = () => {
      pendingFile = null;
      if (previewThumbUrl) { try { URL.revokeObjectURL(previewThumbUrl); } catch {} previewThumbUrl = ''; }
      if ($('attach-thumb')) { $('attach-thumb').hidden = true; $('attach-thumb').removeAttribute('src'); }
      $('attach-preview').hidden = true;
    };
    $('btn-send').onclick = async () => {
      const c = state?.contacts.find((x) => x.routeId === activeRoute);
      if (!c) return;
      if (pendingFile) {
        const { file, once } = pendingFile;
        clearAttachPreview();
        await sendEncryptedBlob(c, file, file.name, file.type, once);
        return;
      }
      const text = $('msg-input').value.trim();
      if (!text) return;
      $('msg-input').value = '';
      // Dismiss mobile keyboard after sending so user sees full chat immediately
      $('msg-input').blur();
      const msgObj = { type: 'text', text };
      const local = { id: '', out: true, kind: 'text', text, status: 'sending', ts: Date.now() };
      c.messages = c.messages || [];
      c.messages.push(local);
      renderMessages(c);
      try {
        const deliveryId = randHex(16);
        local.id = deliveryId;
        await sendEnvelope(c, msgObj, state.mode === 'maximum', 'message', deliveryId);
        local.status = 'sent';
      } catch { local.status = 'failed'; }
      saveState();
      renderApp();
    };

    $('msg-input').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('btn-send').click(); } };
    $('btn-attach').onclick = () => $('file-input').click();
    $('file-input').onchange = () => {
      const file = $('file-input').files?.[0];
      if (!file) return;
      if (file.size > MAX_FILE_BYTES) {
        toast('File exceeds 8 MB limit.');
        $('file-input').value = '';
        return;
      }
      clearAttachPreview();
      pendingFile = { file, once: false };
      $('attach-label').textContent = file.name;
      if ($('attach-sub')) $('attach-sub').textContent = `${formatFileSize(file.size)} · Ready to send`;
      const thumb = $('attach-thumb');
      if (thumb && file.type && file.type.startsWith('image/')) {
        previewThumbUrl = URL.createObjectURL(file);
        thumb.src = previewThumbUrl;
        thumb.hidden = false;
      }
      $('attach-once').checked = false;
      $('attach-preview').hidden = false;
      $('file-input').value = '';
    };
    $('attach-once').onchange = () => { if (pendingFile) pendingFile.once = $('attach-once').checked; };
    $('attach-cancel').onclick = clearAttachPreview;

    $('btn-mic').onclick = async () => {
      const c = state?.contacts.find((x) => x.routeId === activeRoute);
      if (!c) return;
      if (recorder && recorder.state === 'recording') {
        recorder.stop();
        $('btn-mic').textContent = 'Mic';
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        recChunks = [];
        const mimePrefs = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'];
        const chosenMime = (typeof MediaRecorder.isTypeSupported === 'function')
          ? (mimePrefs.find((t) => MediaRecorder.isTypeSupported(t)) || '')
          : '';
        const mr = chosenMime ? new MediaRecorder(stream, { mimeType: chosenMime }) : new MediaRecorder(stream);
        recorder = mr;
        mr.ondataavailable = (e) => { if (e.data.size) recChunks.push(e.data); };
        mr.onstop = async () => {
          stream.getTracks().forEach((t) => t.stop());
          const realMime = mr.mimeType || chosenMime || 'audio/webm';
          const ext = realMime.includes('mp4') ? 'm4a' : 'webm';
          const blob = new Blob(recChunks, { type: realMime });
          await sendEncryptedBlob(c, blob, `voice-${Date.now()}.${ext}`, realMime, false);
        };
        mr.start();
        $('btn-mic').textContent = 'Stop';
        toast('Recording voice note…');
      } catch { toast('Allow microphone access to record voice notes.'); }
    };

    $('btn-delete-chat').onclick = async () => {
      if (!activeRoute || !state) return;
      const target = state.contacts.find((x) => x.routeId === activeRoute);
      if (target && Array.isArray(target.messages)) {
        for (const m of target.messages) {
          if (m.kind === 'media' && m.id) await idbDeleteBlob(m.id);
        }
      }
      state.contacts = state.contacts.filter((x) => x.routeId !== activeRoute);
      activeRoute = null;
      saveState();
      renderApp();
      connectMux();
      toast('Conversation deleted');
    };

    $('btn-settings').onclick = () => {
      if (!state) return;
      $('profile-name-input').value = state.profile.displayName || '';
      $('toggle-share-name').checked = state.profile.shareName !== false;
      $('toggle-share-photo').checked = state.profile.sharePhoto !== false;
      if ($('toggle-notifications')) {
        $('toggle-notifications').checked = state.notificationsEnabled !== false && (typeof Notification !== 'undefined' ? Notification.permission === 'granted' : false);
      }
      if ($('toggle-notify-name')) {
        $('toggle-notify-name').checked = Boolean(state.notifyShowName);
      }
      renderAvatar($('my-avatar-preview'), state.profile.displayName || 'You', state.profile.photoDataUri);
      $('dlg-profile').showModal();
    };
    if ($('toggle-notifications')) {
      $('toggle-notifications').onchange = async () => {
        if ($('toggle-notifications').checked) {
          const ok = await requestNotifyPermission();
          $('toggle-notifications').checked = ok;
        } else if (state) {
          state.notificationsEnabled = false;
          saveState();
        }
      };
    }
    $('btn-profile-photo').onclick = () => $('profile-photo-input').click();
    $('profile-photo-input').onchange = () => {
      const file = $('profile-photo-input').files?.[0];
      if (!file || !state) return;
      const img = new Image();
      img.onload = () => {
        const c = document.createElement('canvas');
        const side = Math.min(img.width, img.height);
        c.width = 256;
        c.height = 256;
        c.getContext('2d').drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, 256, 256);
        state.profile.photoDataUri = c.toDataURL('image/jpeg', 0.78);
        renderAvatar($('my-avatar-preview'), state.profile.displayName || 'You', state.profile.photoDataUri);
        URL.revokeObjectURL(img.src);
      };
      img.src = URL.createObjectURL(file);
    };
    $('btn-profile-photo-clear').onclick = () => {
      if (!state) return;
      state.profile.photoDataUri = '';
      renderAvatar($('my-avatar-preview'), state.profile.displayName || 'You', '');
    };
    $('btn-profile-save').onclick = async () => {
      if (!state) return;
      state.profile.displayName = $('profile-name-input').value.trim().slice(0, 48);
      state.profile.shareName = $('toggle-share-name').checked;
      state.profile.sharePhoto = $('toggle-share-photo').checked;
      if ($('toggle-notify-name')) state.notifyShowName = $('toggle-notify-name').checked;
      state.mode = $('mode-select').value;
      saveState();
      renderApp();
      await broadcastProfile();
      $('dlg-profile').close();
      toast('Profile saved & synced');
    };
    $('btn-erase-all').onclick = async () => {
      if (state?.handle?.inboxRouteId && state.handle.inboxReadCap && state.handle.ownerSecret) {
        const codeDigestHex = await sha256Hex(`seyru-handle-v1|${state.handle.core}`);
        await api('/v1/handles', {
          method: 'DELETE',
          bearer: state.handle.inboxReadCap,
          body: { routeId: state.handle.inboxRouteId, codeDigestHex, ownerSecret: state.handle.ownerSecret },
        }).catch(() => undefined);
      }
      await idbClearAllBlobs();
      localStorage.removeItem(STORE_KEY);
      state = null;
      activeRoute = null;
      if (mux) { try { mux.close(); } catch {} }
      $('dlg-profile').close();
      renderApp();
      updateNotifyButton();
      toast('Local identity & Seyru ID erased');
    };

    $('btn-call-audio').onclick = () => startCall(false);
    $('btn-call-video').onclick = () => startCall(true);
    $('btn-call-accept').onclick = acceptCall;
    $('btn-call-end').onclick = () => endCall(true);
    $('btn-call-mute').onclick = () => {
      if (!callState?.stream) return;
      callState.muted = !callState.muted;
      callState.stream.getAudioTracks().forEach((t) => { t.enabled = !callState.muted; });
      $('btn-call-mute').textContent = callState.muted ? 'Unmute' : 'Mute';
    };
    $('btn-call-cam').onclick = () => {
      if (!callState?.stream) return;
      callState.camOn = !callState.camOn;
      callState.stream.getVideoTracks().forEach((t) => { t.enabled = callState.camOn; });
      $('btn-call-cam').textContent = callState.camOn ? 'Camera off' : 'Camera on';
      if ($('call-audio-stage')) $('call-audio-stage').hidden = callState.camOn;
      $('local-video').hidden = !callState.camOn;
    };
    $('call-quality').onchange = () => applyQuality($('call-quality').value);

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      installEvent = e;
      $('install').hidden = false;
    });
    $('install').onclick = async () => {
      if (!installEvent) return;
      installEvent.prompt();
      installEvent = null;
      $('install').hidden = true;
    };
    // Lifecycle hooks: drop socket cleanly on pagehide so server immediately queues offline SQLite + push,
    // and reconnect immediately when returning online or foregrounding.
    window.addEventListener('pagehide', () => {
      if (state) sweepAllContacts(true);
      clearTimeout(muxTimer);
      clearInterval(muxHeartbeat);
      if (mux) {
        const ws = mux;
        mux = null;
        try { ws.close(1000, 'pagehide'); } catch {}
      }
    });
    window.addEventListener('online', () => {
      if (state) {
        muxRetry = 0;
        connectMux();
      }
    });
    document.addEventListener('visibilitychange', () => {
      if (!state) return;
      if (document.visibilityState === 'hidden') {
        sweepAllContacts(true);
        return;
      }
      if (document.visibilityState === 'visible') {
        if (sweepAllContacts(false)) renderApp();
        if (!mux || mux.readyState !== 1) {
          muxRetry = 0;
          connectMux();
        } else {
          muxReqId += 1;
          try { mux.send(JSON.stringify({ type: 'ping', id: `vis-${muxReqId}` })); } catch { connectMux(); }
        }
      }
    });
    if (navigator.serviceWorker) {
      navigator.serviceWorker.addEventListener('message', (ev) => {
        if (ev.data && ev.data.type === 'open_chat' && ev.data.routeId && state) {
          openChat(ev.data.routeId);
        }
      });
    }
  }

  // Expose minimal pure helpers for automated testing
  if (typeof globalThis !== 'undefined') {
    globalThis.__seyruWeb = {
      normalizeShortId,
      deriveFromShortCode,
      deriveCrossSharedKey,
      generateP256Pair,
      buildMuxHello,
      buildMuxSubscribe,
      buildMuxAck,
      shouldAdvanceCursor,
      extractTurnCredential,
      getCallRoutes,
      decodeStoredMediaRecord,
      formatFileSize,
      normalizeRetention,
      filterExpiredMessages,
      sealJson,
      openJson,
      tuneSdp,
      newShortId,
      drawQr,
    };
  }

  function setupViewportKeyboardSync() {
    if (typeof window === 'undefined') return;
    let baselineHeight = window.innerHeight || 0;
    const applyViewport = () => {
      const vv = window.visualViewport;
      const vvh = Math.round(vv ? vv.height : window.innerHeight);
      if (vvh <= 0) return;
      if (!document.activeElement || document.activeElement.tagName !== 'INPUT') {
        if (vvh > baselineHeight) baselineHeight = vvh;
      }
      if (baselineHeight <= 0) baselineHeight = window.innerHeight || vvh;
      const kbOpen = (baselineHeight - vvh) > 120;
      document.documentElement.style.setProperty('--vvh', `${vvh}px`);
      document.body.classList.toggle('kb-open', kbOpen);
      if (kbOpen) {
        try { window.scrollTo(0, 0); } catch {}
        const box = $('messages');
        if (box) box.scrollTop = box.scrollHeight;
      }
    };
    applyViewport();
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', applyViewport);
      window.visualViewport.addEventListener('scroll', () => {
        if (document.body.classList.contains('kb-open')) {
          try { window.scrollTo(0, 0); } catch {}
        }
      });
    }
    window.addEventListener('resize', applyViewport);
  }

  function boot() {
    state = loadState();
    requestPersistentStorage();
    if (state) sweepAllContacts(true);
    wire();
    setupViewportKeyboardSync();
    const qsChat = new URLSearchParams(location.search || '').get('chat');
    if (qsChat && state?.contacts?.some((x) => x.routeId === qsChat)) {
      activeRoute = qsChat;
    }
    renderApp();
    updateNotifyButton();
    setInterval(() => {
      if (state && sweepAllContacts(false)) renderApp();
    }, 30_000);
    if (state) {
      void ensurePermanentHandle().catch(() => undefined);
      connectMux();
    }
  }

  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => undefined);
  }
  if (typeof document !== 'undefined' && document.readyState !== 'loading') {
    boot();
  } else if (typeof document !== 'undefined') {
    document.addEventListener('DOMContentLoaded', boot);
  }
})();
