import React from 'react';
import renderer from 'react-test-renderer';
import { Image } from 'react-native';
import { SeyruSyncCoordinator } from '../src/api/syncCoordinator';
import { Avatar } from '../src/components/Avatar';
import { ContactDetailsScreen } from '../src/screens/ContactDetailsScreen';
import type { SeyruSecurityBridge } from '../src/native/SeyruSecurityBridge';
import type { OpaqueContactSummary } from '../src/native/types';

jest.mock('react-native-safe-area-context', () => {
  const ReactActual = require('react');
  return {
    SafeAreaProvider: ({ children }: { children: React.ReactNode }) =>
      ReactActual.createElement(ReactActual.Fragment, null, children),
    SafeAreaView: ({ children }: { children: React.ReactNode }) =>
      ReactActual.createElement(ReactActual.Fragment, null, children),
  };
});

describe('E2EE profile photo & name sharing with privacy toggles', () => {
  test('Avatar renders local JPEG data URI and rejects remote HTTP URLs', () => {
    const sample = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
    let tree!: renderer.ReactTestRenderer;
    renderer.act(() => {
      tree = renderer.create(React.createElement(Avatar, { alias: 'Mira', photoUri: sample, size: 48 }));
    });
    expect(tree.root.findAllByType(Image)).toHaveLength(1);
    renderer.act(() => {
      tree.update(React.createElement(Avatar, { alias: 'Mira', photoUri: 'https://evil.example/a.png', size: 48 }));
    });
    expect(tree.root.findAllByType(Image)).toHaveLength(0);
    renderer.act(() => { tree.unmount(); });
  });

  test('broadcastProfile honors privacy toggles and skips blocked/identity-changed contacts', async () => {
    const contacts: OpaqueContactSummary[] = [
      {
        routeId: 'r-ok',
        localAlias: 'Mira',
        verified: true,
        identityChanged: false,
        blocked: false,
        unreadCount: 0,
        unreadKind: 'none',
        strictestMode: 'standard',
      },
      {
        routeId: 'r-blocked',
        localAlias: 'Blocked',
        verified: true,
        identityChanged: false,
        blocked: true,
        unreadCount: 0,
        unreadKind: 'none',
        strictestMode: 'standard',
      },
      {
        routeId: 'r-changed',
        localAlias: 'Changed',
        verified: true,
        identityChanged: true,
        blocked: false,
        unreadCount: 0,
        unreadKind: 'none',
        strictestMode: 'standard',
      },
    ];
    const payloads: Array<{ routeId: string; kind: string; body: string }> = [];
    const bridge = {
      listContacts: jest.fn().mockResolvedValue(contacts),
      prepareOutgoingSignalEnvelope: jest.fn().mockImplementation(
        async (routeId: string, kind: string, body: string) => {
          payloads.push({ routeId, kind, body });
          return {
            routeId,
            peerRouteId: routeId,
            writeCapability: 'w'.repeat(43),
            envelopeBase64: 'ZW52',
            ciphertextType: 2,
            liveOnly: false,
            messageHandle: 'm-1',
          };
        },
      ),
    } as unknown as SeyruSecurityBridge;

    const coord = new SeyruSyncCoordinator(bridge, {}, 'https://seyruu-api.varjiis.com');
    jest.spyOn(coord.gateway, 'postEnvelope').mockResolvedValue({
      routeId: 'r-ok',
      deliveryId: 'd-1',
      seq: 1,
      deduped: false,
      expiresAtUtc: new Date().toISOString(),
    });

    const count = await coord.broadcastProfile(
      {
        displayName: 'Sahil',
        photoDataUri: 'data:image/jpeg;base64,/9j/4AAQ',
        shareName: true,
        sharePhoto: false,
      },
      2,
    );
    expect(count).toBe(1);
    expect(payloads).toHaveLength(1);
    expect(payloads[0]?.routeId).toBe('r-ok');
    expect(payloads[0]?.kind).toBe('profile');
    expect(JSON.parse(payloads[0]!.body)).toEqual({
      displayName: 'Sahil',
      photoDataUri: '',
    });
  });

  test('ContactDetailsScreen shows peer shared name and Use this name button', () => {
    const onRename = jest.fn();
    let tree!: renderer.ReactTestRenderer;
    renderer.act(() => {
      tree = renderer.create(
        React.createElement(ContactDetailsScreen, {
          contact: {
            routeId: 'r-1',
            localAlias: 'Friend',
            peerDisplayName: 'Mira Rao',
            peerPhotoDataUri: 'data:image/jpeg;base64,/9j/4AAQ',
            verified: true,
            identityChanged: false,
            blocked: false,
            unreadCount: 0,
            unreadKind: 'none',
            strictestMode: 'standard',
          },
          onRename,
          onReverify: jest.fn(),
          onClearLocal: jest.fn(),
          onBlock: jest.fn(),
          onUnblock: jest.fn(),
          onRemove: jest.fn(),
          onSubmitReport: jest.fn(),
          onBack: jest.fn(),
          onLockNow: jest.fn(),
        }),
      );
    });
    expect(tree.root.findAllByType(Image)).toHaveLength(1);
    renderer.act(() => {
      tree.root.findByProps({ testID: 'contact-use-shared-name-btn' }).props.onPress();
    });
    expect(onRename).toHaveBeenCalledWith('Mira Rao');
    renderer.act(() => { tree.unmount(); });
  });
});
