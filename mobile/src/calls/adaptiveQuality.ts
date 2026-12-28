/**
 * Multi-stage adaptive audio & video quality engine for low-bandwidth and mobile networks.
 *
 * Jointly negotiates effective call quality from BOTH endpoints' measured network telemetry
 * (effective stage = min(localStage, remoteStage, userCap)) with asymmetric hysteresis:
 * - Downgrades immediately on congestion/packet-loss spikes to keep speech intelligible.
 * - Upgrades smoothly only after consecutive healthy samples to prevent oscillation.
 */

export type CallQualityStageId =
  | 'ultra_low_audio'
  | 'low_audio'
  | 'saver_video'
  | 'balanced_video'
  | 'hd_video'
  | 'full_hd';

export type CallQualityPreset = 'auto' | 'low_audio' | 'saver_video' | 'balanced_video' | 'hd_video';

export interface NetworkTelemetrySample {
  /** Estimated available uplink/downlink bitrate in kbps. */
  availableKbps: number;
  /** Packet loss percentage (0..100). */
  packetLossPct: number;
  /** Smoothed round-trip time in milliseconds. */
  rttMs: number;
}

export interface CallQualityProfile {
  id: CallQualityStageId;
  rank: number;
  label: string;
  shortLabel: string;
  audioOnly: boolean;
  opusBitrateBps: number;
  opusPtimeMs: 20 | 40 | 60;
  opusDtx: boolean;
  opusFec: boolean;
  jitterBufferMs: number;
  videoWidth: number;
  videoHeight: number;
  videoFps: number;
  videoMaxBitrateBps: number;
  degradationPreference: 'maintain-framerate' | 'balanced' | 'maintain-resolution';
  minAvailableKbps: number;
  maxLossPct: number;
  maxRttMs: number;
}

export const CALL_QUALITY_STAGES: readonly CallQualityProfile[] = [
  {
    id: 'ultra_low_audio',
    rank: 0,
    label: 'Ultra-low audio · 2G / patchy',
    shortLabel: 'Ultra-low',
    audioOnly: true,
    opusBitrateBps: 24_000,
    opusPtimeMs: 20,
    opusDtx: false,
    opusFec: true,
    jitterBufferMs: 140,
    videoWidth: 0,
    videoHeight: 0,
    videoFps: 0,
    videoMaxBitrateBps: 0,
    degradationPreference: 'maintain-framerate',
    minAvailableKbps: 0,
    maxLossPct: 100,
    maxRttMs: 10_000,
  },
  {
    id: 'low_audio',
    rank: 1,
    label: 'Audio saver · weak network',
    shortLabel: 'Audio',
    audioOnly: true,
    opusBitrateBps: 28_000,
    opusPtimeMs: 20,
    opusDtx: false,
    opusFec: true,
    jitterBufferMs: 100,
    videoWidth: 0,
    videoHeight: 0,
    videoFps: 0,
    videoMaxBitrateBps: 0,
    degradationPreference: 'maintain-framerate',
    minAvailableKbps: 40,
    maxLossPct: 15,
    maxRttMs: 600,
  },
  {
    id: 'saver_video',
    rank: 2,
    label: 'Data saver · 180p',
    shortLabel: '180p',
    audioOnly: false,
    opusBitrateBps: 32_000,
    opusPtimeMs: 20,
    opusDtx: false,
    opusFec: true,
    jitterBufferMs: 80,
    videoWidth: 320,
    videoHeight: 180,
    videoFps: 10,
    videoMaxBitrateBps: 140_000,
    degradationPreference: 'maintain-framerate',
    minAvailableKbps: 110,
    maxLossPct: 8,
    maxRttMs: 380,
  },
  {
    id: 'balanced_video',
    rank: 3,
    label: 'Balanced · 360p',
    shortLabel: '360p',
    audioOnly: false,
    opusBitrateBps: 40_000,
    opusPtimeMs: 20,
    opusDtx: false,
    opusFec: true,
    jitterBufferMs: 60,
    videoWidth: 640,
    videoHeight: 360,
    videoFps: 18,
    videoMaxBitrateBps: 420_000,
    degradationPreference: 'balanced',
    minAvailableKbps: 280,
    maxLossPct: 5,
    maxRttMs: 260,
  },
  {
    id: 'hd_video',
    rank: 4,
    label: 'HD · 540p',
    shortLabel: '540p',
    audioOnly: false,
    opusBitrateBps: 48_000,
    opusPtimeMs: 20,
    opusDtx: true,
    opusFec: true,
    jitterBufferMs: 45,
    videoWidth: 960,
    videoHeight: 540,
    videoFps: 24,
    videoMaxBitrateBps: 950_000,
    degradationPreference: 'maintain-resolution',
    minAvailableKbps: 700,
    maxLossPct: 3,
    maxRttMs: 180,
  },
  {
    id: 'full_hd',
    rank: 5,
    label: 'High HD · 720p',
    shortLabel: '720p',
    audioOnly: false,
    opusBitrateBps: 64_000,
    opusPtimeMs: 20,
    opusDtx: true,
    opusFec: true,
    jitterBufferMs: 35,
    videoWidth: 1280,
    videoHeight: 720,
    videoFps: 30,
    // Capped at 1.4 Mbps to leave headroom inside coturn max-bps=1500000.
    videoMaxBitrateBps: 1_400_000,
    degradationPreference: 'maintain-resolution',
    minAvailableKbps: 1_300,
    maxLossPct: 2,
    maxRttMs: 130,
  },
] as const;

export function getQualityProfile(stageId: CallQualityStageId): CallQualityProfile {
  return CALL_QUALITY_STAGES.find((s) => s.id === stageId) ?? CALL_QUALITY_STAGES[0]!;
}

/** Classifies a single network sample into the highest safe stage it can sustain. */
export function classifyNetworkSample(
  sample: NetworkTelemetrySample,
  allowVideo = true,
): CallQualityProfile {
  const kbps = Number.isFinite(sample.availableKbps) ? Math.max(0, sample.availableKbps) : 0;
  const loss = Number.isFinite(sample.packetLossPct) ? Math.max(0, Math.min(100, sample.packetLossPct)) : 100;
  const rtt = Number.isFinite(sample.rttMs) ? Math.max(0, sample.rttMs) : 10_000;

  let best = CALL_QUALITY_STAGES[0]!;
  for (const stage of CALL_QUALITY_STAGES) {
    if (!allowVideo && !stage.audioOnly) {
      continue;
    }
    if (kbps >= stage.minAvailableKbps && loss <= stage.maxLossPct && rtt <= stage.maxRttMs) {
      best = stage;
    }
  }
  return best;
}

export interface QualityHintMessage {
  t: 'q';
  /** Stage rank 0..5 suggested by sender. */
  s: number;
  /** Estimated available kbps (rounded integer). */
  b: number;
  /** Packet loss percentage (0..100). */
  l: number;
  /** RTT in ms. */
  r: number;
}

export function encodeQualityHint(sample: NetworkTelemetrySample, stage: CallQualityStageId): string {
  const profile = getQualityProfile(stage);
  const msg: QualityHintMessage = {
    t: 'q',
    s: profile.rank,
    b: Math.max(0, Math.round(sample.availableKbps)),
    l: Math.max(0, Math.min(100, Math.round(sample.packetLossPct))),
    r: Math.max(0, Math.round(sample.rttMs)),
  };
  return JSON.stringify(msg);
}

export function decodeQualityHint(raw: string): QualityHintMessage | null {
  if (!raw || raw.length > 96) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<QualityHintMessage>;
    if (
      parsed.t !== 'q' ||
      typeof parsed.s !== 'number' ||
      !Number.isInteger(parsed.s) ||
      parsed.s < 0 ||
      parsed.s >= CALL_QUALITY_STAGES.length ||
      typeof parsed.b !== 'number' ||
      typeof parsed.l !== 'number' ||
      typeof parsed.r !== 'number'
    ) {
      return null;
    }
    return parsed as QualityHintMessage;
  } catch {
    return null;
  }
}

export interface AdaptiveDecision {
  stage: CallQualityProfile;
  changed: boolean;
  reason: 'initial' | 'downgrade_fast' | 'upgrade_stable' | 'peer_limited' | 'user_cap' | 'steady';
  videoPausedForBandwidth: boolean;
}

export class AdaptiveQualityController {
  private current: CallQualityProfile;
  private localStage: CallQualityProfile;
  private peerStage: CallQualityProfile;
  private userCap: CallQualityPreset = 'auto';
  private healthyStreak = 0;
  private lastUpgradeAtMs = 0;

  constructor(
    private readonly allowVideo: boolean,
    private readonly upgradeStreakRequired = 3,
    private readonly upgradeCooldownMs = 5_000,
    initialStage: CallQualityStageId = allowVideo ? 'balanced_video' : 'low_audio',
  ) {
    const profile = getQualityProfile(initialStage);
    this.current = profile;
    this.localStage = profile;
    this.peerStage = CALL_QUALITY_STAGES[CALL_QUALITY_STAGES.length - 1]!;
  }

  get stage(): CallQualityProfile {
    return this.current;
  }

  setUserPreset(preset: CallQualityPreset, nowMs = Date.now()): AdaptiveDecision {
    this.userCap = preset;
    return this.reconcile(nowMs, 'user_cap');
  }

  onLocalSample(sample: NetworkTelemetrySample, nowMs = Date.now()): AdaptiveDecision {
    this.localStage = classifyNetworkSample(sample, this.allowVideo);
    return this.reconcile(nowMs, 'local');
  }

  onRemoteHint(hint: QualityHintMessage, nowMs = Date.now()): AdaptiveDecision {
    this.peerStage = CALL_QUALITY_STAGES[hint.s] ?? CALL_QUALITY_STAGES[0]!;
    return this.reconcile(nowMs, 'peer');
  }

  private capRank(): number {
    if (this.userCap === 'auto') {
      return CALL_QUALITY_STAGES[CALL_QUALITY_STAGES.length - 1]!.rank;
    }
    return getQualityProfile(this.userCap).rank;
  }

  private reconcile(nowMs: number, source: 'local' | 'peer' | 'user_cap'): AdaptiveDecision {
    const cap = this.capRank();
    const videoCap = this.allowVideo ? cap : Math.min(cap, getQualityProfile('low_audio').rank);
    const targetRank = Math.min(this.localStage.rank, this.peerStage.rank, videoCap);
    const target = CALL_QUALITY_STAGES[targetRank]!;

    // Immediate downgrade when either side degrades or user lowers cap.
    if (target.rank < this.current.rank) {
      this.healthyStreak = 0;
      this.current = target;
      const reason =
        source === 'user_cap'
          ? 'user_cap'
          : this.peerStage.rank < this.localStage.rank
            ? 'peer_limited'
            : 'downgrade_fast';
      return {
        stage: this.current,
        changed: true,
        reason,
        videoPausedForBandwidth: this.allowVideo && this.current.audioOnly,
      };
    }

    if (target.rank === this.current.rank) {
      this.healthyStreak = 0;
      return {
        stage: this.current,
        changed: false,
        reason: 'steady',
        videoPausedForBandwidth: this.allowVideo && this.current.audioOnly,
      };
    }

    // Immediate apply when user raises cap, otherwise require healthy streak + cooldown.
    if (source === 'user_cap') {
      this.current = target;
      this.lastUpgradeAtMs = nowMs;
      this.healthyStreak = 0;
      return {
        stage: this.current,
        changed: true,
        reason: 'user_cap',
        videoPausedForBandwidth: this.allowVideo && this.current.audioOnly,
      };
    }

    this.healthyStreak += 1;
    const cooldownOk = nowMs - this.lastUpgradeAtMs >= this.upgradeCooldownMs;
    if (this.healthyStreak >= this.upgradeStreakRequired && cooldownOk) {
      // Step up smoothly one stage at a time so bitrate never spikes violently.
      const nextRank = Math.min(target.rank, this.current.rank + 1);
      this.current = CALL_QUALITY_STAGES[nextRank]!;
      this.lastUpgradeAtMs = nowMs;
      this.healthyStreak = 0;
      return {
        stage: this.current,
        changed: true,
        reason: 'upgrade_stable',
        videoPausedForBandwidth: this.allowVideo && this.current.audioOnly,
      };
    }

    return {
      stage: this.current,
      changed: false,
      reason: 'steady',
      videoPausedForBandwidth: this.allowVideo && this.current.audioOnly,
    };
  }
}

/** Builds WebRTC RTCRtpSender encoding parameters for the active quality stage. */
export function buildVideoSenderParams(profile: CallQualityProfile): {
  active: boolean;
  maxBitrate: number;
  maxFramerate: number;
  scaleResolutionDownBy: number;
  degradationPreference: CallQualityProfile['degradationPreference'];
} {
  if (profile.audioOnly || profile.videoHeight <= 0) {
    return {
      active: false,
      maxBitrate: 0,
      maxFramerate: 0,
      scaleResolutionDownBy: 4,
      degradationPreference: 'maintain-framerate',
    };
  }
  const scale =
    profile.videoHeight >= 720 ? 1 : profile.videoHeight >= 540 ? 1.33 : profile.videoHeight >= 360 ? 2 : 4;
  return {
    active: true,
    maxBitrate: profile.videoMaxBitrateBps,
    maxFramerate: profile.videoFps,
    scaleResolutionDownBy: scale,
    degradationPreference: profile.degradationPreference,
  };
}

/** Builds Opus fmtp string with DTX, in-band FEC, mono voice focus, and target bitrate. */
export function buildOpusFmtp(profile: CallQualityProfile): string {
  return [
    `minptime=${profile.opusPtimeMs}`,
    `useinbandfec=${profile.opusFec ? 1 : 0}`,
    `usedtx=${profile.opusDtx ? 1 : 0}`,
    'stereo=0',
    'cbr=0',
    `maxaveragebitrate=${profile.opusBitrateBps}`,
    `maxplaybackrate=${profile.opusBitrateBps <= 16_000 ? 16_000 : 48_000}`,
  ].join(';');
}

/** Rewrites SDP media lines to enforce the active low-bandwidth audio/video stage. */
export function tuneSdpForStage(sdp: string, profile: CallQualityProfile): string {
  const lines = sdp.split(/\r?\n/);
  const out: string[] = [];
  let section: 'audio' | 'video' | 'other' = 'other';
  let bLineSet = false;

  for (const line of lines) {
    if (line.startsWith('m=')) {
      section = line.startsWith('m=video ') ? 'video' : line.startsWith('m=audio ') ? 'audio' : 'other';
      bLineSet = false;
      out.push(line);
      continue;
    }

    if (section === 'video' && line.startsWith('c=') && !bLineSet && !profile.audioOnly) {
      out.push(line);
      out.push(`b=AS:${Math.max(100, Math.round(profile.videoMaxBitrateBps / 1000))}`);
      bLineSet = true;
      continue;
    }

    if (section === 'video' && line.startsWith('b=AS:')) {
      bLineSet = true;
      if (!profile.audioOnly) {
        out.push(`b=AS:${Math.max(100, Math.round(profile.videoMaxBitrateBps / 1000))}`);
      }
      continue;
    }

    if (section === 'audio' && line.startsWith('a=fmtp:') && line.includes('minptime=')) {
      const payloadType = line.split(' ')[0];
      out.push(`${payloadType} ${buildOpusFmtp(profile)}`);
      continue;
    }

    if (section === 'audio' && line.startsWith('a=ptime:')) {
      out.push(`a=ptime:${profile.opusPtimeMs}`);
      continue;
    }

    out.push(line);
  }
  return out.join('\r\n');
}
