/**
 * Strict first-party endpoint & TURN URI allowlist (Seyru-OCI-Agent).
 * Rejects userinfo, non-ASCII lookalikes, suffix tricks, raw IPs, unexpected ports,
 * cleartext in release, redirects, and undocumented paths.
 */

export const PRODUCTION_API_HOST = 'seyruu-api.varjiis.com';
export const PRODUCTION_TURN_HOST = 'coturn.varjiis.com';

export const ALLOWED_TURN_URIS = [
  'turns:coturn.varjiis.com:443?transport=tcp',
  'turn:coturn.varjiis.com:3478?transport=udp',
  'turn:coturn.varjiis.com:3478?transport=tcp',
] as const;

const ALLOWED_API_PATH_PREFIXES = [
  '/healthz',
  '/readyz',
  '/v1/attestation/challenge',
  '/v1/routes',
  '/v1/challenges',
  '/v1/invites',
  '/v1/envelopes',
  '/v1/mux',
  '/v1/web-link',
  '/v1/stream',
  '/v1/acks',
  '/v1/blobs',
  '/v1/push',
  '/v1/calls',
  '/v1/turn',
  '/v1/reports',
] as const;

export function isAsciiHostname(host: string): boolean {
  if (host.length === 0 || host.length > 253) {
    return false;
  }
  for (let i = 0; i < host.length; i++) {
    const c = host.charCodeAt(i);
    const ok =
      (c >= 97 && c <= 122) || // a-z
      (c >= 48 && c <= 57) || // 0-9
      c === 45 || // -
      c === 46; // .
    if (!ok) {
      return false;
    }
  }
  return !host.includes('xn--');
}

export function isPermittedApiPath(pathname: string): boolean {
  return ALLOWED_API_PATH_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

// RN 0.76 throws on URL.username and other browser URL getters at startup.
// Accept only a bare ASCII origin and construct requests from validated parts.
export function validateApiBaseUrl(rawUrl: string, allowLocalTest = false) {
  const match = /^(https?:|wss?:)\/\/([a-zA-Z0-9.-]+)(?::([1-9][0-9]{0,4}))?\/?$/.exec(rawUrl);
  if (!match || !match[1] || !match[2] || match[0] !== rawUrl || Number(match[3]) > 65535) {
    throw new Error('Malformed API endpoint URL.');
  }
  const protocol = match[1];
  const hostname = match[2].toLowerCase();
  const port = match[3] || '';
  const local = allowLocalTest && ['127.0.0.1', '10.0.2.2', 'localhost'].includes(hostname);
  const secure = protocol === 'https:' || protocol === 'wss:';
  if (!local && (!secure || hostname !== PRODUCTION_API_HOST || (port && port !== '443'))) {
    throw new Error('Untrusted API origin.');
  }
  const host = port && port !== (secure ? '443' : '80') ? hostname + ':' + port : hostname;
  return { protocol, host, hostname, port };
}

export function validateApiRequestUrl(baseUrl: string, path: string, allowLocalTest = false): string {
  const base = validateApiBaseUrl(baseUrl, allowLocalTest);
  if (!/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(path) || !isPermittedApiPath(path)) {
    throw new Error('Invalid API request path.');
  }
  return base.protocol + '//' + base.host + path;
}

export function validateTurnUri(uri: string): boolean {
  return (ALLOWED_TURN_URIS as readonly string[]).includes(uri);
}
