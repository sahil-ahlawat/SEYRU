/**
 * Strict first-party endpoint & TURN URI allowlist (Seyru-OCI-Agent).
 * Rejects userinfo, non-ASCII lookalikes, suffix tricks, raw IPs, unexpected ports,
 * cleartext in release, redirects, and undocumented paths.
 */

export const PRODUCTION_API_HOST = 'seyruu-api.varjiis.com';
export const PRODUCTION_TURN_HOST = 'coturn.varjiis.com';

export const ALLOWED_TURN_URIS = [
  'turns:coturn.varjiis.com:5349?transport=tcp',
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

export function validateApiBaseUrl(rawUrl: string, allowLocalTest = false): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Malformed API endpoint URL.');
  }

  if (parsed.username !== '' || parsed.password !== '' || rawUrl.includes('@')) {
    throw new Error('Userinfo credentials are forbidden in endpoint URLs.');
  }

  const hostLower = parsed.hostname.toLowerCase();
  if (!isAsciiHostname(hostLower)) {
    throw new Error('Non-ASCII or punycode hostnames are rejected.');
  }

  const isLocalHost = hostLower === '127.0.0.1' || hostLower === '10.0.2.2' || hostLower === 'localhost';
  if (allowLocalTest && isLocalHost) {
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
      throw new Error('Unsupported scheme for local test endpoint.');
    }
    return parsed;
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'wss:') {
    throw new Error('Cleartext schemes are forbidden outside local tests.');
  }

  if (hostLower !== PRODUCTION_API_HOST) {
    throw new Error(`Untrusted API host rejected: ${hostLower}`);
  }

  if (parsed.port !== '' && parsed.port !== '443') {
    throw new Error(`Non-443 API port rejected: ${parsed.port}`);
  }

  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new Error('Base endpoint URL must not embed custom path prefixes.');
  }

  return parsed;
}

export function validateApiRequestUrl(baseUrl: string, path: string, allowLocalTest = false): string {
  const base = validateApiBaseUrl(baseUrl, allowLocalTest);
  if (!path.startsWith('/') || path.includes('..') || path.includes('@')) {
    throw new Error('Invalid API request path.');
  }
  const full = new URL(path, `${base.protocol}//${base.host}`);
  if (full.hostname.toLowerCase() !== base.hostname.toLowerCase() || full.port !== base.port) {
    throw new Error('Request URL escaped validated origin.');
  }
  if (!isPermittedApiPath(full.pathname)) {
    throw new Error(`Disallowed API path: ${full.pathname}`);
  }
  return full.toString();
}

export function validateTurnUri(uri: string): boolean {
  return (ALLOWED_TURN_URIS as readonly string[]).includes(uri);
}
