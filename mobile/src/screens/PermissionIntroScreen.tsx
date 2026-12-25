import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Linking, NativeModules, Platform, StyleSheet, Text, View } from 'react-native';
import { Button } from '../components/Button';
import { ScreenShell } from '../components/ScreenShell';
import {
  PermBiometricGraphic,
  PermCameraGraphic,
  PermMicGraphic,
  PermNotifyGraphic,
} from '../components/PrivacyInfographics';
import { seyruBridge } from '../native/SeyruSecurityBridge';
import type { DeviceCapabilities, ProtectionMode } from '../native/types';
import { tokens } from '../theme/tokens';

type PermStep = 'biometric' | 'camera' | 'microphone' | 'notifications';

interface PermissionIntroScreenProps {
  mode: ProtectionMode;
  capabilities: DeviceCapabilities;
  busy: boolean;
  onRefreshAccess: () => Promise<void>;
  onComplete: () => void;
  onBack: () => void;
}

export function PermissionIntroScreen({
  capabilities,
  busy,
  onRefreshAccess,
  onComplete,
  onBack,
}: PermissionIntroScreenProps): React.JSX.Element {
  const needsCamera = false;
  const steps: PermStep[] = capabilities.frontCameraAvailable
    ? ['biometric', 'camera', 'microphone', 'notifications']
    : ['biometric', 'microphone', 'notifications'];

  const [stepIdx, setStepIdx] = useState(0);
  const [requesting, setRequesting] = useState(false);
  const autoPrompted = useRef<Set<PermStep>>(new Set());
  const current = steps[Math.min(stepIdx, steps.length - 1)]!;

  const lockReady = Boolean(capabilities.biometricEnrolled || capabilities.deviceLockEnrolled);

  const isGranted = (step: PermStep): boolean => {
    switch (step) {
      case 'biometric':
        return lockReady;
      case 'camera':
        return capabilities.cameraPermissionGranted;
      case 'microphone':
        return capabilities.micPermissionGranted;
      case 'notifications':
        return capabilities.notificationPermissionGranted;
    }
  };

  const advance = useCallback(() => {
    if (stepIdx >= steps.length - 1) {
      onComplete();
    } else {
      setStepIdx((i) => i + 1);
    }
  }, [stepIdx, steps.length, onComplete]);

  // Auto-advance cleanly if device lock becomes enabled after returning from Settings
  useEffect(() => {
    if (current === 'biometric' && lockReady && autoPrompted.current.has('biometric')) {
      const t = setTimeout(advance, 450);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [current, lockReady, advance]);

  const triggerRequest = useCallback(
    async (step: PermStep) => {
      if (requesting || busy) {
        return;
      }
      if (isGranted(step)) {
        advance();
        return;
      }
      setRequesting(true);
      try {
        if (step === 'biometric') {
          autoPrompted.current.add('biometric');
          if (Platform.OS === 'android') {
            await NativeModules.SeyruDeviceSettings.openEnrollment(false);
          } else {
            void Linking.openSettings().catch(() =>
              Alert.alert('Set up device lock', 'Open Settings to configure your system lock or biometrics.'),
            );
          }
          return;
        }
        const ok = await seyruBridge.requestMediaPermission(step);
        await onRefreshAccess();
        if (ok) {
          setTimeout(advance, 250);
        } else if (step === 'camera' && needsCamera) {
          Alert.alert('Camera required', 'Allow camera access for face checks, or go back and choose Standard.', [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Open settings', onPress: () => { void Linking.openSettings(); } },
          ]);
        }
      } catch {
        Alert.alert('Open phone settings', 'You can grant this permission in Seyru app settings.', [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Open settings', onPress: () => { void Linking.openSettings(); } },
        ]);
      } finally {
        setRequesting(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [requesting, busy, capabilities, advance, onRefreshAccess, needsCamera],
  );

  // Automatically prompt OS runtime dialog once when landing on camera/mic/notifications
  useEffect(() => {
    if (current === 'biometric' || isGranted(current) || autoPrompted.current.has(current)) {
      return;
    }
    if (Platform.OS !== 'android') return;
    autoPrompted.current.add(current);
    const t = setTimeout(() => {
      void triggerRequest(current);
    }, 350);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current]);

  const lockName =
    capabilities.biometricDisplayName && capabilities.biometricDisplayName !== 'None set'
      ? capabilities.biometricDisplayName
      : 'device lock';

  const meta = {
    biometric: {
      badge: lockReady ? 'READY' : 'OPTIONAL',
      title: 'Device lock',
      body: lockReady
        ? `Seyru will use ${lockName} via your operating system whenever you unlock.`
        : 'Uses whichever lock your phone supports — biometrics or passcode. Enable one anytime in Settings.',
      cta: lockReady ? 'Continue' : 'Open security settings',
      optional: true,
      Graphic: PermBiometricGraphic,
    },
    camera: {
      badge: capabilities.cameraPermissionGranted ? 'ALLOWED' : 'OPTIONAL',
      title: 'Camera access',
      body: 'Only used when you scan a contact QR code or join a video call.',
      cta: capabilities.cameraPermissionGranted ? 'Continue' : 'Allow camera',
      optional: true,
      Graphic: PermCameraGraphic,
    },
    microphone: {
      badge: capabilities.micPermissionGranted ? 'ALLOWED' : 'OPTIONAL',
      title: 'Microphone access',
      body: 'Only used when you place encrypted calls or send voice notes.',
      cta: capabilities.micPermissionGranted ? 'Continue' : 'Allow microphone',
      optional: true,
      Graphic: PermMicGraphic,
    },
    notifications: {
      badge: capabilities.notificationPermissionGranted ? 'ALLOWED' : 'OPTIONAL',
      title: 'Silent alerts',
      body: 'Lets you know a message arrived without showing names or previews.',
      cta: capabilities.notificationPermissionGranted ? 'Finish setup' : 'Allow notifications',
      optional: true,
      Graphic: PermNotifyGraphic,
    },
  }[current];

  const Graphic = meta.Graphic;
  const granted = isGranted(current);

  return (
    <ScreenShell
      onBack={stepIdx === 0 ? onBack : () => setStepIdx((i) => Math.max(0, i - 1))}
      backLabel="Back"
      rightAction={
        <Text style={styles.stepCount}>
          {stepIdx + 1} / {steps.length}
        </Text>
      }
    >
      <View style={styles.root}>
        <View style={styles.center}>
          <Graphic size={206} />
          <View style={[styles.badge, granted ? styles.badgeOk : meta.optional ? styles.badgeOpt : styles.badgeReq]}>
            <Text style={[styles.badgeText, granted ? styles.badgeTextOk : meta.optional ? styles.badgeTextOpt : styles.badgeTextReq]}>
              {meta.badge}
            </Text>
          </View>
          <Text accessibilityRole="header" style={styles.title} allowFontScaling maxFontSizeMultiplier={2.0}>
            {meta.title}
          </Text>
          <Text style={styles.body} allowFontScaling maxFontSizeMultiplier={2.0}>
            {meta.body}
          </Text>
        </View>

        <View style={styles.footer}>
          <View style={styles.dots}>
            {steps.map((s, i) => (
              <View key={s} style={[styles.dot, i === stepIdx ? styles.dotActive : i < stepIdx ? styles.dotDone : undefined]} />
            ))}
          </View>

          <Button
            testID={`perm-intro-${current}-cta`}
            variant="primary"
            disabled={busy || requesting}
            title={busy ? 'Finishing setup…' : meta.cta}
            onPress={() => void triggerRequest(current)}
          />

          {current === 'biometric' && !granted ? (
            <Button
              compact
              variant="ghost"
              title="I enabled device lock — Check again"
              disabled={busy || requesting}
              onPress={() => void onRefreshAccess()}
            />
          ) : null}

          {!granted ? (
            <Button
              testID={`perm-intro-${current}-skip`}
              compact
              variant="ghost"
              title={meta.optional ? 'Skip for now' : 'Continue later'}
              disabled={busy || requesting}
              onPress={advance}
            />
          ) : null}
        </View>
      </View>
    </ScreenShell>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    justifyContent: 'space-between',
    paddingBottom: tokens.space.base,
  },
  stepCount: {
    color: tokens.colors.muted,
    fontSize: tokens.type.small,
    fontWeight: '600',
  },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: tokens.space.md,
    paddingHorizontal: tokens.space.base,
  },
  badge: {
    borderRadius: tokens.radius.pill,
    paddingHorizontal: tokens.space.md,
    paddingVertical: tokens.space.xs,
    borderWidth: 1,
  },
  badgeOk: {
    backgroundColor: tokens.colors.mintSubtle,
    borderColor: tokens.colors.mint,
  },
  badgeReq: {
    backgroundColor: '#2B2418',
    borderColor: tokens.colors.warning,
  },
  badgeOpt: {
    backgroundColor: tokens.colors.surface,
    borderColor: tokens.colors.raised,
  },
  badgeText: {
    fontSize: 12,
    fontWeight: '700',
    letterSpacing: 1.1,
  },
  badgeTextOk: { color: tokens.colors.mint },
  badgeTextReq: { color: tokens.colors.warning },
  badgeTextOpt: { color: tokens.colors.muted },
  title: {
    color: tokens.colors.text,
    fontSize: tokens.type.hero,
    fontWeight: '700',
    textAlign: 'center',
    letterSpacing: -0.5,
  },
  body: {
    color: tokens.colors.muted,
    fontSize: tokens.type.body,
    lineHeight: 24,
    textAlign: 'center',
    maxWidth: 300,
  },
  footer: {
    gap: tokens.space.sm,
  },
  dots: {
    flexDirection: 'row',
    justifyContent: 'center',
    gap: tokens.space.sm,
    marginBottom: tokens.space.sm,
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: tokens.colors.raised,
  },
  dotDone: {
    backgroundColor: tokens.colors.mintBorder,
  },
  dotActive: {
    width: 24,
    backgroundColor: tokens.colors.mint,
  },
});
