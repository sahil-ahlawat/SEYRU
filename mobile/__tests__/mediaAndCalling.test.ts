import {
  MAX_ATTACHMENT_BYTES,
  validateMediaDescriptor,
} from '../src/crypto/mediaValidation';
import {
  buildWebRTCConfig,
  filterIceCandidateForRelay,
} from '../src/calls/relayPolicy';
import { SeyruGatewayClient } from '../src/api/gatewayClient';
import {
  ALLOWED_TURN_URIS,
  validateApiBaseUrl,
  validateApiRequestUrl,
  validateTurnUri,
} from '../src/api/endpointPolicy';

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

    const tooBig = validateMediaDescriptor({
      kind: 'video',
      mimeType: 'video/mp4',
      byteLength: MAX_ATTACHMENT_BYTES + 1,
      durationSeconds: 15,
      magicBytesHex: '0000001866747970',
    });
    expect(tooBig.ok).toBe(false);

    const polyglot = validateMediaDescriptor({
      kind: 'photo',
      mimeType: 'image/png',
      byteLength: 2048,
      width: 100,
      height: 100,
      magicBytesHex: '3c7363726970743e',
    });
    expect(polyglot.ok).toBe(false);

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

describe('Strict OCI endpoint allowlist & relay-only WebRTC checks (S04/T06)', () => {
  test('enforces relay-only ICE and filters TURN URIs strictly to coturn.varjiis.com', () => {
    const cfg = buildWebRTCConfig([
      {
        urls: [
          ...ALLOWED_TURN_URIS,
          'turn:evil.example.com:3478?transport=udp',
          'stun:stun.l.google.com:19302',
        ],
        username: 'u',
        credential: 'p',
      },
    ]);
    expect(cfg.iceTransportPolicy).toBe('relay');
    expect(cfg.iceServers[0]?.urls).toEqual([...ALLOWED_TURN_URIS]);

    expect(validateTurnUri('turns:coturn.varjiis.com:5349?transport=tcp')).toBe(true);
    expect(validateTurnUri('turn:coturn.varjiis.com:3478?transport=tcp')).toBe(true);
    expect(validateTurnUri('stun:coturn.varjiis.com:3478')).toBe(false);
    expect(validateTurnUri('turns:coturn.varjiis.com.attacker.test:5349?transport=tcp')).toBe(false);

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

  test('enforces exact seyruu-api.varjiis.com origin and rejects lookalikes, userinfo, ports, cleartext, and bad paths', () => {
    expect(() => new SeyruGatewayClient('https://seyruu-api.varjiis.com')).not.toThrow();
    expect(() => validateApiBaseUrl('https://seyruu-api.varjiis.com:443')).not.toThrow();
    expect(() => validateApiRequestUrl('https://seyruu-api.varjiis.com', '/v1/envelopes')).not.toThrow();

    // Reject single-u typo / wrong host / suffix tricks / userinfo / raw IP / non-443 / cleartext / punycode
    expect(() => new SeyruGatewayClient('https://seyru-api.varjiis.com')).toThrow();
    expect(() => new SeyruGatewayClient('https://seyruu-api.varjiis.com.evil.com')).toThrow();
    expect(() => new SeyruGatewayClient('https://user:pass@seyruu-api.varjiis.com')).toThrow();
    expect(() => new SeyruGatewayClient('https://203.0.113.10')).toThrow();
    expect(() => new SeyruGatewayClient('https://seyruu-api.varjiis.com:8443')).toThrow();
    expect(() => new SeyruGatewayClient('http://seyruu-api.varjiis.com')).toThrow();
    expect(() => new SeyruGatewayClient('https://xn--seyruu-api.varjiis.com')).toThrow();
    expect(() => validateApiRequestUrl('https://seyruu-api.varjiis.com', '/admin/v1/metrics')).toThrow();
    expect(() => validateApiRequestUrl('https://seyruu-api.varjiis.com', '/v1/../admin')).toThrow();
  });
});
