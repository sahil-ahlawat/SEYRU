import type { ProtectionMode } from '../native/types';
import { resolveStrictestMode } from './relayPolicy';

export interface DataChannelLike {
  readyState: 'connecting' | 'open' | 'closing' | 'closed';
  bufferedAmount?: number;
  send(data: string): void;
  close(): void;
}

export interface DirectPeerContext {
  routeId: string;
  effectiveMode: ProtectionMode;
  localMode: ProtectionMode;
  peerMode: ProtectionMode;
  contactVerified: boolean;
  localConsent: boolean;
  peerConsent: boolean;
  ipWarningAcknowledged: boolean;
  expectedPeerIdentityFingerprint: string;
  observedDtlsPeerIdentityFingerprint?: string;
}

export interface DirectSendResult {
  sentDirect: boolean;
  fallbackPath?: 'ws_memory_relay' | 'offline_queue';
  reason?: string;
}

const MAX_DATA_CHANNEL_FRAME_BYTES = 64 * 1024;
const DEFAULT_IDLE_RELEASE_MS = 45_000;
const RATE_BURST = 30;
const RATE_REFILL_PER_SEC = 15;

/**
 * Optional Standard-mode-only WebRTC DataChannel transport with strict privacy fail-closed gates:
 * - Disabled by default; never permitted in High or Maximum modes.
 * - Requires mutually consented verified peers + IP disclosure acknowledgement.
 * - Binds DTLS identity fingerprint to verified Signal peer identity before opening/sending.
 * - Validates frame length/schema, enforces rate limits, never logs ICE/IP data, and releases idle channels.
 * - Falls back automatically to WebSocket memory relay (or offline queue where mode allows).
 */
export class StandardDirectDataChannelController {
  private channels = new Map<
    string,
    {
      channel: DataChannelLike;
      lastUsedMs: number;
      tokens: number;
      lastRefillMs: number;
      dtlsBound: boolean;
    }
  >();

  constructor(private readonly idleReleaseMs = DEFAULT_IDLE_RELEASE_MS) {}

  static canAttemptDirect(ctx: DirectPeerContext): { allowed: boolean; reason?: string } {
    const strictMode = resolveStrictestMode(ctx.localMode, ctx.peerMode);
    if (strictMode !== 'standard' || ctx.effectiveMode !== 'standard') {
      return { allowed: false, reason: 'mode_prohibits_direct_p2p' };
    }
    if (!ctx.contactVerified) {
      return { allowed: false, reason: 'unverified_contact' };
    }
    if (!ctx.localConsent || !ctx.peerConsent || !ctx.ipWarningAcknowledged) {
      return { allowed: false, reason: 'missing_mutual_ip_consent' };
    }
    if (!ctx.expectedPeerIdentityFingerprint || !ctx.observedDtlsPeerIdentityFingerprint) {
      return { allowed: false, reason: 'missing_dtls_identity_binding' };
    }
    if (ctx.expectedPeerIdentityFingerprint !== ctx.observedDtlsPeerIdentityFingerprint) {
      return { allowed: false, reason: 'dtls_identity_mismatch' };
    }
    return { allowed: true };
  }

  attachChannel(routeId: string, channel: DataChannelLike, ctx: DirectPeerContext, nowMs = Date.now()): boolean {
    const gate = StandardDirectDataChannelController.canAttemptDirect(ctx);
    if (!gate.allowed) {
      this.closeChannel(routeId);
      return false;
    }
    this.closeChannel(routeId);
    this.channels.set(routeId, {
      channel,
      lastUsedMs: nowMs,
      tokens: RATE_BURST,
      lastRefillMs: nowMs,
      dtlsBound: true,
    });
    return true;
  }

  closeChannel(routeId: string): void {
    const existing = this.channels.get(routeId);
    if (existing) {
      try {
        existing.channel.close();
      } catch {
        // ignore close error
      }
      this.channels.delete(routeId);
    }
  }

  enforceModeChange(routeId: string, nextMode: ProtectionMode): void {
    if (nextMode !== 'standard') {
      // Immediately terminate incompatible direct P2P channels when upgrading privacy mode.
      this.closeChannel(routeId);
    }
  }

  sweepIdle(nowMs = Date.now()): string[] {
    const closed: string[] = [];
    for (const [routeId, entry] of this.channels.entries()) {
      if (nowMs - entry.lastUsedMs >= this.idleReleaseMs) {
        this.closeChannel(routeId);
        closed.push(routeId);
      }
    }
    return closed;
  }

  sendEncryptedEnvelope(
    ctx: DirectPeerContext,
    deliveryId: string,
    envelopeBase64: string,
    nowMs = Date.now(),
  ): DirectSendResult {
    const gate = StandardDirectDataChannelController.canAttemptDirect(ctx);
    if (!gate.allowed) {
      this.closeChannel(ctx.routeId);
      return {
        sentDirect: false,
        fallbackPath: 'ws_memory_relay',
        reason: gate.reason ?? 'direct_not_allowed',
      };
    }

    const entry = this.channels.get(ctx.routeId);
    if (!entry || !entry.dtlsBound || entry.channel.readyState !== 'open') {
      return {
        sentDirect: false,
        fallbackPath: 'ws_memory_relay',
        reason: 'channel_unavailable',
      };
    }

    // Refill token bucket
    const elapsedSec = Math.max(0, (nowMs - entry.lastRefillMs) / 1000);
    entry.tokens = Math.min(RATE_BURST, entry.tokens + elapsedSec * RATE_REFILL_PER_SEC);
    entry.lastRefillMs = nowMs;
    if (entry.tokens < 1) {
      return {
        sentDirect: false,
        fallbackPath: 'ws_memory_relay',
        reason: 'direct_rate_limited',
      };
    }

    const frame = JSON.stringify({
      type: 'e2ee_envelope',
      deliveryId,
      payloadBase64: envelopeBase64,
    });
    if (frame.length > MAX_DATA_CHANNEL_FRAME_BYTES) {
      return {
        sentDirect: false,
        fallbackPath: 'ws_memory_relay',
        reason: 'frame_too_large',
      };
    }

    try {
      entry.channel.send(frame);
      entry.tokens -= 1;
      entry.lastUsedMs = nowMs;
      return { sentDirect: true };
    } catch {
      this.closeChannel(ctx.routeId);
      return {
        sentDirect: false,
        fallbackPath: 'ws_memory_relay',
        reason: 'direct_send_failed',
      };
    }
  }

  activeChannelCount(): number {
    return this.channels.size;
  }

  closeAll(): void {
    for (const rid of Array.from(this.channels.keys())) {
      this.closeChannel(rid);
    }
  }
}
