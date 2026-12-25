import { SeyruSyncCoordinator } from '../src/api/syncCoordinator';
import { SeyruWebRtcSession } from '../src/calls/webrtcEngine';
import type { SeyruSecurityBridge } from '../src/native/SeyruSecurityBridge';

describe('WebRTC call signaling sequence', () => {
  test('enforces createCall -> invite -> acceptCall before issueTurn', async () => {
    const events: string[] = [];

    const mockBridge = {
      pairLab: false,
      getMuxSubscriptions: jest.fn().mockResolvedValue([
        { routeId: 'caller-route', readCapability: 'read-cap-caller', cursorSeq: 0, liveOnly: false },
      ]),
      prepareOutgoingSignalEnvelope: jest.fn().mockImplementation(
        async (routeId: string, kind: string, bodyText: string) => {
          const parsed = JSON.parse(bodyText) as { action: string };
          events.push(`signal:${parsed.action}`);
          return {
            routeId,
            peerRouteId: 'callee-route',
            writeCapability: 'write-cap-peer',
            envelopeBase64: 'ZW52',
            ciphertextType: 2,
            liveOnly: true,
            messageHandle: 'h1',
          };
        },
      ),
    } as unknown as SeyruSecurityBridge;

    const coord = new SeyruSyncCoordinator(
      mockBridge,
      {},
      'https://seyruu-api.varjiis.com',
      false,
      () => ({
        close: () => undefined,
        send: () => undefined,
        readyState: 1,
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
      }),
    );

    jest.spyOn(coord.gateway, 'postEnvelope').mockImplementation(async (_cap, routeId, deliveryId) => ({
      routeId,
      deliveryId,
      seq: 1,
      deduped: false,
      expiresAtUtc: new Date().toISOString(),
    }));
    jest.spyOn(coord.gateway, 'createCall').mockImplementation(async (cap, caller, callee) => {
      expect(cap).toBe('read-cap-caller');
      expect(caller).toBe('caller-route');
      expect(callee).toBe('callee-route');
      events.push('server:createCall');
      return { callId: 'call-123', status: 'ringing', expiresAtUtc: new Date().toISOString() };
    });
    jest.spyOn(coord.gateway, 'acceptCall').mockImplementation(async (cap, callId, routeId) => {
      expect(cap).toBe('read-cap-caller');
      expect(callId).toBe('call-123');
      expect(routeId).toBe('caller-route');
      events.push('server:acceptCall');
      return { callId, status: 'accepted', expiresAtUtc: new Date().toISOString() };
    });

    await coord.startForeground(7);
    const callId = await coord.initiateServerCall('caller-route', true, 7);
    expect(callId).toBe('call-123');
    const accepted = await coord.acceptServerCall('caller-route', 'call-123');
    expect(accepted).toBe(true);

    // Must ping (when peerRouteId unknown) -> createCall -> invite -> acceptCall
    expect(events).toEqual([
      'signal:ping',
      'server:createCall',
      'signal:invite',
      'server:acceptCall',
    ]);

    // Subsequent calls reuse cached peerRouteId with zero ping
    events.length = 0;
    const callId2 = await coord.initiateServerCall('caller-route', false, 7);
    expect(callId2).toBe('call-123');
    expect(events).toEqual(['server:createCall', 'signal:invite']);

    coord.stopForeground();
  });

  test('SeyruWebRtcSession degrades cleanly when react-native-webrtc is absent in headless tests', async () => {
    const sendSignal = jest.fn().mockResolvedValue(undefined);
    const session = new SeyruWebRtcSession(
      { issueTurn: jest.fn() } as never,
      { sendSignal },
      'r1',
      'c1',
      true,
    );
    await expect(session.prepareIncoming('read', 'standard', false)).resolves.toBe(false);
    await expect(session.startOutgoing('read', 'standard', false)).resolves.toBe(false);
    await expect(session.handleRemoteSignal({ action: 'end', callId: 'c1' })).resolves.toBeUndefined();
    expect(session.currentStage).toBe('balanced_video');
  });
});
