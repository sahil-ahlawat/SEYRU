/**
 * Typed HTTP client wrapper corresponding to server/openapi.yaml (B01).
 * Never transmits secrets in URL query parameters.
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
  constructor(private readonly baseUrl: string) {
    if (!baseUrl.startsWith('https://') && !baseUrl.startsWith('http://127.0.0.1') && !baseUrl.startsWith('http://10.0.2.2')) {
      throw new Error('Gateway URL must use HTTPS in non-local environments.');
    }
  }

  async createRoute(ownerPubKey: string, mode: 'standard' | 'high' | 'maximum'): Promise<RouteBootstrapResponse> {
    const res = await fetch(`${this.baseUrl}/v1/routes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ownerPubKey, mode }),
    });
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
    const res = await fetch(`${this.baseUrl}/v1/envelopes`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${writeCapability}`,
      },
      body: JSON.stringify({ routeId, deliveryId, payloadBase64, liveOnly }),
    });
    if (!res.ok) {
      throw new Error(`Envelope post failed (${res.status})`);
    }
    return (await res.json()) as EnvelopeReceipt;
  }
}
