import { LiveMedia, type Item } from './liveMedia';
import { PRODUCTION_API_HOST } from './endpointPolicy';
import { SeyruGatewayClient, type RouteBootstrapResponse } from './gatewayClient';
import { SeyruMuxClient, type MuxDeliveredEnvelope, type MuxSocketLike } from './muxClient';
import type { CallSignalPayload } from '../calls/webrtcEngine';
import { seyruBridge, type SeyruSecurityBridge } from '../native/SeyruSecurityBridge';
import type { OpaqueMessageHandle, ProtectionMode, UserProfile } from '../native/types';
import type { NetworkConnectivity } from '../state/appReducer';

export interface SyncCoordinatorCallbacks {
  issueVerifiedRoute?: (mode: ProtectionMode, generation: number) => Promise<RouteBootstrapResponse>;
  onConnectivityChanged?: (state: NetworkConnectivity) => void;
  onMessageUpdated?: (routeId: string, message: OpaqueMessageHandle) => void;
  onAttachment?: (route: string, unread: boolean) => void;
  onProfileUpdated?: (routeId: string) => void;
  onCallSignal?: (routeId: string, signal: CallSignalPayload) => void;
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
  private peerRouteIds = new Map<string, string>();
  private ackQueue: Array<{ routeId: string; deliveryId: string }> = [];
  private ackTimer: ReturnType<typeof setTimeout> | null = null;

  // Keep only a short-lived opaque return destination across the OS file/QR/profile picker lock.
  pickerReturn: {route: string; until: number} | null = null;
  qrPickerReturn: {until: number} | null = null;
  profilePickerReturn: {until: number} | null = null;
  private sessions = new Map<string, Promise<LiveMedia>>();
  private ticker: ReturnType<typeof setInterval> | null = null;

  media(route: string, generation: number): Promise<LiveMedia> {
    const known = this.sessions.get(route);
    if (known) return known;
    const create = async () => {
      const vault = async (op: string, item?: Partial<Item>, index?: number) => {
        if (op === 'pick') this.pickerReturn = {route, until: Date.now() + 120000};
        const result = await this.bridge.mediaVault(op, JSON.stringify({route, item, index}), generation);
        if (op === 'claim' && this.pickerReturn?.route === route) this.pickerReturn = null;
        return result;
      };
      const mode = await vault('mode');
      if (mode !== 'standard' && mode !== 'high' && mode !== 'maximum') throw Error('No secure chat');
      const session: LiveMedia = new LiveMedia(mode, vault, async (body, live, ttl): Promise<void> => {
        const id = generateDeliveryId();
        const packet = await this.bridge.prepareOutgoingSignalEnvelope(route, 'attachment', body, id, generation);
        if (packet.peerRouteId) {
          this.peerRouteIds.set(route, packet.peerRouteId);
        }
        if (generation !== this.activeGeneration || !session.active) throw Error('Locked');
        await this.gateway.postEnvelope(packet.writeCapability, packet.peerRouteId, id,
          packet.envelopeBase64, live || packet.liveOnly, 'message', ttl);
      });
      await session.restore();
      if (generation !== this.activeGeneration) throw Error('Locked');
      if (!this.ticker) {
        this.ticker = setInterval(() => {
          for (const p of this.sessions.values()) void p.then(s => s.tick(Date.now())).catch(() => undefined);
        }, 1000);
      }
      return session;
    };
    const p = create();
    this.sessions.set(route, p);
    void p.catch(() => { if (this.sessions.get(route) === p) this.sessions.delete(route); });
    return p;
  }

  forgetMedia(route: string) {
    const p = this.sessions.get(route);
    this.sessions.delete(route);
    void p?.then(s => { s.active = false; s.items = []; }).catch(() => undefined);
    if (this.sessions.size === 0 && this.ticker) {
      clearInterval(this.ticker);
      this.ticker = null;
    }
  }

  constructor(
    private readonly bridge: SeyruSecurityBridge = seyruBridge,
    private readonly callbacks: SyncCoordinatorCallbacks = {},
    baseUrl = `https://${PRODUCTION_API_HOST}`,
    allowLocalTest = false,
    socketFactory?: (url: string) => MuxSocketLike,
  ) {
    if (bridge.pairLab === true) {
      baseUrl = 'http://127.0.0.1:8787';
      allowLocalTest = true;
    }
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
    if (this.activeGeneration !== generation) return;
    this.routeReadCaps.clear();
    for (const s of subs) {
      this.routeReadCaps.set(s.routeId, s.readCapability);
    }
    this.mux.connect(subs);
  }

  get canPair(): boolean {
    return true;
  }

  async issuePairRoute(mode: ProtectionMode, generation: number) {
    if (this.callbacks.issueVerifiedRoute) {
      return this.callbacks.issueVerifiedRoute(mode, generation);
    }
    const owner = await this.bridge.pairDevice('labOwner', '{}', generation);
    return this.gateway.createRoute(owner, mode);
  }

  async refreshSubscriptions(generation: number): Promise<void> {
    this.activeGeneration = generation;
    const subs = await this.bridge.getMuxSubscriptions(generation);
    if (this.activeGeneration !== generation) return;
    this.routeReadCaps.clear();
    for (const s of subs) {
      this.routeReadCaps.set(s.routeId, s.readCapability);
    }
    this.mux.syncSubscriptions(subs);
  }

  stopForeground(): void {
    this.activeGeneration = 0;
    for (const route of this.sessions.keys()) this.forgetMedia(route);
    if (this.ackTimer) {
      clearTimeout(this.ackTimer);
      this.ackTimer = null;
    }
    this.ackQueue = [];
    this.routeReadCaps.clear();
    this.peerRouteIds.clear();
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
    if (prepared.peerRouteId) {
      this.peerRouteIds.set(routeId, prepared.peerRouteId);
    }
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

  async sendCallSignal(routeId: string, signal: CallSignalPayload, generation: number): Promise<void> {
    this.activeGeneration = generation;
    const deliveryId = generateDeliveryId();
    const prepared = await this.bridge.prepareOutgoingSignalEnvelope(
      routeId,
      'call',
      JSON.stringify(signal),
      deliveryId,
      generation,
    );
    if (prepared.peerRouteId) {
      this.peerRouteIds.set(routeId, prepared.peerRouteId);
    }
    await this.gateway.postEnvelope(
      prepared.writeCapability,
      prepared.peerRouteId,
      deliveryId,
      prepared.envelopeBase64,
      true,
      'call',
    );
  }

  /**
   * Registers a server-side call session BEFORE sending the E2EE invite so both
   * endpoints pass VerifyAcceptedCallParticipant when requesting TURN credentials.
   * Exact order: createCall -> invite -> acceptCall -> accepted -> issueTurn -> offer -> answer -> ice.
   */
  async initiateServerCall(routeId: string, video: boolean, generation: number): Promise<string | null> {
    const readCap = this.routeReadCaps.get(routeId);
    if (!readCap) {
      return null;
    }
    let peerRouteId = this.peerRouteIds.get(routeId);
    if (!peerRouteId) {
      await this.sendCallSignal(routeId, { action: 'ping', callId: '' }, generation);
      peerRouteId = this.peerRouteIds.get(routeId);
    }
    if (!peerRouteId) {
      return null;
    }
    const created = await this.gateway.createCall(readCap, routeId, peerRouteId);
    await this.sendCallSignal(routeId, { action: 'invite', callId: created.callId, video }, generation);
    return created.callId;
  }

  async acceptServerCall(routeId: string, callId: string): Promise<boolean> {
    const readCap = this.routeReadCaps.get(routeId);
    if (!readCap || !callId) {
      return false;
    }
    await this.gateway.acceptCall(readCap, callId, routeId);
    return true;
  }

  async endServerCall(routeId: string, callId: string): Promise<void> {
    const readCap = this.routeReadCaps.get(routeId);
    if (!readCap || !callId) {
      return;
    }
    await this.gateway.endCall(readCap, callId, routeId).catch(() => undefined);
  }

  getReadCapability(routeId: string): string | undefined {
    return this.routeReadCaps.get(routeId);
  }

  /**
   * Sends the user's E2EE-encrypted profile (honoring shareName/sharePhoto privacy toggles)
   * to all verified, unblocked connected contacts. Returns how many contacts were notified.
   */
  async broadcastProfile(profile: UserProfile, generation: number): Promise<number> {
    this.activeGeneration = generation;
    const contacts = await this.bridge.listContacts(generation);
    const payload = JSON.stringify({
      displayName: profile.shareName ? profile.displayName.trim().slice(0, 48) : '',
      photoDataUri: profile.sharePhoto ? profile.photoDataUri : '',
    });
    let sent = 0;
    for (const contact of contacts) {
      if (!contact.verified || contact.blocked || contact.identityChanged) {
        continue;
      }
      try {
        const deliveryId = generateDeliveryId();
        const prepared = await this.bridge.prepareOutgoingSignalEnvelope(
          contact.routeId,
          'profile',
          payload,
          deliveryId,
          generation,
        );
        await this.gateway.postEnvelope(
          prepared.writeCapability,
          prepared.peerRouteId,
          deliveryId,
          prepared.envelopeBase64,
          prepared.liveOnly,
          'message',
        );
        sent += 1;
      } catch {
        // Best-effort per peer; one offline/erroring peer must not block others.
      }
    }
    return sent;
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

      if (gen !== this.activeGeneration) {
        return;
      }
      if (res.callSignal) {
        try {
          const parsed = JSON.parse(res.callSignal) as CallSignalPayload;
          this.callbacks.onCallSignal?.(env.routeId, parsed);
        } catch {
          // Ignore malformed signaling payload
        }
      }
      if (res.profileUpdatedRouteId) {
        this.callbacks.onProfileUpdated?.(res.profileUpdatedRouteId);
      }
      if (res.attachment) {
        const session = await this.media(env.routeId, gen);
        const before = session.items.length;
        await session.receive(res.attachment, env.liveOnly);
        if (!session.visible && before !== session.items.length && this.activeGeneration === gen) {
          this.callbacks.onAttachment?.(env.routeId, session.items.some(x => x.state === 'pending'));
        }
      }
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
      if (res.peerWriteRouteId) {
        this.peerRouteIds.set(env.routeId, res.peerWriteRouteId);
      }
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
