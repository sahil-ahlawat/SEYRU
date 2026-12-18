import { validateTurnUri } from '../api/endpointPolicy';

/**
 * WebRTC relay-only enforcement & SDP/ICE candidate filtering (S04 / P07 / T06).
 * Relay-only ICE is enforced unconditionally for all calls on the OCI deployment.
 */
export interface IceServerConfig {
  urls: string[];
  username: string;
  credential: string;
}

export interface WebRTCConfiguration {
  iceTransportPolicy: 'relay';
  iceServers: IceServerConfig[];
}

export function buildWebRTCConfig(turnServers: IceServerConfig[]): WebRTCConfiguration {
  const sanitized = turnServers
    .map((srv) => ({
      ...srv,
      urls: srv.urls.filter((u) => validateTurnUri(u)),
    }))
    .filter((srv) => srv.urls.length > 0);

  return {
    iceTransportPolicy: 'relay',
    iceServers: sanitized,
  };
}

/**
 * Filters outgoing/incoming ICE candidate strings when relay-only mode is active
 * to guarantee host and server-reflexive IP addresses never leak in signaling.
 */
export function filterIceCandidateForRelay(candidateLine: string, relayOnly = true): string | null {
  if (!relayOnly) {
    return candidateLine;
  }
  const lower = candidateLine.toLowerCase();
  if (lower.includes(' typ relay')) {
    return candidateLine;
  }
  return null;
}

export const PRIVACY_HOLD_TIMEOUT_SECONDS = 15;
