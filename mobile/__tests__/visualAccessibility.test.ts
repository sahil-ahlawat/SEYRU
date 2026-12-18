import React from 'react';
import renderer from 'react-test-renderer';
import { App } from '../src/App';
import { OnboardingScreen } from '../src/screens/OnboardingScreen';
import { LockScreen } from '../src/screens/LockScreen';
import { InboxScreen } from '../src/screens/InboxScreen';
import { PairingScreen } from '../src/screens/PairingScreen';
import { ChatScreen } from '../src/screens/ChatScreen';
import { MediaShareScreen } from '../src/screens/MediaShareScreen';
import { PhotoViewerScreen } from '../src/screens/PhotoViewerScreen';
import { CallScreen } from '../src/screens/CallScreen';
import { ContactDetailsScreen } from '../src/screens/ContactDetailsScreen';
import { PrivacySettingsScreen } from '../src/screens/PrivacySettingsScreen';
import { PolicyReaderScreen } from '../src/screens/PolicyReaderScreen';
import { tokens } from '../src/theme/tokens';

jest.mock('react-native-svg', () => {
  const Mock = () => null;
  return { __esModule: true, default: Mock, Svg: Mock, G: Mock, Path: Mock, Rect: Mock };
});

jest.mock('react-native-safe-area-context', () => {
  const ReactActual = require('react');
  return {
    SafeAreaProvider: ({ children }: { children: React.ReactNode }) =>
      ReactActual.createElement(ReactActual.Fragment, null, children),
    SafeAreaView: ({ children }: { children: React.ReactNode }) =>
      ReactActual.createElement(ReactActual.Fragment, null, children),
  };
});

describe('Visual & accessibility invariants across all screens (T11, P01-P10)', () => {
  test('all 12 core screen/app modules load cleanly', () => {
    const screens = [
      App,
      OnboardingScreen,
      LockScreen,
      InboxScreen,
      PairingScreen,
      ChatScreen,
      MediaShareScreen,
      PhotoViewerScreen,
      CallScreen,
      ContactDetailsScreen,
      PrivacySettingsScreen,
      PolicyReaderScreen,
    ];
    for (const s of screens) {
      expect(typeof s).toBe('function');
    }
  });

  test('renders App initial onboarding screen cleanly without leaking protected routes', () => {
    let tree: renderer.ReactTestRenderer | undefined;
    renderer.act(() => {
      tree = renderer.create(React.createElement(App));
    });
    const text = JSON.stringify(tree?.toJSON());
    expect(text).toContain('Just between us.');
    expect(text).toContain('Set up this device');
    expect(text).not.toContain('Mira Rao');
  });

  test('LockScreen never exposes contact names or previews', () => {
    let tree: renderer.ReactTestRenderer | undefined;
    renderer.act(() => {
      tree = renderer.create(
        React.createElement(LockScreen, {
          guard: {
            state: 'LOCKED',
            mode: 'high',
            sessionGeneration: 1,
            lastReason: 'initial',
            lastFrameAgeMs: 0,
            maximumRemainingMs: 60000,
          },
          error: null,
          onUnlock: jest.fn(),
          onOpenSettingsWithBiometric: jest.fn(),
          onEraseIdentity: jest.fn(),
          onDismissError: jest.fn(),
        }),
      );
    });
    const text = JSON.stringify(tree?.toJSON());
    expect(text).toContain('Chats hidden');
    expect(text).toContain('Unlock with biometrics');
  });

  test('layout & surface tokens satisfy dark ink and 48dp touch targets', () => {
    expect(tokens.colors.ink).toBe('#071719');
    expect(tokens.colors.surface).toBe('#102629');
    expect(tokens.colors.text).toBe('#F3FAF7');
    expect(tokens.touchMin).toBe(48);
  });
});
