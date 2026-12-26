import { validateApiBaseUrl, validateApiRequestUrl } from './endpointPolicy';

/**
 * Typed HTTP client wrapper corresponding to server/openapi.yaml (B01).
 * Strictly enforces first-party endpoint allowlist, origin preservation, and bearer headers.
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
  liveOnly?: boolean;
  liveRelay?: boolean;
  deliveryState?: 'awaiting_ack' | 'queued';
  expiresAtUtc: string;
}

export interface InviteCreateResponse {
  inviteId: string;
  expiresAtUtc: string;
}

export interface InviteRedeemResponse {
  inviteId: string;
  creatorRouteId: string;
  creatorBundleEnc: string;
  status: string;
}

export interface InviteConfirmResponse {
  inviteId: string;
  status: string;
  creatorConfirmed: boolean;
  redeemerConfirmed: boolean;
  redeemerRouteId: string;
  redeemerBundleEnc: string;
}

export interface TurnCredentialsResponse {
  uris: string[];
  username: string;
  password?: string;
  credential?: string;
  ttlSeconds: number;
}

export class SeyruGatewayClient {
  private readonly validatedBase: string;
  private readonly validatedWsBase: string;

  constructor(baseUrl: string, private readonly allowLocalTest = false) {
    const parsed = validateApiBaseUrl(baseUrl, allowLocalTest);
    this.validatedBase = `${parsed.protocol}//${parsed.host}`;
    const wsProto = parsed.protocol === 'https:' || parsed.protocol === 'wss:' ? 'wss:' : 'ws:';
    this.validatedWsBase = `${wsProto}//${parsed.host}`;
  }

  getMuxSocketUrl(): string {
    return validateApiRequestUrl(this.validatedWsBase, '/v1/mux', this.allowLocalTest);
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
    return this.requestJson<RouteBootstrapResponse>('/v1/routes', {
      method: 'POST',
      body: { ownerPubKey, mode, attestation },
    });
  }

  async createInvite(
    readCapability: string,
    routeId: string,
    inviteSecretDigestHex: string,
    creatorBundleEnc: string,
    shortCodeDigestHex?: string,
  ): Promise<InviteCreateResponse> {
    return this.requestJson<InviteCreateResponse>('/v1/invites', {
      method: 'POST',
      bearer: readCapability,
      body: {
        routeId,
        inviteSecretDigestHex,
        creatorBundleEnc,
        ...(shortCodeDigestHex ? { shortCodeDigestHex } : {}),
      },
    });
  }

  async lookupInviteByCode(
    readCapability: string,
    routeId: string,
    codeDigestHex: string,
  ): Promise<InviteCreateResponse> {
    return this.requestJson<InviteCreateResponse>('/v1/invites/lookup', {
      method: 'POST',
      bearer: readCapability,
      body: { routeId, codeDigestHex },
    });
  }

  async upsertHandle(
    readCapability: string,
    routeId: string,
    codeDigestHex: string,
    ownerDigestHex: string,
    cardEnc: string,
  ): Promise<{ registered: boolean; createdAtUtc: string }> {
    return this.requestJson('/v1/handles', {
      method: 'POST',
      bearer: readCapability,
      body: { routeId, codeDigestHex, ownerDigestHex, cardEnc },
    });
  }

  async lookupHandle(codeDigestHex: string): Promise<{ cardEnc: string; createdAtUtc: string }> {
    return this.requestJson('/v1/handles/lookup', {
      method: 'POST',
      body: { codeDigestHex },
    });
  }

  async deleteHandle(
    readCapability: string,
    routeId: string,
    codeDigestHex: string,
    ownerSecret: string,
  ): Promise<{ deleted: boolean }> {
    return this.requestJson('/v1/handles', {
      method: 'DELETE',
      bearer: readCapability,
      body: { routeId, codeDigestHex, ownerSecret },
    });
  }

  async redeemInvite(
    readCapability: string,
    inviteId: string,
    inviteSecret: string,
    redeemerRouteId: string,
    redeemerBundleEnc: string,
  ): Promise<InviteRedeemResponse> {
    return this.requestJson<InviteRedeemResponse>('/v1/invites/redeem', {
      method: 'POST',
      bearer: readCapability,
      body: { inviteId, inviteSecret, redeemerRouteId, redeemerBundleEnc },
    });
  }

  checkInvite(read: string, invite: string, routeId: string): Promise<InviteConfirmResponse> {
    return this.requestJson<InviteConfirmResponse>(`/v1/invites/${invite}/status`, {
      method: 'POST', bearer: read, body: {routeId},
    });
  }

  cancelInvite(read: string, invite: string, routeId: string): Promise<{cancelled:boolean}> {
    return this.requestJson<{cancelled:boolean}>(`/v1/invites/${invite}/cancel`, {
      method: 'POST', bearer: read, body: {routeId},
    });
  }

  async confirmInvite(
    readCapability: string,
    inviteId: string,
    routeId: string,
  ): Promise<InviteConfirmResponse> {
    return this.requestJson<InviteConfirmResponse>(`/v1/invites/${inviteId}/confirm`, {
      method: 'POST',
      bearer: readCapability,
      body: { routeId },
    });
  }

  async postEnvelope(
    writeCapability: string,
    routeId: string,
    deliveryId: string,
    payloadBase64: string,
    liveOnly = false,
    wakeKind: 'message' | 'call' = 'message',
    ttlSeconds?: number,
  ): Promise<EnvelopeReceipt> {
    return this.requestJson<EnvelopeReceipt>('/v1/envelopes', {
      method: 'POST',
      bearer: writeCapability,
      body: { routeId, deliveryId, payloadBase64, liveOnly, wakeKind, ttlSeconds },
    });
  }

  async ackEnvelopes(
    readCapability: string,
    routeId: string,
    deliveryIds: string[],
  ): Promise<{ acknowledged: number }> {
    return this.requestJson<{ acknowledged: number }>('/v1/acks', {
      method: 'POST',
      bearer: readCapability,
      body: { routeId, deliveryIds },
    });
  }

  async upsertPush(
    pushCapability: string,
    routeId: string,
    platform: 'apns' | 'fcm',
    tokenOpaque: string,
    pushEnabled: boolean,
  ): Promise<{ updated: boolean }> {
    return this.requestJson<{ updated: boolean }>('/v1/push', {
      method: 'PUT',
      bearer: pushCapability,
      body: { routeId, platform, tokenOpaque, pushEnabled },
    });
  }

  async createCall(
    capability: string,
    callerRouteId: string,
    calleeRouteId: string,
  ): Promise<{ callId: string; status: string; expiresAtUtc: string }> {
    return this.requestJson('/v1/calls', {
      method: 'POST',
      bearer: capability,
      body: { callerRouteId, calleeRouteId },
    });
  }

  async acceptCall(
    readCapability: string,
    callId: string,
    routeId: string,
  ): Promise<{ callId: string; status: string; expiresAtUtc: string }> {
    return this.requestJson(`/v1/calls/${callId}/accept`, {
      method: 'POST',
      bearer: readCapability,
      body: { routeId },
    });
  }

  async endCall(capability: string, callId: string, routeId: string): Promise<{ ended: boolean }> {
    return this.requestJson(`/v1/calls/${callId}/end`, {
      method: 'POST',
      bearer: capability,
      body: { routeId },
    });
  }

  async issueTurn(
    capability: string,
    routeId: string,
    callId: string,
  ): Promise<TurnCredentialsResponse> {
    return this.requestJson<TurnCredentialsResponse>('/v1/turn', {
      method: 'POST',
      bearer: capability,
      body: { routeId, callId },
    });
  }

  private async requestJson<T>(
    path: string,
    opts: { method: string; bearer?: string; body?: unknown },
  ): Promise<T> {
    const url = validateApiRequestUrl(this.validatedBase, path, this.allowLocalTest);
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (opts.bearer) {
      headers.authorization = `Bearer ${opts.bearer}`;
    }
    const res = await fetch(url, {
      method: opts.method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    assertOriginPreserved(res, url);
    if (!res.ok) {
      throw new Error(`Request ${opts.method} ${path} failed (${res.status})`);
    }
    return (await res.json()) as T;
  }
}

function assertOriginPreserved(res: Response, expectedUrl: string): void {
  if (res.url && res.url !== expectedUrl) {
    throw new Error('Unexpected HTTP redirect rejected.');
  }
}
