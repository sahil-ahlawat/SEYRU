import {
  AdaptiveQualityController,
  buildVideoSenderParams,
  decodeQualityHint,
  encodeQualityHint,
  tuneSdpForStage,
  type CallQualityPreset,
  type CallQualityStageId,
} from './adaptiveQuality';
import type { SeyruGatewayClient } from '../api/gatewayClient';
import type { ProtectionMode } from '../native/types';

export interface CallSignalPayload {
  action: 'ping' | 'invite' | 'accepted' | 'offer' | 'answer' | 'ice' | 'end' | 'quality';
  callId: string;
  video?: boolean;
  sdp?: string;
  candidate?: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null };
  hint?: string;
}

export interface WebRtcCallbacks {
  sendSignal: (routeId: string, signal: CallSignalPayload) => Promise<void>;
  onStageChanged?: (stage: CallQualityStageId) => void;
  onRemoteEnded?: (callId: string) => void;
  onStateChanged?: (state: 'connecting' | 'active' | 'reconnecting' | 'ended') => void;
  onStreamChanged?: (streams: { localUrl: string; remoteUrl: string }) => void;
}

type RtcModule = {
  RTCPeerConnection: new (cfg: unknown) => RtcPeerConnectionLike;
  RTCSessionDescription: new (init: { type: string; sdp?: string }) => unknown;
  RTCIceCandidate: new (init: unknown) => unknown;
  mediaDevices: {
    getUserMedia: (constraints: unknown) => Promise<RtcMediaStreamLike>;
  };
};

type RtcTrackLike = { kind: string; enabled: boolean; stop: () => void; _switchCamera?: () => void };
type RtcMediaStreamLike = {
  getTracks: () => RtcTrackLike[];
  getAudioTracks: () => RtcTrackLike[];
  getVideoTracks: () => RtcTrackLike[];
  toURL?: () => string;
};
type RtcSenderLike = {
  track?: RtcTrackLike | null;
  getParameters: () => { encodings?: Array<{ maxBitrate?: number; maxFramerate?: number; scaleResolutionDownBy?: number }> };
  setParameters: (params: unknown) => Promise<void>;
};
type RtcPeerConnectionLike = {
  addTrack: (track: RtcTrackLike, stream: RtcMediaStreamLike) => void;
  getSenders: () => RtcSenderLike[];
  getStats?: () => Promise<Map<string, Record<string, unknown>>>;
  createOffer: () => Promise<{ type: string; sdp: string }>;
  createAnswer: () => Promise<{ type: string; sdp: string }>;
  setLocalDescription: (desc: unknown) => Promise<void>;
  setRemoteDescription: (desc: unknown) => Promise<void>;
  addIceCandidate: (cand: unknown) => Promise<void>;
  close: () => void;
  onicecandidate?: ((ev: { candidate?: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null } | null }) => void) | null;
  ontrack?: ((ev: { streams?: RtcMediaStreamLike[] }) => void) | null;
  onconnectionstatechange?: (() => void) | null;
  connectionState?: string;
};

function loadWebRtc(): RtcModule | null {
  try {
    // Loaded lazily so Jest/headless environments run cleanly without native WebRTC linked.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('react-native-webrtc') as RtcModule;
  } catch {
    return null;
  }
}

/**
 * Coordinates real WebRTC peer connections over Seyru's E2EE signaling channel + coturn relay.
 * Automatically negotiates adaptive low-bandwidth quality (Opus DTX/FEC + 6-stage video scaling)
 * across both endpoints.
 */
export class SeyruWebRtcSession {
  private pc: RtcPeerConnectionLike | null = null;
  private stream: RtcMediaStreamLike | null = null;
  private remoteStreamUrl = '';
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private qualityCtrl: AdaptiveQualityController;
  private routeId: string;
  private turnRouteId: string;
  private callId: string;
  private video: boolean;
  private preset: CallQualityPreset = 'auto';

  constructor(
    private readonly gateway: SeyruGatewayClient,
    private readonly callbacks: WebRtcCallbacks,
    routeId: string,
    callId: string,
    video: boolean,
    turnRouteId?: string,
  ) {
    this.routeId = routeId;
    this.turnRouteId = turnRouteId || routeId;
    this.callId = callId;
    this.video = video;
    this.qualityCtrl = new AdaptiveQualityController(video);
  }

  get currentStage(): CallQualityStageId {
    return this.qualityCtrl.stage.id;
  }

  private async openPeerConnection(
    rtc: RtcModule,
    readCapability: string,
    relayOnly: boolean,
  ): Promise<RtcPeerConnectionLike> {
    const turn = await this.gateway.issueTurn(readCapability, this.turnRouteId, this.callId);
    const stream = await rtc.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: this.video
        ? {
            facingMode: 'user',
            width: { ideal: 640 },
            height: { ideal: 360 },
            frameRate: { ideal: 18, max: 30 },
          }
        : false,
    });
    const turnCredential = turn.password ?? turn.credential ?? '';
    const pc = new rtc.RTCPeerConnection({
      iceServers: [{ urls: turn.uris, username: turn.username, credential: turnCredential }],
      iceTransportPolicy: relayOnly ? 'relay' : 'all',
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require',
    });
    this.pc = pc;
    this.stream = stream;
    for (const track of stream.getTracks()) {
      pc.addTrack(track, stream);
    }
    const localUrl = typeof stream.toURL === 'function' ? stream.toURL() : '';
    this.callbacks.onStreamChanged?.({ localUrl, remoteUrl: this.remoteStreamUrl });
    pc.ontrack = (ev) => {
      const remote = ev.streams && ev.streams[0];
      if (remote && typeof remote.toURL === 'function') {
        this.remoteStreamUrl = remote.toURL();
        this.callbacks.onStreamChanged?.({ localUrl, remoteUrl: this.remoteStreamUrl });
      }
    };
    pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        void this.callbacks
          .sendSignal(this.routeId, {
            action: 'ice',
            callId: this.callId,
            candidate: {
              candidate: ev.candidate.candidate,
              sdpMid: ev.candidate.sdpMid ?? null,
              sdpMLineIndex: ev.candidate.sdpMLineIndex ?? null,
            },
          })
          .catch(() => undefined);
      }
    };
    pc.onconnectionstatechange = () => {
      const s = pc.connectionState;
      if (s === 'connected') {
        this.callbacks.onStateChanged?.('active');
        this.startAdaptiveTelemetry();
      } else if (s === 'disconnected') {
        this.callbacks.onStateChanged?.('reconnecting');
      } else if (s === 'failed' || s === 'closed') {
        this.callbacks.onStateChanged?.('ended');
      }
    };
    return pc;
  }

  async startOutgoing(readCapability: string, mode: ProtectionMode, relayOnly: boolean): Promise<boolean> {
    const rtc = loadWebRtc();
    if (!rtc) {
      return false;
    }
    const forceRelay = mode !== 'standard' || relayOnly;
    const pc = await this.openPeerConnection(rtc, readCapability, forceRelay);
    const offer = await pc.createOffer();
    offer.sdp = tuneSdpForStage(offer.sdp, this.qualityCtrl.stage);
    await pc.setLocalDescription(offer);
    await this.callbacks.sendSignal(this.routeId, {
      action: 'offer',
      callId: this.callId,
      video: this.video,
      sdp: offer.sdp,
    });
    this.callbacks.onStateChanged?.('connecting');
    return true;
  }

  async prepareIncoming(
    readCapability: string,
    mode: ProtectionMode,
    relayOnly: boolean,
  ): Promise<boolean> {
    const rtc = loadWebRtc();
    if (!rtc) {
      return false;
    }
    const forceRelay = mode !== 'standard' || relayOnly;
    await this.openPeerConnection(rtc, readCapability, forceRelay);
    this.callbacks.onStateChanged?.('connecting');
    return true;
  }

  async acceptIncoming(
    readCapability: string,
    mode: ProtectionMode,
    relayOnly: boolean,
    offerSdp: string,
  ): Promise<boolean> {
    const rtc = loadWebRtc();
    if (!rtc) {
      return false;
    }
    const forceRelay = mode !== 'standard' || relayOnly;
    const pc = await this.openPeerConnection(rtc, readCapability, forceRelay);
    await pc.setRemoteDescription(new rtc.RTCSessionDescription({ type: 'offer', sdp: offerSdp }));
    const answer = await pc.createAnswer();
    answer.sdp = tuneSdpForStage(answer.sdp, this.qualityCtrl.stage);
    await pc.setLocalDescription(answer);
    await this.callbacks.sendSignal(this.routeId, {
      action: 'answer',
      callId: this.callId,
      sdp: answer.sdp,
    });
    this.callbacks.onStateChanged?.('connecting');
    return true;
  }

  async handleRemoteSignal(signal: CallSignalPayload): Promise<void> {
    const rtc = loadWebRtc();
    if (signal.action === 'end') {
      this.close(false);
      this.callbacks.onRemoteEnded?.(signal.callId);
      return;
    }
    if (signal.action === 'quality' && signal.hint) {
      const hint = decodeQualityHint(signal.hint);
      if (hint) {
        const decision = this.qualityCtrl.onRemoteHint(hint);
        if (decision.changed) {
          await this.applyStageToSenders();
        }
      }
      return;
    }
    if (!this.pc || !rtc) {
      return;
    }
    if (signal.action === 'offer' && signal.sdp) {
      await this.pc.setRemoteDescription(new rtc.RTCSessionDescription({ type: 'offer', sdp: signal.sdp }));
      const answer = await this.pc.createAnswer();
      answer.sdp = tuneSdpForStage(answer.sdp, this.qualityCtrl.stage);
      await this.pc.setLocalDescription(answer);
      await this.callbacks.sendSignal(this.routeId, {
        action: 'answer',
        callId: this.callId,
        sdp: answer.sdp,
      });
      await this.applyStageToSenders();
    } else if (signal.action === 'answer' && signal.sdp) {
      await this.pc.setRemoteDescription(new rtc.RTCSessionDescription({ type: 'answer', sdp: signal.sdp }));
      await this.applyStageToSenders();
    } else if (signal.action === 'ice' && signal.candidate) {
      await this.pc.addIceCandidate(new rtc.RTCIceCandidate(signal.candidate)).catch(() => undefined);
    }
  }

  setMuted(muted: boolean): void {
    this.stream?.getAudioTracks().forEach((t) => {
      t.enabled = !muted;
    });
  }

  setVideoEnabled(enabled: boolean): void {
    this.stream?.getVideoTracks().forEach((t) => {
      t.enabled = enabled && !this.qualityCtrl.stage.audioOnly;
    });
  }

  flipCamera(): void {
    this.stream?.getVideoTracks().forEach((t) => {
      t._switchCamera?.();
    });
  }

  async setQualityPreset(preset: CallQualityPreset): Promise<void> {
    this.preset = preset;
    const decision = this.qualityCtrl.setUserPreset(preset);
    if (decision.changed) {
      await this.applyStageToSenders();
    }
  }

  private async applyStageToSenders(): Promise<void> {
    const profile = this.qualityCtrl.stage;
    this.callbacks.onStageChanged?.(profile.id);
    if (!this.pc) {
      return;
    }
    const videoParams = buildVideoSenderParams(profile);
    for (const sender of this.pc.getSenders()) {
      if (!sender.track) {
        continue;
      }
      if (sender.track.kind === 'video') {
        sender.track.enabled = videoParams.active;
        const p = sender.getParameters();
        if (p.encodings && p.encodings[0]) {
          p.encodings[0].maxBitrate = videoParams.maxBitrate;
          p.encodings[0].maxFramerate = videoParams.maxFramerate;
          p.encodings[0].scaleResolutionDownBy = videoParams.scaleResolutionDownBy;
          await sender.setParameters(p).catch(() => undefined);
        }
      }
    }
  }

  private startAdaptiveTelemetry(): void {
    if (this.statsTimer || !this.pc?.getStats) {
      return;
    }
    this.statsTimer = setInterval(() => {
      if (!this.pc?.getStats) {
        return;
      }
      void this.pc.getStats().then(async (report) => {
        let availableKbps = 500;
        let packetLossPct = 0;
        let rttMs = 80;
        report.forEach((stat) => {
          if (stat.type === 'candidate-pair' && stat.state === 'succeeded') {
            if (typeof stat.availableOutgoingBitrate === 'number') {
              availableKbps = stat.availableOutgoingBitrate / 1000;
            }
            if (typeof stat.currentRoundTripTime === 'number') {
              rttMs = stat.currentRoundTripTime * 1000;
            }
          }
          if (stat.type === 'remote-inbound-rtp' && typeof stat.fractionLost === 'number') {
            packetLossPct = Math.max(packetLossPct, stat.fractionLost * 100);
          }
        });
        const sample = { availableKbps, packetLossPct, rttMs };
        if (this.preset === 'auto') {
          const decision = this.qualityCtrl.onLocalSample(sample);
          if (decision.changed) {
            await this.applyStageToSenders();
          }
        }
        const hint = encodeQualityHint(sample, this.qualityCtrl.stage.id);
        void this.callbacks
          .sendSignal(this.routeId, { action: 'quality', callId: this.callId, hint })
          .catch(() => undefined);
      }).catch(() => undefined);
    }, 3000);
  }

  close(notifyPeer = true): void {
    if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    if (notifyPeer) {
      void this.callbacks
        .sendSignal(this.routeId, { action: 'end', callId: this.callId })
        .catch(() => undefined);
    }
    try {
      this.pc?.close();
    } catch {
      // ignore close errors
    }
    this.stream?.getTracks().forEach((t) => {
      try {
        t.stop();
      } catch {
        // ignore stop errors
      }
    });
    this.pc = null;
    this.stream = null;
  }
}
