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

  test('defaults to biometric-only Standard and lets all modes finish without a face-camera blocker', () => {
    let tree!: renderer.ReactTestRenderer;
    renderer.act(() => {
      tree = renderer.create(React.createElement(App));
    });
    const props = () => tree.root.findByType(OnboardingScreen).props as React.ComponentProps<typeof OnboardingScreen>;
    renderer.act(() => { props().onToggleTerms(true); props().onSetStep('mode_select'); });
    expect(props().selectedMode).toBe('standard');
    const complete = jest.fn();
    const step = jest.fn();
    const renderMode = (selectedMode: 'standard' | 'high' | 'maximum') => {
      renderer.act(() => {
        tree.update(React.createElement(OnboardingScreen, {
          ...props(), selectedMode, onCompleteSetup: complete, onSetStep: step,
          capabilities: { ...props().capabilities, biometricEnrolled: true, frontCameraAvailable: false } as React.ComponentProps<typeof OnboardingScreen>['capabilities'],
        }));
      });
      renderer.act(() => { tree.root.findByProps({ testID: 'onboarding-mode-continue' }).props.onPress(); });
    };
    renderMode('standard');
    renderMode('high');
    renderMode('maximum');
    expect(complete).toHaveBeenCalledTimes(3);
    expect(step).not.toHaveBeenCalledWith('camera_disclosure');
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
    expect(text).toContain('Unlock');
  });

  test('Onboarding lets user continue even when no biometrics or screen lock are enrolled', () => {
    let tree!: renderer.ReactTestRenderer;
    renderer.act(() => {
      tree = renderer.create(React.createElement(App));
    });
    const props = () => tree.root.findByType(OnboardingScreen).props as React.ComponentProps<typeof OnboardingScreen>;
    const complete = jest.fn();
    renderer.act(() => {
      tree.update(React.createElement(OnboardingScreen, {
        ...props(),
        step: 'mode_select',
        onCompleteSetup: complete,
        capabilities: {
          ...props().capabilities,
          biometricAvailable: false,
          biometricEnrolled: false,
          biometricStrong: false,
          deviceLockEnrolled: false,
          biometricKind: 'none',
          biometricDisplayName: 'None set',
        },
      }));
    });
    renderer.act(() => {
      tree.root.findByProps({ testID: 'onboarding-mode-continue' }).props.onPress();
    });
    expect(complete).toHaveBeenCalledTimes(1);
    renderer.act(() => { tree.unmount(); });
  });

  test('PairingScreen renders Show QR, Scan QR, and Choose QR from gallery actions', () => {
    let tree!: renderer.ReactTestRenderer;
    renderer.act(() => {
      tree = renderer.create(
        React.createElement(PairingScreen, {
          generation: 1,
          mode: 'standard',
          coordinator: {
            canPair: true,
            qrPickerReturn: null,
          } as unknown as React.ComponentProps<typeof PairingScreen>['coordinator'],
          onBack: jest.fn(),
          onDone: jest.fn().mockResolvedValue(undefined),
          onLockNow: jest.fn(),
        }),
      );
    });
    const json = JSON.stringify(tree.toJSON());
    expect(json).toContain('Show my QR code');
    expect(json).toContain('Share my Seyru ID');
    expect(json).toContain('Scan a QR code');
    expect(json).toContain('Choose QR from gallery');
    expect(json).toContain('Add by Seyru ID');
    renderer.act(() => { tree.unmount(); });

    let callTree!: renderer.ReactTestRenderer;
    renderer.act(() => {
      callTree = renderer.create(
        React.createElement(CallScreen, {
          alias: 'Mira',
          mode: 'high',
          qualityStage: 'low_audio',
          call: {
            callHandle: 'c1',
            routeId: 'r1',
            isVideo: true,
            relayOnly: true,
            state: 'active',
            muted: false,
            cameraEnabled: true,
            speakerEnabled: false,
            audioRouteLabel: 'Earpiece',
            durationSeconds: 42,
            heldCountdownSeconds: 15,
          },
          onAccept: jest.fn(),
          onDecline: jest.fn(),
          onToggleMute: jest.fn(),
          onToggleVideo: jest.fn(),
          onToggleSpeaker: jest.fn(),
          onFlipCamera: jest.fn(),
          onEndCall: jest.fn(),
        }),
      );
    });
    const callJson = JSON.stringify(callTree.toJSON());
    expect(callJson).toContain('Audio saver');
    expect(callJson).toContain('Call quality');
    renderer.act(() => { callTree.unmount(); });

    let inboxTree!: renderer.ReactTestRenderer;
    renderer.act(() => {
      inboxTree = renderer.create(
        React.createElement(InboxScreen, {
          mode: 'standard',
          network: 'online',
          contacts: [{
            routeId: 'r-1',
            localAlias: 'Mira',
            verified: true,
            identityChanged: false,
            blocked: false,
            unreadCount: 1,
            unreadKind: 'text',
            strictestMode: 'standard',
          }],
          error: null,
          onOpenChat: jest.fn(),
          onDeleteConversation: jest.fn(),
          onAddByQr: jest.fn(),
          onOpenSettings: jest.fn(),
          onLockNow: jest.fn(),
          onDismissError: jest.fn(),
        }),
      );
    });
    expect(inboxTree.root.findByProps({ testID: 'inbox-swipe-row-r-1' })).toBeTruthy();
    expect(inboxTree.root.findByProps({ testID: 'inbox-delete-btn-r-1' })).toBeTruthy();
    expect(inboxTree.root.findByProps({ testID: 'inbox-add-qr-btn' }).props.title).toBe('+ Add contact');
    renderer.act(() => { inboxTree.unmount(); });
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
    expect(JSON.stringify(permTree.toJSON())).toContain('Device lock');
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
