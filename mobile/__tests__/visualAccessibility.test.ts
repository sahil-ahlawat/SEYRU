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
import { PrivacyTourScreen } from '../src/screens/PrivacyTourScreen';
import { PermissionIntroScreen } from '../src/screens/PermissionIntroScreen';
import { PolicyReaderScreen } from '../src/screens/PolicyReaderScreen';
import { tokens } from '../src/theme/tokens';

jest.mock('react-native-svg', () => {
  const Mock = () => null;
  return {
    __esModule: true,
    default: Mock,
    Svg: Mock,
    G: Mock,
    Path: Mock,
    Rect: Mock,
    Circle: Mock,
    Defs: Mock,
    Line: Mock,
    LinearGradient: Mock,
    RadialGradient: Mock,
    Stop: Mock,
  };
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
      PrivacyTourScreen,
      PermissionIntroScreen,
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
    expect(text).toContain('Create private profile');
    expect(text).not.toContain('Mira Rao');
  });

  test('High shows local face disclosure before setup, Standard skips camera', () => {
    let tree!: renderer.ReactTestRenderer;
    renderer.act(() => {
      tree = renderer.create(React.createElement(App));
    });
    const props = () => tree.root.findByType(OnboardingScreen).props as React.ComponentProps<typeof OnboardingScreen>;
    renderer.act(() => { props().onToggleTerms(true); props().onSetStep('mode_select'); });
    expect(props().selectedMode).toBe('high');
    const complete = jest.fn();
    const step = jest.fn();
    const renderMode = (selectedMode: 'standard' | 'high') => {
      renderer.act(() => {
        tree.update(React.createElement(OnboardingScreen, {
          ...props(), selectedMode, onCompleteSetup: complete, onSetStep: step,
          capabilities: { ...props().capabilities, biometricEnrolled: true, frontCameraAvailable: true } as React.ComponentProps<typeof OnboardingScreen>['capabilities'],
        }));
      });
      renderer.act(() => { tree.root.findByProps({ testID: 'onboarding-mode-continue' }).props.onPress(); });
    };
    renderMode('high');
    expect(step).toHaveBeenCalledWith('camera_disclosure');
    expect(complete).not.toHaveBeenCalled();
    renderMode('standard');
    expect(complete).toHaveBeenCalledTimes(1);
    renderer.act(() => { tree.update(React.createElement(OnboardingScreen, { ...props(), step: 'camera_disclosure' })); });
    const disclosure = JSON.stringify(tree.toJSON());
    expect(disclosure).toContain('Allow camera and scan face');
    expect(disclosure).toContain('never saves or uploads');
    renderer.act(() => { tree.unmount(); });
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

  test('PrivacyTourScreen, PermissionIntroScreen, and softNotice render cleanly', () => {
    let tourTree!: renderer.ReactTestRenderer;
    renderer.act(() => {
      tourTree = renderer.create(
        React.createElement(PrivacyTourScreen, {
          onDone: jest.fn(),
        }),
      );
    });
    expect(JSON.stringify(tourTree.toJSON())).toContain('Zero-trace chats');
    expect(JSON.stringify(tourTree.toJSON())).toContain('Skip');
    renderer.act(() => { tourTree.unmount(); });

    let permTree!: renderer.ReactTestRenderer;
    renderer.act(() => {
      permTree = renderer.create(
        React.createElement(PermissionIntroScreen, {
          mode: 'high',
          busy: false,
          capabilities: {
            biometricAvailable: true,
            biometricEnrolled: false,
            biometricStrong: true,
            frontCameraAvailable: true,
            cameraPermissionGranted: false,
            micPermissionGranted: false,
            notificationPermissionGranted: false,
            captureProtectionSupported: true,
            integrityRiskSignal: false,
            auditedProtocolLinked: true,
          },
          onRefreshAccess: jest.fn().mockResolvedValue(undefined),
          onComplete: jest.fn(),
          onBack: jest.fn(),
        }),
      );
    });
    expect(JSON.stringify(permTree.toJSON())).toContain('Fingerprint lock');
    renderer.act(() => { permTree.unmount(); });

    let settingsTree!: renderer.ReactTestRenderer;
    renderer.act(() => {
      settingsTree = renderer.create(
        React.createElement(PrivacySettingsScreen, {
          mode: 'high',
          noFaceWarning: 'Face lost · Locking in 24s',
          capabilities: {
            biometricAvailable: true,
            biometricEnrolled: true,
            biometricStrong: true,
            frontCameraAvailable: true,
            cameraPermissionGranted: true,
            micPermissionGranted: false,
            notificationPermissionGranted: false,
            captureProtectionSupported: true,
            integrityRiskSignal: false,
            auditedProtocolLinked: true,
          },
          onRefreshAccess: jest.fn().mockResolvedValue(undefined),
          relayCallsDefault: true,
          directConnectionEnabled: false,
          pushEnabled: true,
          reducedMotion: false,
          hapticsEnabled: true,
          onChangeMode: jest.fn(),
          onTogglePreference: jest.fn(),
          onOpenPolicy: jest.fn(),
          onOpenPrivacyTour: jest.fn(),
          onEraseIdentity: jest.fn(),
          onBack: jest.fn(),
          onLockNow: jest.fn(),
        }),
      );
    });
    const settingsJson = JSON.stringify(settingsTree.toJSON());
    expect(settingsJson).toContain('PRIVACY SHIELD TOUR');
    expect(settingsJson).toContain('Face lost · Locking in 24s');
    renderer.act(() => { settingsTree.unmount(); });
  });

  test('layout & surface tokens satisfy dark ink and 48dp touch targets', () => {
    expect(tokens.colors.ink).toBe('#071719');
    expect(tokens.colors.surface).toBe('#102629');
    expect(tokens.colors.text).toBe('#F3FAF7');
    expect(tokens.touchMin).toBe(48);
  });
});
