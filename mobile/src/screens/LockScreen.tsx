import React, { useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Button } from '../components/Button';
import { Banner } from '../components/Banner';
import { ScreenShell } from '../components/ScreenShell';
import { SeyruMark } from '../components/SeyruMark';
import { en } from '../i18n/en';
import { tokens } from '../theme/tokens';
import type { GuardSnapshot, NativeErrorPayload } from '../native/types';

interface LockScreenProps {
  guard: GuardSnapshot;
  frontCameraAvailable?: boolean;
  error: NativeErrorPayload | null;
  onUnlock: () => void;
  onSwitchToStandardMode?: () => void;
  onOpenSettingsWithBiometric: () => void;
  onEraseIdentity: () => void;
  onDismissError: () => void;
}

/**
 * Lock screen renders ONLY generic status, unlock, recovery help, settings escape hatch,
 * and separate destructive reset confirmation. Never renders contact names, counts, or previews (P02).
 */
export function LockScreen({
  guard,
  frontCameraAvailable = true,
  error,
  onUnlock,
  onSwitchToStandardMode,
  onOpenSettingsWithBiometric,
  onEraseIdentity,
  onDismissError,
}: LockScreenProps): React.JSX.Element {
  const [showRecoveryHelp, setShowRecoveryHelp] = useState(false);
  const [confirmErase, setConfirmErase] = useState(false);
  const showStandardFallback =
    guard.mode !== 'standard' &&
    Boolean(onSwitchToStandardMode) &&
    (!frontCameraAvailable ||
      guard.lastReason === 'camera_error' ||
      guard.lastReason === 'stale_frame' ||
      guard.lastReason === 'no_face');

  const statusLabel =
    guard.state === 'CHECKING'
      ? en.lock.statusChecking
      : guard.state === 'AUTH_PENDING'
        ? en.lock.statusAuthPending
        : en.lock.statusLocked;

  const heading =
    guard.state === 'CHECKING' ? 'Checking for one face…' : en.lock.headingLocked;

  const body =
    guard.state === 'CHECKING'
      ? 'Look at the front camera in good light. Keep only your face in view.'
      : guard.mode === 'standard'
        ? en.lock.bodyStandardLocked
        : en.lock.bodyLocked;

  return (
    <ScreenShell
      rightAction={
        <Text style={styles.statusText} allowFontScaling maxFontSizeMultiplier={1.8}>
          {statusLabel}
        </Text>
      }
    >
      <ScrollView
        contentContainerStyle={styles.container}
        showsVerticalScrollIndicator={false}
      >
        {error ? (
          <Banner message={error.message} tone="danger" onDismiss={onDismissError} />
        ) : null}

        <View style={styles.center}>
          <View style={styles.orb}>
            {guard.state === 'CHECKING' ? (
              <ActivityIndicator size="large" color={tokens.colors.mint} accessibilityLabel="Checking face presence" />
            ) : <SeyruMark size={64} />}
          </View>
          <Text
            accessibilityRole="header"
            style={styles.heading}
            allowFontScaling
            maxFontSizeMultiplier={2.2}
          >
            {heading}
          </Text>
          <Text style={styles.body} allowFontScaling maxFontSizeMultiplier={2.0}>
            {guard.state === 'LOCKED' && guard.lastReason === 'multiple_faces'
              ? 'More than one face was detected. Try again when you are alone.'
              : guard.state === 'LOCKED' && guard.lastReason === 'no_face'
                ? 'No face detected. Face the camera and try again.'
                : guard.state === 'LOCKED' && (guard.lastReason === 'camera_error' || guard.lastReason === 'stale_frame')
                  ? 'Camera unavailable. Close other camera apps, check access and retry.'
                  : body}
          </Text>
        </View>

        <View style={styles.actions}>
          <Button
            testID="lock-unlock-btn"
            variant="primary"
            disabled={guard.state === 'AUTH_PENDING' || guard.state === 'CHECKING'}
            title={en.lock.unlockButton}
            onPress={onUnlock}
          />

          {showStandardFallback && onSwitchToStandardMode ? (
            <Button
              testID="lock-standard-fallback-btn"
              variant="secondary"
              disabled={guard.state === 'AUTH_PENDING' || guard.state === 'CHECKING'}
              title="Use biometric only (Standard mode)"
              onPress={onSwitchToStandardMode}
            />
          ) : null}

          <View style={styles.secondaryRow}>
            <Button
              compact
              testID="lock-settings-btn"
              variant="ghost"
              title={en.lock.openPrivacySettings}
              onPress={onOpenSettingsWithBiometric}
              style={styles.flexBtn}
            />
            <Button
              compact
              variant="ghost"
              title={en.lock.recoveryHelp}
              onPress={() => setShowRecoveryHelp((v) => !v)}
              style={styles.flexBtn}
            />
          </View>

          {showRecoveryHelp ? (
            <View style={styles.infoCard}>
              <Text style={styles.infoText} allowFontScaling maxFontSizeMultiplier={2.0}>
                {en.lock.recoveryHelpBody}
              </Text>
            </View>
          ) : null}

          {!confirmErase ? (
            <Button
              testID="lock-erase-start"
              variant="ghost"
              title={en.lock.resetIdentity}
              onPress={() => setConfirmErase(true)}
            />
          ) : (
            <View style={styles.confirmBox}>
              <Text style={styles.confirmTitle} allowFontScaling maxFontSizeMultiplier={2.0}>
                {en.lock.resetConfirmTitle}
              </Text>
              <Text style={styles.confirmBody} allowFontScaling maxFontSizeMultiplier={2.0}>
                {en.lock.resetConfirmBody}
              </Text>
              <View style={styles.confirmRow}>
                <Button
                  variant="secondary"
                  title={en.lock.cancel}
                  onPress={() => setConfirmErase(false)}
                  style={styles.flexBtn}
                />
                <Button
                  testID="lock-erase-confirm"
                  variant="danger"
                  title={en.lock.resetConfirmCta}
                  onPress={onEraseIdentity}
                  style={styles.flexBtn}
                />
              </View>
            </View>
          )}
        </View>
      </ScrollView>
    </ScreenShell>
  );
}

const styles = StyleSheet.create({
  container: {
    flexGrow: 1,
    justifyContent: 'space-between',
    gap: tokens.space.xl,
    paddingVertical: tokens.space.xl,
  },
  statusText: {
    color: tokens.colors.muted,
    fontSize: tokens.type.small,
    fontWeight: '600',
  },
  center: {
    alignItems: 'center',
    gap: tokens.space.base,
    paddingTop: tokens.space.lg,
  },
  orb: {
    width: 140,
    height: 140,
    borderRadius: 70,
    backgroundColor: tokens.colors.mintSubtle,
    borderWidth: 1,
    borderColor: tokens.colors.mintBorder,
    alignItems: 'center',
    justifyContent: 'center',
  },
  heading: {
    color: tokens.colors.text,
    fontSize: tokens.type.hero,
    fontWeight: '700',
    textAlign: 'center',
  },
  body: {
    color: tokens.colors.muted,
    fontSize: tokens.type.body,
    lineHeight: 23,
    textAlign: 'center',
    maxWidth: 320,
  },
  actions: {
    gap: tokens.space.sm,
  },
  secondaryRow: {
    flexDirection: 'row',
    gap: tokens.space.sm,
  },
  infoCard: {
    backgroundColor: tokens.colors.surface,
    borderRadius: tokens.radius.panel,
    padding: tokens.space.base,
  },
  infoText: {
    color: tokens.colors.muted,
    fontSize: tokens.type.small,
    lineHeight: 20,
  },
  confirmBox: {
    backgroundColor: tokens.colors.surface,
    borderRadius: tokens.radius.panel,
    borderWidth: 1,
    borderColor: tokens.colors.danger,
    padding: tokens.space.base,
    gap: tokens.space.md,
  },
  confirmTitle: {
    color: tokens.colors.danger,
    fontSize: tokens.type.body,
    fontWeight: '700',
  },
  confirmBody: {
    color: tokens.colors.muted,
    fontSize: tokens.type.small,
    lineHeight: 19,
  },
  confirmRow: {
    flexDirection: 'row',
    gap: tokens.space.sm,
  },
  flexBtn: {
    flex: 1,
  },
});
