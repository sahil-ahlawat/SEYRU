import { validateTurnUri } from '../api/endpointPolicy';
import type { ProtectionMode } from '../native/types';
export {
  AdaptiveQualityController,
  CALL_QUALITY_STAGES,
  buildOpusFmtp,
  buildVideoSenderParams,
  classifyNetworkSample,
  decodeQualityHint,
  encodeQualityHint,
  getQualityProfile,
  tuneSdpForStage,
  type AdaptiveDecision,
  type CallQualityPreset,
  type CallQualityProfile,
  type CallQualityStageId,
  type NetworkTelemetrySample,
  type QualityHintMessage,
} from './adaptiveQuality';

/**
 * Relay-only WebRTC policy (S04 / T06) + bandwidth-efficient 360p / Opus-DTX optimization.
 * Prevents local host & server-reflexive candidates from leaking client IP addresses by default.
 * Optional Standard-only direct P2P remains disabled behind an explicit release flag.
 */
export interface IceServerConfig {
  urls: string[];
  username?: string;
  credential?: string;
}

export interface WebRTCConfiguration {
  iceServers: IceServerConfig[];
  iceTransportPolicy: 'relay' | 'all';
  bundlePolicy: 'max-bundle';
  rtcpMuxPolicy: 'require';
}

export const DIRECT_P2P_RELEASE_FLAG_DEFAULT = false;

export const ADAPTIVE_VIDEO_PROFILE = {
  width: 640,
  height: 360,
  minFps: 15,
  maxFps: 24,
  minBitrateBps: 250_000,
  startBitrateBps: 400_000,
  maxBitrateBps: 600_000,
  audioFallbackThresholdBps: 150_000,
  opusMaxAverageBitrateBps: 32_000,
} as const;

export interface DirectCallConsent {
  releaseFlagEnabled: boolean;
  callerMode: ProtectionMode;
  peerMode: ProtectionMode;
  callerConsented: boolean;
  peerConsented: boolean;
  ipWarningAcknowledged: boolean;
}

export interface CallTransportDecision {
  iceTransportPolicy: 'relay' | 'all';
  allowDirectCandidates: boolean;
  mustTerminateForRelayRestart: boolean;
  ipExposureWarningRequired: boolean;
}

const MODE_RANK: Record<ProtectionMode, number> = {
  standard: 0,
  high: 1,
  maximum: 2,
};

/**
 * Resolves the effective conversation protection mode across two participants:
 * the stricter participant policy ALWAYS wins (Section 12).
 */
export function resolveStrictestMode(
  localMode: ProtectionMode,
  peerMode: ProtectionMode,
): ProtectionMode {
  return MODE_RANK[localMode] >= MODE_RANK[peerMode] ? localMode : peerMode;
}

export interface ModeNegotiationDecision {
  accepted: boolean;
  effectiveMode: ProtectionMode;
  mustTerminateDirectConnections: boolean;
  mustPurgePersistentOutbox: boolean;
  reason?: string;
}

/**
 * Validates an authenticated mode negotiation transition and enforces anti-downgrade,
 * direct P2P termination on upgrade, and Maximum-mode no-persistence guarantees.
 */
export function evaluateModeNegotiation(
  previousEffectiveMode: ProtectionMode,
  nextLocalMode: ProtectionMode,
  nextPeerMode: ProtectionMode,
  peerAuthenticated: boolean,
  explicitMutualDowngradeConsent = false,
): ModeNegotiationDecision {
  if (!peerAuthenticated) {
    return {
      accepted: false,
      effectiveMode: previousEffectiveMode,
      mustTerminateDirectConnections: previousEffectiveMode !== 'standard',
      mustPurgePersistentOutbox: previousEffectiveMode === 'maximum',
      reason: 'unauthenticated_mode_negotiation',
    };
  }
  const agreed = resolveStrictestMode(nextLocalMode, nextPeerMode);
  if (MODE_RANK[agreed] < MODE_RANK[previousEffectiveMode] && !explicitMutualDowngradeConsent) {
    // Reject silent downgrade attempts; keep stricter prior mode enforced (fail closed).
    return {
      accepted: false,
      effectiveMode: previousEffectiveMode,
      mustTerminateDirectConnections: previousEffectiveMode !== 'standard',
      mustPurgePersistentOutbox: previousEffectiveMode === 'maximum',
      reason: 'downgrade_rejected',
    };
  }
  return {
    accepted: true,
    effectiveMode: agreed,
    mustTerminateDirectConnections: agreed !== 'standard',
    mustPurgePersistentOutbox: agreed === 'maximum',
  };
}

export function resolveCallTransportPolicy(consent: DirectCallConsent): CallTransportDecision {
  const strictProtectedMode =
    consent.callerMode !== 'standard' || consent.peerMode !== 'standard';
  const permitted =
    consent.releaseFlagEnabled === true &&
    !strictProtectedMode &&
    consent.callerConsented &&
    consent.peerConsented &&
    consent.ipWarningAcknowledged;

  if (!permitted) {
    return {
      iceTransportPolicy: 'relay',
      allowDirectCandidates: false,
      mustTerminateForRelayRestart: strictProtectedMode,
      ipExposureWarningRequired: false,
    };
  }
  return {
    iceTransportPolicy: 'all',
    allowDirectCandidates: true,
    mustTerminateForRelayRestart: false,
    ipExposureWarningRequired: true,
  };
}

export function buildWebRTCConfig(
  turnServers: IceServerConfig[],
  transportDecision: CallTransportDecision = {
    iceTransportPolicy: 'relay',
    allowDirectCandidates: false,
    mustTerminateForRelayRestart: false,
    ipExposureWarningRequired: false,
  },
): WebRTCConfiguration {
  const filteredServers: IceServerConfig[] = [];
  for (const s of turnServers) {
    const validUrls = s.urls.filter((u) => validateTurnUri(u));
    if (validUrls.length > 0) {
      const entry: IceServerConfig = { urls: validUrls };
      if (s.username !== undefined) {
        entry.username = s.username;
      }
      if (s.credential !== undefined) {
        entry.credential = s.credential;
      }
      filteredServers.push(entry);
    }
  }
  if (filteredServers.length === 0) {
    throw new Error('No authorized coturn.varjiis.com TURN URIs supplied.');
  }

  return {
    iceServers: filteredServers,
    iceTransportPolicy: transportDecision.allowDirectCandidates ? 'all' : 'relay',
    bundlePolicy: 'max-bundle',
    rtcpMuxPolicy: 'require',
  };
}

export function filterIceCandidateForRelay(candidateLine: string, relayOnly = true): string | null {
  if (!relayOnly) {
    return candidateLine;
  }
  const lower = candidateLine.toLowerCase();
  if (lower.includes(' typ relay ') || lower.endsWith(' typ relay')) {
    return candidateLine;
  }
  return null;
}

export function selectVideoBitrateProfile(estimatedBandwidthBps: number): {
  audioOnlyFallback: boolean;
  targetVideoBps: number;
  targetFps: number;
  width: number;
  height: number;
} {
  if (estimatedBandwidthBps < ADAPTIVE_VIDEO_PROFILE.audioFallbackThresholdBps) {
    return {
      audioOnlyFallback: true,
      targetVideoBps: 0,
      targetFps: 0,
      width: 0,
      height: 0,
    };
  }
  const clamped = Math.min(
    ADAPTIVE_VIDEO_PROFILE.maxBitrateBps,
    Math.max(ADAPTIVE_VIDEO_PROFILE.minBitrateBps, Math.round(estimatedBandwidthBps)),
  );
  const fps = clamped >= 450_000 ? ADAPTIVE_VIDEO_PROFILE.maxFps : ADAPTIVE_VIDEO_PROFILE.minFps;
  return {
    audioOnlyFallback: false,
    targetVideoBps: clamped,
    targetFps: fps,
    width: ADAPTIVE_VIDEO_PROFILE.width,
    height: ADAPTIVE_VIDEO_PROFILE.height,
  };
}

/**
 * Optimizes SDP for Opus DTX + adaptive 360p (250-600 kbps) and strips direct host/srflx candidates
 * whenever relay-only mode is active.
 */
export function tuneCallSDP(sdp: string, relayOnly = true): string {
  const lines = sdp.split(/\r?\n/);
  const out: string[] = [];
  let inVideoSection = false;
  let videoBLineInserted = false;

  for (const line of lines) {
    if (relayOnly && line.startsWith('a=candidate:') && !filterIceCandidateForRelay(line, true)) {
      continue;
    }

    if (line.startsWith('m=')) {
      inVideoSection = line.startsWith('m=video ');
      videoBLineInserted = false;
      out.push(line);
      continue;
    }

    if (inVideoSection && line.startsWith('c=') && !videoBLineInserted) {
      out.push(line);
      out.push(`b=AS:${Math.round(ADAPTIVE_VIDEO_PROFILE.maxBitrateBps / 1000)}`);
      videoBLineInserted = true;
      continue;
    }

    if (inVideoSection && line.startsWith('b=AS:')) {
      videoBLineInserted = true;
      out.push(`b=AS:${Math.round(ADAPTIVE_VIDEO_PROFILE.maxBitrateBps / 1000)}`);
      continue;
    }

    if (line.startsWith('a=fmtp:') && line.includes('minptime=')) {
      let next = line;
      if (!next.includes('usedtx=')) {
        next += ';usedtx=1';
      }
      if (!next.includes('maxaveragebitrate=')) {
        next += `;maxaveragebitrate=${ADAPTIVE_VIDEO_PROFILE.opusMaxAverageBitrateBps}`;
      }
      out.push(next);
      continue;
    }

    out.push(line);
  }
  return out.join('\r\n');
}
