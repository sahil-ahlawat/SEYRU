import { SeyruMuxClient, type MuxSocketLike } from '../src/api/muxClient';
import {
  ADAPTIVE_VIDEO_PROFILE,
  DIRECT_P2P_RELEASE_FLAG_DEFAULT,
  buildWebRTCConfig,
  evaluateModeNegotiation,
  resolveCallTransportPolicy,
  resolveStrictestMode,
  selectVideoBitrateProfile,
  tuneCallSDP,
} from '../src/calls/relayPolicy';
import {
  StandardDirectDataChannelController,
  type DataChannelLike,
  type DirectPeerContext,
} from '../src/calls/directPeerDataChannel';
import { ALLOWED_TURN_URIS, validateApiRequestUrl } from '../src/api/endpointPolicy';
import { en } from '../src/i18n/en';

class MockWebSocket implements MuxSocketLike {
  readyState = 0;
  sent: string[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;

  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  emitServer(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code = 1000, reason = ''): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

describe('Multiplexed foreground WebSocket client (/v1/mux)', () => {
  test('connects once across 130 routes, batches 64-route subscribes, and isolates revoked channels', () => {
    const sockets: MockWebSocket[] = [];
    const delivered: string[] = [];
    const revoked: string[] = [];
    const connStates: string[] = [];

    const client = new SeyruMuxClient(
      'wss://seyruu-api.varjiis.com/v1/mux',
      {
        onConnectivityChanged: (s) => connStates.push(s),
        onEnvelope: (e) => delivered.push(`${e.routeId}:${e.deliveryId}`),
        onRouteClosed: (rid, reason) => revoked.push(`${rid}:${reason}`),
      },
      () => {
        const ws = new MockWebSocket();
        sockets.push(ws);
        return ws;
      },
    );

    const subs = Array.from({ length: 130 }, (_, i) => ({
      routeId: `route-${i}`,
      readCapability: `cap-${i}`,
      afterSeq: 0,
      liveActive: false,
    }));

    client.connect(subs);
    expect(sockets.length).toBe(1);
    const ws = sockets[0];
    if (!ws) {
      throw new Error('expected mock socket');
    }
    ws.open();

    expect(JSON.parse(ws.sent[0] ?? '{}')).toEqual({ type: 'hello', version: 1 });
    ws.emitServer({ type: 'hello_ok', version: 1, pingIntervalMs: 25000 });
    // 130 subs split into batches of 64, 64, 2
    expect(ws.sent.length).toBe(4);
    expect(JSON.parse(ws.sent[1] ?? '{}').subscriptions.length).toBe(64);
    expect(JSON.parse(ws.sent[2] ?? '{}').subscriptions.length).toBe(64);
    expect(JSON.parse(ws.sent[3] ?? '{}').subscriptions.length).toBe(2);

    ws.emitServer({
      type: 'subscribe_result',
      results: [
        { routeId: 'route-0', ok: true, channel: 'c1', mode: 'high' },
        { routeId: 'route-1', ok: true, channel: 'c2', mode: 'high' },
      ],
    });
    ws.emitServer({
      type: 'envelope',
      channel: 'c2',
      seq: 7,
      deliveryId: 'd-7',
      payloadBase64: 'YWJj',
      createdAtUtc: '2026-12-18T00:00:00Z',
      expiresAtUtc: '2026-12-19T00:00:00Z',
    });
    ws.emitServer({ type: 'channel_closed', channel: 'c1', reason: 'revoked' });

    expect(delivered).toEqual(['route-1:d-7']);
    expect(revoked).toEqual(['route-0:revoked']);
    expect(connStates).toContain('online');

    client.disconnect();
    expect(ws.readyState).toBe(3);
  });

  test('validates /v1/mux endpoint allowlist cleanly', () => {
    expect(validateApiRequestUrl('wss://seyruu-api.varjiis.com', '/v1/mux')).toBe(
      'wss://seyruu-api.varjiis.com/v1/mux',
    );
  });
});

describe('WebRTC calling optimization & optional Standard direct P2P gate', () => {
  test('retains relay-only default and adaptive 360p / Opus DTX bounds', () => {
    expect(DIRECT_P2P_RELEASE_FLAG_DEFAULT).toBe(false);
    const defaultPolicy = resolveCallTransportPolicy({
      releaseFlagEnabled: DIRECT_P2P_RELEASE_FLAG_DEFAULT,
      callerMode: 'standard',
      peerMode: 'standard',
      callerConsented: true,
      peerConsented: true,
      ipWarningAcknowledged: true,
    });
    expect(defaultPolicy.iceTransportPolicy).toBe('relay');
    expect(defaultPolicy.allowDirectCandidates).toBe(false);

    // High/Maximum always force relay termination and disallow direct P2P
    const maxPolicy = resolveCallTransportPolicy({
      releaseFlagEnabled: true,
      callerMode: 'standard',
      peerMode: 'maximum',
      callerConsented: true,
      peerConsented: true,
      ipWarningAcknowledged: true,
    });
    expect(maxPolicy.iceTransportPolicy).toBe('relay');
    expect(maxPolicy.mustTerminateForRelayRestart).toBe(true);

    // Direct P2P allowed only when flag enabled + both Standard + dual active consent + IP warning
    const consentedStd = resolveCallTransportPolicy({
      releaseFlagEnabled: true,
      callerMode: 'standard',
      peerMode: 'standard',
      callerConsented: true,
      peerConsented: true,
      ipWarningAcknowledged: true,
    });
    expect(consentedStd.iceTransportPolicy).toBe('all');
    expect(consentedStd.ipExposureWarningRequired).toBe(true);

    const cfg = buildWebRTCConfig([
      { urls: [...ALLOWED_TURN_URIS], username: 'u', credential: 'p' },
    ]);
    expect(cfg.iceTransportPolicy).toBe('relay');

    expect(ADAPTIVE_VIDEO_PROFILE.height).toBe(360);
    expect(selectVideoBitrateProfile(400_000)).toMatchObject({
      audioOnlyFallback: false,
      width: 640,
      height: 360,
      targetVideoBps: 400_000,
    });
    expect(selectVideoBitrateProfile(120_000).audioOnlyFallback).toBe(true);

    const rawSdp = [
      'v=0',
      'm=audio 9 UDP/TLS/RTP/SAVPF 111',
      'c=IN IP4 0.0.0.0',
      'a=fmtp:111 minptime=10;useinbandfec=1',
      'm=video 9 UDP/TLS/RTP/SAVPF 96',
      'c=IN IP4 0.0.0.0',
      'a=candidate:1 1 udp 2122260223 192.168.1.10 5000 typ host',
      'a=candidate:2 1 udp 41885439 198.51.100.9 59000 typ relay raddr 203.0.113.5',
    ].join('\r\n');
    const tuned = tuneCallSDP(rawSdp, true);
    expect(tuned).toContain('usedtx=1');
    expect(tuned).toContain('maxaveragebitrate=32000');
    expect(tuned).toContain('b=AS:600');
    expect(tuned).not.toContain('typ host');
    expect(tuned).toContain('typ relay');
  });

  test('enforces privacy mode strictness matrix, anti-downgrade, and Standard-only P2P DataChannel rules', () => {
    expect(resolveStrictestMode('standard', 'standard')).toBe('standard');
    expect(resolveStrictestMode('standard', 'high')).toBe('high');
    expect(resolveStrictestMode('high', 'standard')).toBe('high');
    expect(resolveStrictestMode('standard', 'maximum')).toBe('maximum');
    expect(resolveStrictestMode('high', 'maximum')).toBe('maximum');

    expect(evaluateModeNegotiation('maximum', 'standard', 'standard', true, false)).toMatchObject({
      accepted: false,
      effectiveMode: 'maximum',
      mustTerminateDirectConnections: true,
      mustPurgePersistentOutbox: true,
      reason: 'downgrade_rejected',
    });

    expect(evaluateModeNegotiation('high', 'standard', 'standard', false, true)).toMatchObject({
      accepted: false,
      reason: 'unauthenticated_mode_negotiation',
    });

    expect(evaluateModeNegotiation('standard', 'standard', 'high', true)).toMatchObject({
      accepted: true,
      effectiveMode: 'high',
      mustTerminateDirectConnections: true,
      mustPurgePersistentOutbox: false,
    });

    let closedCount = 0;
    const sentFrames: string[] = [];
    const mockChannel: DataChannelLike = {
      readyState: 'open',
      send: (d) => sentFrames.push(d),
      close: () => {
        closedCount += 1;
        mockChannel.readyState = 'closed';
      },
    };
    const baseCtx: DirectPeerContext = {
      routeId: 'r-p2p',
      effectiveMode: 'standard',
      localMode: 'standard',
      peerMode: 'standard',
      contactVerified: true,
      localConsent: true,
      peerConsent: true,
      ipWarningAcknowledged: true,
      expectedPeerIdentityFingerprint: 'fp-peer-1',
      observedDtlsPeerIdentityFingerprint: 'fp-peer-1',
    };

    const ctrl = new StandardDirectDataChannelController(10_000);
    // Rejects mismatched DTLS identity binding
    expect(
      StandardDirectDataChannelController.canAttemptDirect({
        ...baseCtx,
        observedDtlsPeerIdentityFingerprint: 'fp-wrong',
      }),
    ).toEqual({ allowed: false, reason: 'dtls_identity_mismatch' });

    expect(ctrl.attachChannel('r-p2p', mockChannel, baseCtx, 1_000)).toBe(true);
    expect(ctrl.sendEncryptedEnvelope(baseCtx, 'd-1', 'Y2lwaGVy', 1_100)).toEqual({ sentDirect: true });
    expect(sentFrames.length).toBe(1);

    // Oversized frame triggers relay fallback
    const huge = 'A'.repeat(70 * 1024);
    expect(ctrl.sendEncryptedEnvelope(baseCtx, 'd-huge', huge, 1_200)).toMatchObject({
      sentDirect: false,
      fallbackPath: 'ws_memory_relay',
      reason: 'frame_too_large',
    });

    // Upgrading to High immediately closes active DataChannel
    ctrl.enforceModeChange('r-p2p', 'high');
    expect(closedCount).toBe(1);
    expect(ctrl.activeChannelCount()).toBe(0);

    // Verify required user-facing copy literals remain intact
    expect(en.settings.directConnectionLabel).toBe('Direct device connection');
    expect(en.settings.directConnectionDesc).toContain('the other participant may discover your IP address');
    expect(en.settings.highPrivacyLabel).toBe('High Privacy');
    expect(en.settings.maximumPrivacyLabel).toBe('Maximum Privacy');
    expect(en.settings.batteryWarningTitle).toBe('Live-only session window');
    expect(en.chat.liveOnlyOffline).toBe('Both participants must be online in Maximum Privacy.');
    expect(en.chat.statusDeliveryUncertain).toBe('Delivery uncertain');
    expect(en.settings.pushDesc).toContain('New message');
  });
});
