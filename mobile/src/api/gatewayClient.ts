import { validateApiBaseUrl, validateApiRequestUrl } from './endpointPolicy';

/**
 * Typed HTTP client wrapper corresponding to server/openapi.yaml (B01).
 * Strictly enforces first-party endpoint allowlist, redirects: 'error', and bearer headers.
 */
export interface RouteBootstrapResponse {
  routeId: string;
  writeCapability: string;
  readCapability: string;
  pushCapability: string;
  expiresAtUtc: string;
  quotaBytes: number;
}

export interface EnvelopeReceipt {
  routeId: string;
  deliveryId: string;
  seq: number;
  deduped: boolean;
  expiresAtUtc: string;
}

export class SeyruGatewayClient {
  private readonly validatedBase: string;

  constructor(baseUrl: string, private readonly allowLocalTest = false) {
    const parsed = validateApiBaseUrl(baseUrl, allowLocalTest);
    this.validatedBase = `${parsed.protocol}//${parsed.host}`;
  }

  async createRoute(
    ownerPubKey: string,
    mode: 'standard' | 'high' | 'maximum',
    attestation?: {
      platform: 'android_play_integrity' | 'ios_app_attest';
      appId: string;
      nonce: string;
      keyId?: string;
      token: string;
      popSignature: string;
    },
  ): Promise<RouteBootstrapResponse> {
    const url = validateApiRequestUrl(this.validatedBase, '/v1/routes', this.allowLocalTest);
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ownerPubKey, mode, attestation }),
    });
    assertOriginPreserved(res, url);
    if (!res.ok) {
      throw new Error(`Route creation failed (${res.status})`);
    }
    return (await res.json()) as RouteBootstrapResponse;
  }

  async postEnvelope(
    writeCapability: string,
    routeId: string,
    deliveryId: string,
    payloadBase64: string,
    liveOnly = false,
  ): Promise<EnvelopeReceipt> {
    const url = validateApiRequestUrl(this.validatedBase, '/v1/envelopes', this.allowLocalTest);
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${writeCapability}`,
      },
      body: JSON.stringify({ routeId, deliveryId, payloadBase64, liveOnly }),
    });
    assertOriginPreserved(res, url);
    if (!res.ok) {
      throw new Error(`Envelope post failed (${res.status})`);
    }
    return (await res.json()) as EnvelopeReceipt;
  }
}

function assertOriginPreserved(res: Response, expectedUrl: string): void {
  if (res.url && res.url !== expectedUrl) {
    throw new Error('Unexpected HTTP redirect rejected.');
  }
}
