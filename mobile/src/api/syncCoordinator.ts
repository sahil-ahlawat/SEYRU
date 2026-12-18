import { PRODUCTION_API_HOST } from './endpointPolicy';
import { SeyruGatewayClient } from './gatewayClient';
import { SeyruMuxClient, type MuxDeliveredEnvelope, type MuxSocketLike } from './muxClient';
import { seyruBridge, type SeyruSecurityBridge } from '../native/SeyruSecurityBridge';
import type { OpaqueMessageHandle, ProtectionMode } from '../native/types';
import type { NetworkConnectivity } from '../state/appReducer';

export interface SyncCoordinatorCallbacks {
  onConnectivityChanged?: (state: NetworkConnectivity) => void;
  onMessageUpdated?: (routeId: string, message: OpaqueMessageHandle) => void;
  onRouteClosed?: (routeId: string, reason: string) => void;
  onSyncError?: (routeId: string, error: string) => void;
}

function generateDeliveryId(): string {
  const bytes = new Uint8Array(16);
  const cryptoObj = (globalThis as unknown as { crypto?: { getRandomValues?: (b: Uint8Array) => void } }).crypto;
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Coordinates real Signal session encryption/decryption, HTTPS envelope dispatch,
 * single-socket /v1/mux foreground delivery, durable ACKs, and E2E peer receipts.
 */
export class SeyruSyncCoordinator {
  readonly gateway: SeyruGatewayClient;
  readonly mux: SeyruMuxClient;
  private activeGeneration = 0;
  private routeReadCaps = new Map<string, string>();
  private ackQueue: Array<{ routeId: string; deliveryId: string }> = [];
  private ackTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly bridge: SeyruSecurityBridge = seyruBridge,
    private readonly callbacks: SyncCoordinatorCallbacks = {},
    baseUrl = `https://${PRODUCTION_API_HOST}`,
    allowLocalTest = false,
    socketFactory?: (url: string) => MuxSocketLike,
  ) {
    this.gateway = new SeyruGatewayClient(baseUrl, allowLocalTest);
    this.mux = new SeyruMuxClient(
      this.gateway.getMuxSocketUrl(),
      {
        onConnectivityChanged: callbacks.onConnectivityChanged,
        onEnvelope: (env) => {
          void this.handleDeliveredEnvelope(env);
        },
        onRouteClosed: callbacks.onRouteClosed,
        onSubscribeError: callbacks.onSyncError,
      },
      socketFactory,
    );
  }

  async startForeground(generation: number): Promise<void> {
    this.activeGeneration = generation;
    const subs = await this.bridge.getMuxSubscriptions(generation);
    this.routeReadCaps.clear();
    for (const s of subs) {
      this.routeReadCaps.set(s.routeId, s.readCapability);
    }
    this.mux.connect(subs);
  }

  async refreshSubscriptions(generation: number): Promise<void> {
    this.activeGeneration = generation;
    const subs = await this.bridge.getMuxSubscriptions(generation);
    this.routeReadCaps.clear();
    for (const s of subs) {
      this.routeReadCaps.set(s.routeId, s.readCapability);
    }
    this.mux.syncSubscriptions(subs);
  }

  stopForeground(): void {
    if (this.ackTimer) {
      clearTimeout(this.ackTimer);
      this.ackTimer = null;
    }
    this.ackQueue = [];
    this.routeReadCaps.clear();
    this.mux.disconnect();
  }

  setMaximumConversationLive(routeId: string, active: boolean, generation: number): void {
    this.activeGeneration = generation;
    this.mux.setRouteLiveActive(routeId, active);
    void this.refreshSubscriptions(generation).catch(() => undefined);
  }

  async sendEncryptedText(
    routeId: string,
    draftText: string,
    mode: ProtectionMode,
    generation: number,
  ): Promise<OpaqueMessageHandle> {
    this.activeGeneration = generation;
    const deliveryId = generateDeliveryId();
    const prepared = await this.bridge.prepareOutgoingSignalEnvelope(
      routeId,
      'text',
      draftText,
      deliveryId,
      generation,
    );
    const liveOnly = prepared.liveOnly || mode === 'maximum';
    try {
      const receipt = await this.gateway.postEnvelope(
        prepared.writeCapability,
        prepared.peerRouteId,
        deliveryId,
        prepared.envelopeBase64,
        liveOnly,
        'message',
      );
      return await this.bridge.markMessageSent(prepared.messageHandle, receipt.seq, generation);
    } catch (err) {
      if (liveOnly) {
        // Maximum / liveOnly NEVER falls back to offline outbox persistence.
        throw err;
      }
      // Standard / High retains encrypted outbox row in native SQLite with status='queued' for manual/reconnect retry.
      return {
        messageHandle: prepared.messageHandle,
        routeId,
        direction: 'out',
        kind: 'text',
        status: 'queued',
        createdAtUtc: new Date().toISOString(),
        expiresAtUtc: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
        ephemeralViewLabel: draftText,
      };
    }
  }

  private async handleDeliveredEnvelope(env: MuxDeliveredEnvelope): Promise<void> {
    const gen = this.activeGeneration;
    if (gen <= 0) {
      return;
    }
    try {
      const res = await this.bridge.receiveIncomingSignalEnvelope(
        env.routeId,
        env.seq,
        env.deliveryId,
        env.payloadBase64,
        env.liveOnly,
        gen,
      );

      // Update durable cursor ONLY for SQLite-persisted envelopes; acknowledge server over /v1/mux
      // (zero extra HTTP / zero SQL writes for online live-relay messages!) after native decrypt succeeds.
      if (!env.liveOnly && !env.liveRelay) {
        await this.bridge.updateRouteCursor(env.routeId, env.seq, gen);
      }
      this.queueAck(env.routeId, env.deliveryId);

      if (res.handled && res.message) {
        this.callbacks.onMessageUpdated?.(env.routeId, res.message);
      }

      // Send real end-to-end encrypted delivery receipt back over Signal session
      if (res.receiptForDeliveryId && res.peerWriteRouteId && res.peerWriteCapability) {
        const receiptDeliveryId = generateDeliveryId();
        const prep = await this.bridge.prepareOutgoingSignalEnvelope(
          env.routeId,
          'receipt',
          res.receiptForDeliveryId,
          receiptDeliveryId,
          gen,
        );
        await this.gateway.postEnvelope(
          res.peerWriteCapability,
          res.peerWriteRouteId,
          receiptDeliveryId,
          prep.envelopeBase64,
          env.liveOnly,
          'message',
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'sync_receive_failed';
      this.callbacks.onSyncError?.(env.routeId, msg);
    }
  }

  private queueAck(routeId: string, deliveryId: string): void {
    this.ackQueue.push({ routeId, deliveryId });
    if (this.ackQueue.length >= 25) {
      void this.flushAcks();
      return;
    }
    if (!this.ackTimer) {
      this.ackTimer = setTimeout(() => {
        this.ackTimer = null;
        void this.flushAcks();
      }, 120);
    }
  }

  async flushAcks(): Promise<void> {
    if (this.ackQueue.length === 0) {
      return;
    }
    const items = this.ackQueue;
    this.ackQueue = [];
    const grouped = new Map<string, string[]>();
    for (const it of items) {
      const arr = grouped.get(it.routeId) ?? [];
      arr.push(it.deliveryId);
      grouped.set(it.routeId, arr);
    }
    for (const [routeId, ids] of grouped.entries()) {
      if (this.mux.sendAck(routeId, ids)) {
        continue;
      }
      const readCap = this.routeReadCaps.get(routeId);
      if (!readCap) {
        continue;
      }
      await this.gateway.ackEnvelopes(readCap, routeId, ids).catch(() => undefined);
    }
  }
}
