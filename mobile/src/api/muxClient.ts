import type { NetworkConnectivity } from '../state/appReducer';

export interface MuxSubscriptionSpec {
  routeId: string;
  readCapability: string;
  afterSeq: number;
  liveActive: boolean;
}

export interface MuxDeliveredEnvelope {
  routeId: string;
  seq: number;
  deliveryId: string;
  payloadBase64: string;
  createdAtUtc: string;
  expiresAtUtc: string;
  liveOnly: boolean;
  liveRelay: boolean;
}

export interface MuxSocketLike {
  readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface MuxClientHandlers {
  onConnectivityChanged?: ((state: NetworkConnectivity) => void) | undefined;
  onEnvelope: (env: MuxDeliveredEnvelope) => void;
  onRouteClosed?: ((routeId: string, reason: string) => void) | undefined;
  onSubscribeError?: ((routeId: string, error: string) => void) | undefined;
}

const MUX_PROTOCOL_VERSION = 1;
const SUBSCRIBE_BATCH_SIZE = 64;
const BASE_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30_000;

/**
 * Maintains ONE foreground WebSocket (/v1/mux) per unlocked device across all subscribed routes.
 * Sends read capabilities ONLY inside encrypted TLS frames (never query strings or logs),
 * reconnects with jittered exponential backoff on transient failures, and closes cleanly on lock/background.
 */
export class SeyruMuxClient {
  private socket: MuxSocketLike | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private lastTrafficMs = 0;
  private closedExplicitly = true;
  private retryAttempt = 0;
  private reqCounter = 0;

  private desiredSubs = new Map<string, MuxSubscriptionSpec>();
  private routeToChannel = new Map<string, string>();
  private channelToRoute = new Map<string, string>();

  constructor(
    private readonly muxUrl: string,
    private readonly handlers: MuxClientHandlers,
    private readonly socketFactory: (url: string) => MuxSocketLike = defaultSocketFactory,
  ) {}

  connect(initialSubs: MuxSubscriptionSpec[] = []): void {
    this.closedExplicitly = false;
    this.updateSubscriptionsMap(initialSubs);
    if (this.socket) {
      return;
    }
    this.openSocket();
  }

  disconnect(): void {
    this.closedExplicitly = true;
    this.clearTimers();
    this.routeToChannel.clear();
    this.channelToRoute.clear();
    if (this.socket) {
      try {
        this.socket.close(1000, 'client_closed');
      } catch {
        // ignore close error
      }
      this.socket = null;
    }
    this.handlers.onConnectivityChanged?.('offline');
  }

  syncSubscriptions(subs: MuxSubscriptionSpec[]): void {
    this.updateSubscriptionsMap(subs);
    if (this.socket && this.socket.readyState === 1) {
      this.sendSubscribeBatches(Array.from(this.desiredSubs.values()));
    }
  }

  setRouteLiveActive(routeId: string, active: boolean): void {
    const existing = this.desiredSubs.get(routeId);
    if (existing) {
      existing.liveActive = active;
    }
    const channel = this.routeToChannel.get(routeId);
    if (channel && this.socket && this.socket.readyState === 1) {
      this.socket.send(
        JSON.stringify({
          type: 'set_live',
          channel,
          active,
        }),
      );
    }
  }

  triggerNetworkReconnect(): void {
    if (this.closedExplicitly) {
      return;
    }
    this.retryAttempt = 0;
    if (this.socket) {
      try {
        this.socket.close(4000, 'network_changed');
      } catch {
        // ignore
      }
      this.socket = null;
    }
    this.clearTimers();
    this.openSocket();
  }

  advanceCursor(routeId: string, seq: number, isEphemeral = false): void {
    if (isEphemeral || seq <= 0) {
      return;
    }
    const sub = this.desiredSubs.get(routeId);
    if (sub && seq > sub.afterSeq) {
      sub.afterSeq = seq;
    }
  }

  canAckRoute(routeId: string): boolean {
    return Boolean(this.socket && this.socket.readyState === 1 && this.routeToChannel.has(routeId));
  }

  sendAck(routeId: string, deliveryIds: string[]): boolean {
    const channel = this.routeToChannel.get(routeId);
    if (!channel || !this.socket || this.socket.readyState !== 1 || deliveryIds.length === 0) {
      return false;
    }
    this.reqCounter += 1;
    this.lastTrafficMs = Date.now();
    this.socket.send(
      JSON.stringify({
        type: 'ack',
        requestId: `ack-${this.reqCounter}`,
        channel,
        deliveryIds,
      }),
    );
    return true;
  }

  sendTyping(routeId: string, writeCapability: string, typing: boolean): boolean {
    if (!this.socket || this.socket.readyState !== 1 || this.closedExplicitly) {
      return false;
    }
    this.lastTrafficMs = Date.now();
    this.socket.send(
      JSON.stringify({
        type: 'typing',
        routeId,
        writeCapability,
        typing,
      }),
    );
    return true;
  }

  private updateSubscriptionsMap(subs: MuxSubscriptionSpec[]): void {
    const next = new Map<string, MuxSubscriptionSpec>();
    for (const s of subs) {
      if (s.routeId && s.readCapability) {
        const prev = this.desiredSubs.get(s.routeId);
        const afterSeq = prev && prev.afterSeq > s.afterSeq ? prev.afterSeq : s.afterSeq;
        next.set(s.routeId, { ...s, afterSeq });
      }
    }
    // Unsubscribe removed routes if live
    if (this.socket && this.socket.readyState === 1) {
      const removedChannels: string[] = [];
      for (const [rid, ch] of this.routeToChannel.entries()) {
        if (!next.has(rid)) {
          removedChannels.push(ch);
          this.routeToChannel.delete(rid);
          this.channelToRoute.delete(ch);
        }
      }
      if (removedChannels.length > 0) {
        this.reqCounter += 1;
        this.socket.send(
          JSON.stringify({
            type: 'unsubscribe',
            requestId: `unsub-${this.reqCounter}`,
            channels: removedChannels,
          }),
        );
      }
    }
    this.desiredSubs = next;
  }

  private openSocket(): void {
    if (this.closedExplicitly) {
      return;
    }
    this.handlers.onConnectivityChanged?.('connecting');
    const ws = this.socketFactory(this.muxUrl);
    this.socket = ws;

    ws.onopen = () => {
      if (this.closedExplicitly || this.socket !== ws) {
        ws.close(1000, 'stale');
        return;
      }
      this.retryAttempt = 0;
      this.routeToChannel.clear();
      this.channelToRoute.clear();
      ws.send(JSON.stringify({ type: 'hello', version: MUX_PROTOCOL_VERSION }));
    };

    ws.onmessage = (ev) => {
      this.handleInboundFrame(ws, ev.data);
    };

    ws.onerror = () => {
      // onclose handles backoff reconnect
    };

    ws.onclose = () => {
      if (this.socket === ws) {
        this.socket = null;
      }
      this.clearTimers();
      this.routeToChannel.clear();
      this.channelToRoute.clear();
      if (!this.closedExplicitly) {
        this.handlers.onConnectivityChanged?.('offline');
        this.scheduleReconnect();
      }
    };
  }

  private handleInboundFrame(ws: MuxSocketLike, raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    switch (msg.type) {
      case 'hello_ok': {
        this.lastTrafficMs = Date.now();
        this.handlers.onConnectivityChanged?.('online');
        const subs = Array.from(this.desiredSubs.values());
        if (subs.length > 0) {
          this.sendSubscribeBatches(subs);
        }
        const pingMs = typeof msg.pingIntervalMs === 'number' && msg.pingIntervalMs > 5000
          ? msg.pingIntervalMs
          : 45_000;
        if (this.heartbeatTimer) {
          clearInterval(this.heartbeatTimer);
        }
        this.heartbeatTimer = setInterval(() => {
          if (
            this.socket === ws &&
            ws.readyState === 1 &&
            Date.now() - this.lastTrafficMs >= pingMs * 0.85
          ) {
            this.reqCounter += 1;
            this.lastTrafficMs = Date.now();
            ws.send(JSON.stringify({ type: 'ping', id: `p-${this.reqCounter}` }));
          }
        }, Math.max(5000, Math.round(pingMs * 0.5)));
        break;
      }
      case 'subscribe_result': {
        const results = Array.isArray(msg.results) ? msg.results : [];
        for (const r of results) {
          if (!r || typeof r !== 'object') {
            continue;
          }
          const rec = r as { routeId?: string; ok?: boolean; channel?: string; error?: string };
          if (!rec.routeId) {
            continue;
          }
          if (rec.ok && rec.channel) {
            this.routeToChannel.set(rec.routeId, rec.channel);
            this.channelToRoute.set(rec.channel, rec.routeId);
          } else if (!rec.ok && rec.error) {
            this.handlers.onSubscribeError?.(rec.routeId, rec.error);
          }
        }
        break;
      }
      case 'channel_closed': {
        const ch = typeof msg.channel === 'string' ? msg.channel : '';
        const routeId = this.channelToRoute.get(ch);
        if (routeId) {
          this.channelToRoute.delete(ch);
          this.routeToChannel.delete(routeId);
          this.desiredSubs.delete(routeId);
          this.handlers.onRouteClosed?.(routeId, String(msg.reason ?? 'closed'));
        }
        break;
      }
      case 'envelope': {
        this.lastTrafficMs = Date.now();
        const ch = typeof msg.channel === 'string' ? msg.channel : '';
        const routeId = this.channelToRoute.get(ch);
        if (!routeId) {
          return;
        }
        const seq = typeof msg.seq === 'number' ? msg.seq : 0;
        const deliveryId = typeof msg.deliveryId === 'string' ? msg.deliveryId : '';
        const payloadBase64 = typeof msg.payloadBase64 === 'string' ? msg.payloadBase64 : '';
        const createdAtUtc = typeof msg.createdAtUtc === 'string' ? msg.createdAtUtc : '';
        const expiresAtUtc = typeof msg.expiresAtUtc === 'string' ? msg.expiresAtUtc : '';
        const liveOnly = msg.liveOnly === true;
        const liveRelay = msg.liveRelay === true;
        if (!deliveryId || !payloadBase64) {
          return;
        }
        this.advanceCursor(routeId, seq, liveOnly || liveRelay);
        this.handlers.onEnvelope({
          routeId,
          seq,
          deliveryId,
          payloadBase64,
          createdAtUtc,
          expiresAtUtc,
          liveOnly,
          liveRelay,
        });
        break;
      }
      default:
        break;
    }
  }

  private sendSubscribeBatches(subs: MuxSubscriptionSpec[]): void {
    const ws = this.socket;
    if (!ws || ws.readyState !== 1) {
      return;
    }
    for (let i = 0; i < subs.length; i += SUBSCRIBE_BATCH_SIZE) {
      const slice = subs.slice(i, i + SUBSCRIBE_BATCH_SIZE);
      this.reqCounter += 1;
      ws.send(
        JSON.stringify({
          type: 'subscribe',
          requestId: `sub-${this.reqCounter}`,
          subscriptions: slice,
        }),
      );
    }
  }

  private scheduleReconnect(): void {
    if (this.closedExplicitly || this.reconnectTimer) {
      return;
    }
    const exp = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, this.retryAttempt));
    this.retryAttempt = Math.min(this.retryAttempt + 1, 6);
    const jitter = exp * (0.75 + Math.random() * 0.5);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, Math.round(jitter));
  }

  private clearTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }
}

function defaultSocketFactory(url: string): MuxSocketLike {
  const WS = (globalThis as unknown as { WebSocket?: new (u: string) => MuxSocketLike }).WebSocket;
  if (!WS) {
    throw new Error('Global WebSocket unavailable in this runtime.');
  }
  return new WS(url);
}
