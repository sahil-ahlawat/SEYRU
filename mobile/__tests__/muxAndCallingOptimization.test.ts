import { SeyruMuxClient, type MuxSocketLike } from '../src/api/muxClient';
import {
  ADAPTIVE_VIDEO_PROFILE,
  DIRECT_P2P_RELEASE_FLAG_DEFAULT,
  buildWebRTCConfig,
  resolveCallTransportPolicy,
  selectVideoBitrateProfile,
  tuneCallSDP,
} from '../src/calls/relayPolicy';
import { ALLOWED_TURN_URIS, validateApiRequestUrl } from '../src/api/endpointPolicy';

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
});
