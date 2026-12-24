import {DeviceAccess} from './DeviceAccess';
import {PermissionIntroScreen} from './PermissionIntroScreen';
import {PrivacyTourScreen} from './PrivacyTourScreen';
import React, { useEffect } from 'react';
import { ScrollView, StyleSheet, Switch, Text, View } from 'react-native';
import { Button } from '../components/Button';
import { ScreenShell } from '../components/ScreenShell';
import { SeyruMark } from '../components/SeyruMark';
import { Banner } from '../components/Banner';
import { en } from '../i18n/en';
import { tokens } from '../theme/tokens';
import type {
  DeviceCapabilities,
  NativeErrorPayload,
  OnboardingStep,
  ProtectionMode,
} from '../native/types';

interface OnboardingScreenProps {
  step: OnboardingStep;
  acceptedTerms: boolean;
  busy: boolean;
  onRefreshAccess: () => Promise<void>;
  selectedMode: ProtectionMode;
  capabilities: DeviceCapabilities;
  error: NativeErrorPayload | null;
  onSetStep: (step: OnboardingStep) => void;
  onToggleTerms: (accepted: boolean) => void;
  onSelectMode: (mode: ProtectionMode) => void;
  onCompleteSetup: () => void;
  onOpenPolicy: (topic: 'privacy' | 'terms') => void;
  onDismissError: () => void;
}

export function OnboardingScreen({
  step,
  acceptedTerms,
  busy,
  onRefreshAccess,
  selectedMode,
  capabilities,
  error,
  onSetStep,
  onToggleTerms,
  onSelectMode,
  onCompleteSetup,
  onOpenPolicy,
  onDismissError,
}: OnboardingScreenProps): React.JSX.Element {
  const needsCameraDisclosure = selectedMode === 'high' || selectedMode === 'maximum';

  useEffect(() => {
    if (
      step === 'mode_select' &&
      capabilities.biometricAvailable &&
      !capabilities.frontCameraAvailable &&
      selectedMode !== 'standard'
    ) {
      onSelectMode('standard');
    }
  }, [step, capabilities.biometricAvailable, capabilities.frontCameraAvailable, selectedMode, onSelectMode]);

  if (step === 'privacy_tour') {
    return (
      <PrivacyTourScreen
        onDone={() => onSetStep('consent')}
        onBack={() => onSetStep('welcome')}
        ctaLabel="Continue to setup"
      />
    );
  }

  if (step === 'permissions') {
    return (
      <PermissionIntroScreen
        mode={selectedMode}
        capabilities={capabilities}
        busy={busy}
        onRefreshAccess={onRefreshAccess}
        onComplete={() => onSetStep('mode_select')}
        onBack={() => onSetStep('consent')}
      />
    );
  }

  return (
    <ScreenShell
      showMark
      onBack={
        step === 'consent'
          ? () => onSetStep('privacy_tour')
          : step === 'mode_select'
            ? () => onSetStep('permissions')
            : step === 'camera_disclosure'
              ? () => onSetStep('mode_select')
              : undefined
      }
    >
      <ScrollView
        key={step}
        contentContainerStyle={styles.scroll}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        {error ? (
          <Banner message={error.message} tone="danger" onDismiss={onDismissError} />
        ) : null}

        {step === 'welcome' ? (
          <View style={styles.heroWrap}>
            <View style={styles.markOrb}>
              <SeyruMark size={76} />
            </View>
            <Text style={styles.heroTitle} allowFontScaling maxFontSizeMultiplier={2.2}>
              {en.brand.tagline}
            </Text>
            <Text style={styles.heroSubtitle} allowFontScaling maxFontSizeMultiplier={2.0}>
              {en.brand.subtitle}
            </Text>
            <Text style={styles.noteText} allowFontScaling maxFontSizeMultiplier={2.0}>
              Create a private profile on this phone. Choose a face check with High or Maximum, or use Standard without the camera.
            </Text>
            <View style={styles.bottomCta}>
              <Button
                testID="onboarding-setup-btn"
                variant="primary"
                title="Create private profile"
                onPress={() => onSetStep('privacy_tour')}
              />
              <Button
                testID="onboarding-skip-tour"
                compact
                variant="ghost"
                title="Skip tour & go to setup"
                onPress={() => onSetStep('consent')}
              />
            </View>
          </View>
        ) : null}

        {step === 'consent' ? (
          <View style={styles.section}>
            <View style={styles.card}>
              <Text style={styles.cardTitle} allowFontScaling maxFontSizeMultiplier={2.0}>
                {en.onboarding.keysTitle}
              </Text>
              <Text style={styles.cardBody} allowFontScaling maxFontSizeMultiplier={2.0}>
                {en.onboarding.keysBody}
              </Text>
            </View>

            <View style={styles.card}>
              <Text style={styles.cardTitle} allowFontScaling maxFontSizeMultiplier={2.0}>
                {en.onboarding.eligibilityTitle}
              </Text>
              <Text style={styles.cardBody} allowFontScaling maxFontSizeMultiplier={2.0}>
                {en.onboarding.eligibilityBody}
              </Text>
              <View style={styles.linkRow}>
                <Button
                  compact
                  variant="ghost"
                  title={en.settings.privacyPolicy}
                  onPress={() => onOpenPolicy('privacy')}
                />
                <Button
                  compact
                  variant="ghost"
                  title={en.settings.termsOfUse}
                  onPress={() => onOpenPolicy('terms')}
                />
              </View>
            </View>

            <View style={styles.switchRow}>
              <Text style={styles.switchLabel} allowFontScaling maxFontSizeMultiplier={2.0}>
                {en.onboarding.acceptTermsLabel}
              </Text>
              <Switch
                accessibilityLabel={en.onboarding.acceptTermsLabel}
                value={acceptedTerms}
                onValueChange={onToggleTerms}
                trackColor={{ false: tokens.colors.raised, true: tokens.colors.mintBorder }}
                thumbColor={acceptedTerms ? tokens.colors.mint : tokens.colors.muted}
              />
            </View>

            <Button
              testID="onboarding-consent-continue"
              variant="primary"
              disabled={!acceptedTerms}
              title={en.onboarding.continueAction}
              onPress={() => onSetStep('permissions')}
            />
          </View>
        ) : null}

        {step === 'mode_select' ? (
          <View style={styles.section}>
            <Text style={styles.sectionHeading} allowFontScaling maxFontSizeMultiplier={2.0}>
              {en.onboarding.modeTitle}
            </Text>

            {capabilities.biometricAvailable && !capabilities.frontCameraAvailable ? (
              <Banner
                tone="info"
                message="No front camera detected on this device. Standard mode (hardware biometric unlock only) is selected automatically."
              />
            ) : null}

            <DeviceAccess capabilities={capabilities} onRefresh={onRefreshAccess} busy={busy}/>

            {(
              [
                {
                  id: 'standard' as const,
                  title: en.onboarding.modeStandardTitle,
                  desc: en.onboarding.modeStandardDesc,
                  badge: null,
                  disabled: false,
                },
                {
                  id: 'high' as const,
                  title: en.onboarding.modeHighTitle,
                  desc: en.onboarding.modeHighDesc,
                  badge: en.onboarding.modeRecommended,
                  disabled: !capabilities.frontCameraAvailable,
                },
                {
                  id: 'maximum' as const,
                  title: en.onboarding.modeMaximumTitle,
                  desc: en.onboarding.modeMaximumDesc,
                  badge: null,
                  disabled: !capabilities.frontCameraAvailable,
                },
              ] as const
            ).map((option) => {
              const active = selectedMode === option.id;
              return (
                <View
                  key={option.id}
                  style={[
                    styles.card,
                    active ? styles.activeCard : undefined,
                    option.disabled ? styles.disabledCard : undefined,
                  ]}
                >
                  <View style={styles.modeHeader}>
                    <Text style={styles.cardTitle} allowFontScaling maxFontSizeMultiplier={2.0}>
                      {option.title}
                    </Text>
                    {option.badge ? (
                      <Text style={styles.badge} allowFontScaling maxFontSizeMultiplier={1.6}>
                        {option.badge}
                      </Text>
                    ) : null}
                  </View>
                  <Text style={styles.cardBody} allowFontScaling maxFontSizeMultiplier={2.0}>
                    {option.desc}
                  </Text>
                  <Button
                    variant={active ? 'primary' : 'secondary'}
                    disabled={option.disabled}
                    title={active ? `${option.title} selected` : `Select ${option.title}`}
                    onPress={() => onSelectMode(option.id)}
                  />
                </View>
              );
            })}

            <Button
              testID="onboarding-mode-continue"
              variant="primary"
              disabled={busy || !capabilities.biometricEnrolled || (needsCameraDisclosure && !capabilities.frontCameraAvailable)}
              title={en.onboarding.continueAction}
              onPress={() => {
                if (needsCameraDisclosure) {
                  onSetStep('camera_disclosure');
                } else {
                  onCompleteSetup();
                }
              }}
            />
          </View>
        ) : null}

        {step === 'camera_disclosure' ? (
          <View style={styles.section}>
            <View style={styles.card}>
              <Text style={styles.cardTitle} allowFontScaling maxFontSizeMultiplier={2.0}>
                Scan your face to finish setup
              </Text>
              <Text style={styles.cardBody} allowFontScaling maxFontSizeMultiplier={2.0}>
                Hold your phone at eye level in good light. Confirm your device biometric, then look at the front camera alone.
              </Text>
              <Text style={styles.cardBody}>
                Seyru counts faces on this device. It discards the frames and never saves or uploads a selfie or face template. Your device biometric verifies your identity. The camera only checks for one viewer.
              </Text>
              <Text style={styles.noteText}>
                High and Maximum keep checking while protected screens are open and can use more battery.
              </Text>
            </View>
            <Button
              testID="onboarding-complete-btn"
              variant="primary"
              disabled={busy}
              title={busy ? 'Follow the device prompt…' : capabilities.cameraPermissionGranted ? 'Continue to face check' : 'Allow camera and scan face'}
              onPress={onCompleteSetup}
            />
            <Button variant="ghost" disabled={busy} title="Choose another mode" onPress={() => onSetStep('mode_select')} />
          </View>
        ) : null}
      </ScrollView>
    </ScreenShell>
  );
}

const styles = StyleSheet.create({
  scroll: {
    flexGrow: 1,
    justifyContent: 'space-between',
    gap: tokens.space.lg,
    paddingBottom: tokens.space.xl,
  },
  heroWrap: {
    flex: 1,
    justifyContent: 'center',
    gap: tokens.space.lg,
    paddingVertical: tokens.space.xl,
  },
  markOrb: {
    width: 136,
    height: 136,
    borderRadius: 68,
    backgroundColor: tokens.colors.mintSubtle,
    borderWidth: 1,
    borderColor: tokens.colors.mintBorder,
    alignItems: 'center',
    justifyContent: 'center',
    alignSelf: 'center',
  },
  heroTitle: {
    color: tokens.colors.text,
    fontSize: tokens.type.hero,
    fontWeight: '700',
    letterSpacing: -0.7,
  },
  heroSubtitle: {
    color: tokens.colors.muted,
    fontSize: tokens.type.body,
    lineHeight: 24,
  },
  noteText: {
    color: tokens.colors.muted,
    fontSize: tokens.type.small,
    lineHeight: 19,
  },
  bottomCta: {
    paddingTop: tokens.space.base,
    gap: tokens.space.sm,
  },
  section: {
    gap: tokens.space.base,
  },
  sectionHeading: {
    color: tokens.colors.text,
    fontSize: tokens.type.title,
    fontWeight: '700',
  },
  card: {
    backgroundColor: tokens.colors.surface,
    borderRadius: tokens.radius.panel,
    padding: tokens.space.lg,
    gap: tokens.space.sm,
    borderWidth: 1,
    borderColor: 'transparent',
  },
  activeCard: {
    borderColor: tokens.colors.mint,
  },
  warnCard: {
    borderColor: tokens.colors.warning,
  },
  disabledCard: {
    opacity: 0.55,
  },
  modeHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: tokens.space.sm,
  },
  badge: {
    color: tokens.colors.onMint,
    backgroundColor: tokens.colors.mint,
    paddingHorizontal: tokens.space.sm,
    paddingVertical: tokens.space.xs,
    borderRadius: tokens.radius.pill,
    fontSize: tokens.type.small,
    fontWeight: '700',
    overflow: 'hidden',
  },
  cardTitle: {
    color: tokens.colors.text,
    fontSize: tokens.type.body,
    fontWeight: '700',
  },
  cardBody: {
    color: tokens.colors.muted,
    fontSize: tokens.type.small,
    lineHeight: 20,
  },
  linkRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: tokens.space.sm,
    paddingTop: tokens.space.xs,
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: tokens.colors.surface,
    borderRadius: tokens.radius.panel,
    padding: tokens.space.base,
    gap: tokens.space.md,
  },
  switchLabel: {
    flex: 1,
    color: tokens.colors.text,
    fontSize: tokens.type.small,
    lineHeight: 20,
  },
});
