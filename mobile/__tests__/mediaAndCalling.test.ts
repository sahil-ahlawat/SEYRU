import {
  MAX_ATTACHMENT_BYTES,
  validateMediaDescriptor,
} from '../src/crypto/mediaValidation';
import {
  buildWebRTCConfig,
  filterIceCandidateForRelay,
} from '../src/calls/relayPolicy';
import { SeyruGatewayClient } from '../src/api/gatewayClient';

describe('Media validation & polyglot defense (P06/S04/T05)', () => {
  test('accepts bounded valid JPEG and rejects oversized or polyglot media', () => {
    expect(
      validateMediaDescriptor({
        kind: 'photo',
        mimeType: 'image/jpeg',
        byteLength: 1024 * 500,
        width: 1920,
        height: 1080,
        magicBytesHex: 'ffd8ffe000104a46',
      }),
    ).toEqual({ ok: true });

    // Oversized > 25 MiB rejected
    const tooBig = validateMediaDescriptor({
      kind: 'video',
      mimeType: 'video/mp4',
      byteLength: MAX_ATTACHMENT_BYTES + 1,
      durationSeconds: 15,
      magicBytesHex: '0000001866747970',
    });
    expect(tooBig.ok).toBe(false);

    // Polyglot / mismatched magic bytes rejected
    const polyglot = validateMediaDescriptor({
      kind: 'photo',
      mimeType: 'image/png',
      byteLength: 2048,
      width: 100,
      height: 100,
      magicBytesHex: '3c7363726970743e', // "<script>"
    });
    expect(polyglot.ok).toBe(false);

    // >60s voice note rejected
    const tooLong = validateMediaDescriptor({
      kind: 'voice',
      mimeType: 'audio/ogg',
      byteLength: 40_000,
      durationSeconds: 61,
      magicBytesHex: '4f6767530002',
    });
    expect(tooLong.ok).toBe(false);
  });
});

describe('WebRTC relay-only & TLS gateway checks (S04/B01/T06)', () => {
  test('enforces relay-only ICE in maximum mode and strips host/srflx candidates', () => {
    const maxCfg = buildWebRTCConfig('maximum', false, true, [
      { urls: ['turns:turn.example.invalid:5349'], username: 'u', credential: 'p' },
    ]);
    expect(maxCfg.iceTransportPolicy).toBe('relay');

    expect(
      filterIceCandidateForRelay(
        'candidate:1 1 udp 2122260223 192.168.1.42 54321 typ host',
        true,
      ),
    ).toBeNull();
    expect(
      filterIceCandidateForRelay(
        'candidate:2 1 udp 1686052607 203.0.113.5 54322 typ srflx raddr 192.168.1.42',
        true,
      ),
    ).toBeNull();
    expect(
      filterIceCandidateForRelay(
        'candidate:3 1 udp 41885439 198.51.100.9 59000 typ relay raddr 203.0.113.5',
        true,
      ),
    ).toContain('typ relay');
  });

  test('rejects cleartext non-local gateway URLs', () => {
    expect(() => new SeyruGatewayClient('http://relay.example.com')).toThrow();
    expect(() => new SeyruGatewayClient('https://relay.example.com')).not.toThrow();
  });
});
