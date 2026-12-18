import type { ProtectionMode } from '../native/types';

/**
 * WebRTC relay-only enforcement & SDP/ICE candidate filtering (S04 / P07 / T06).
 */
export interface IceServerConfig {
  urls: string[];
  username: string;
  credential: string;
}

export interface WebRTCConfiguration {
  iceTransportPolicy: 'relay' | 'all';
  iceServers: IceServerConfig[];
}

export function buildWebRTCConfig(
  mode: ProtectionMode,
  userRelayDefault: boolean,
  mutualDirectConsent: boolean,
  turnServers: IceServerConfig[],
): WebRTCConfiguration {
  // Maximum mode ALWAYS enforces relay-only with zero direct fallback (S04)
  const enforceRelay = mode === 'maximum' || userRelayDefault || !mutualDirectConsent;
  return {
    iceTransportPolicy: enforceRelay ? 'relay' : 'all',
    iceServers: turnServers,
  };
}

/**
 * Filters outgoing/incoming ICE candidate strings when relay-only mode is active
 * to guarantee host and server-reflexive IP addresses never leak in signaling.
 */
export function filterIceCandidateForRelay(candidateLine: string, relayOnly: boolean): string | null {
  if (!relayOnly) {
    return candidateLine;
  }
  const lower = candidateLine.toLowerCase();
  if (lower.includes(' typ relay')) {
    return candidateLine;
  }
  // Suppress typ host, typ srflx, typ prflx
  return null;
}

export const PRIVACY_HOLD_TIMEOUT_SECONDS = 15;
