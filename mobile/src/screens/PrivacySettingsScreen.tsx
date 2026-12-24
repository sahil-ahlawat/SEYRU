import {DeviceAccess} from './DeviceAccess';
import React, { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Switch, Text, View } from 'react-native';
import { Button } from '../components/Button';
import { FaceGuardGraphic } from '../components/PrivacyInfographics';
import { ScreenShell } from '../components/ScreenShell';
import { en } from '../i18n/en';
import { tokens } from '../theme/tokens';
import type { DeviceCapabilities, ProtectionMode } from '../native/types';

interface PrivacySettingsScreenProps {
  mode: ProtectionMode;
  noFaceWarning?: string | null;
  capabilities: DeviceCapabilities;
  onRefreshAccess: () => Promise<void>;
  relayCallsDefault: boolean;
  directConnectionEnabled: boolean;
  pushEnabled: boolean;
  reducedMotion: boolean;
  hapticsEnabled: boolean;
  onChangeMode: (mode: ProtectionMode) => void;
  onTogglePreference: (
    key: 'reducedMotion' | 'hapticsEnabled' | 'relayCallsDefault' | 'directConnectionEnabled' | 'pushEnabled',
    value: boolean,
  ) => void;
  onOpenPolicy: (topic: 'privacy' | 'terms' | 'safety' | 'help') => void;
  onOpenPrivacyTour?: () => void;
  onEraseIdentity: () => void;
  onBack: () => void;
  onLockNow: () => void;
}

export function PrivacySettingsScreen({
  mode,
  noFaceWarning,
  capabilities,
  onRefreshAccess,
  relayCallsDefault,
  directConnectionEnabled,
  pushEnabled,
  reducedMotion,
  hapticsEnabled,
  onChangeMode,
  onTogglePreference,
  onOpenPolicy,
  onOpenPrivacyTour,
  onEraseIdentity,
  onBack,
  onLockNow,
}: PrivacySettingsScreenProps): React.JSX.Element {
  const [confirmErase, setConfirmErase] = useState(false);

  return (
    <ScreenShell
      title={en.settings.title}
      softNotice={noFaceWarning}
      onBack={onBack}
      backLabel={en.settings.backLabel}
      onLockNow={onLockNow}
    >
      <ScrollView contentContainerStyle={styles.scroll} showsVerticalScrollIndicator={false}>
        {onOpenPrivacyTour ? (
          <Pressable
            testID="settings-privacy-tour-card"
            accessibilityRole="button"
            accessibilityLabel="Privacy Shield Tour. Explore all 6 protections."
            onPress={onOpenPrivacyTour}
            style={({ pressed }) => [
              styles.tourCard,
              { opacity: pressed ? 0.85 : 1 },
            ]}
          >
            <View style={styles.tourGraphic}>
              <FaceGuardGraphic size={64} />
            </View>
            <View style={styles.tourCopy}>
              <Text style={styles.tourTag}>PRIVACY SHIELD TOUR</Text>
              <Text style={styles.cardTitle}>How Seyru protects you</Text>
              <Text style={styles.cardBody}>
                Explore all 6 protections in quick visual slides.
              </Text>
            </View>
            <Text style={styles.tourChevron}>›</Text>
          </Pressable>
        ) : null}
        <View style={styles.card}>
          <Text style={styles.cardTitle}>
            {en.settings.viewerGuardCard} ·{' '}
            {mode === 'maximum'
              ? en.settings.maximumPrivacyLabel
              : mode === 'high'
                ? en.settings.highPrivacyLabel
                : 'Standard'}
          </Text>
          <Text style={styles.cardBody}>
            {mode === 'maximum'
              ? en.settings.maximumPrivacyDesc
              : mode === 'high'
                ? en.settings.highPrivacyDesc
                : en.settings.viewerGuardDesc}
          </Text>
          <View style={styles.modeRow}>
            {(['standard', 'high', 'maximum'] as const).map((m) => (
              <Button
                key={m}
                compact
                variant={mode === m ? 'primary' : 'secondary'}
                disabled={m !== 'standard' && !capabilities.frontCameraAvailable}
                title={m.charAt(0).toUpperCase() + m.slice(1)}
                onPress={() => onChangeMode(m)}
                style={styles.flex}
              />
            ))}
          </View>
          {mode === 'high' || mode === 'maximum' ? (
            <View>
              <Text style={styles.cardTitle}>{en.settings.batteryWarningTitle}</Text>
              <Text style={styles.cardBody}>{en.settings.batteryWarningBody}</Text>
            </View>
          ) : null}
        </View>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>
            {en.settings.callRelayCard} ·{' '}
            {mode !== 'standard' || relayCallsDefault ? 'Always on' : 'Direct permitted'}
          </Text>
          <Text style={styles.cardBody}>{en.settings.callRelayDesc}</Text>
        </View>

        <View style={styles.card}>
          <View style={styles.switchRow}>
            <View style={styles.switchCopy}>
              <Text style={styles.cardTitle}>{en.settings.directConnectionLabel}</Text>
              <Text style={styles.cardBody}>{en.settings.directConnectionDesc}</Text>
            </View>
            <Switch
              testID="direct-connection-switch"
              accessibilityLabel={en.settings.directConnectionLabel}
              value={mode === 'standard' ? directConnectionEnabled : false}
              disabled={mode !== 'standard'}
              onValueChange={(val) => onTogglePreference('directConnectionEnabled', val)}
              trackColor={{ false: tokens.colors.raised, true: tokens.colors.mintBorder }}
              thumbColor={mode === 'standard' && directConnectionEnabled ? tokens.colors.mint : tokens.colors.muted}
            />
          </View>
        </View>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>{en.settings.unreadCard}</Text>
          <Text style={styles.cardBody}>{en.settings.unreadDesc}</Text>
        </View>

        <View style={styles.card}>
          <View style={styles.switchRow}>
            <View style={styles.switchCopy}>
              <Text style={styles.cardTitle}>{en.settings.pushCard}</Text>
              <Text style={styles.cardBody}>{en.settings.pushDesc}</Text>
            </View>
            <Switch
              accessibilityLabel={en.settings.pushCard}
              value={pushEnabled}
              onValueChange={(v) => onTogglePreference('pushEnabled', v)}
              trackColor={{ false: tokens.colors.raised, true: tokens.colors.mintBorder }}
              thumbColor={pushEnabled ? tokens.colors.mint : tokens.colors.muted}
            />
          </View>
        </View>

        <DeviceAccess capabilities={capabilities} onRefresh={onRefreshAccess}/>
        <Text style={styles.cardBody}>
          Front camera {capabilities.frontCameraAvailable ? 'available' : 'unavailable'} · Capture guard {capabilities.captureProtectionSupported ? 'supported' : 'limited'}
        </Text>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>{en.settings.accessibilityTitle}</Text>
          <View style={styles.switchRow}>
            <Text style={styles.cardBody}>{en.settings.reducedMotion}</Text>
            <Switch
              accessibilityLabel={en.settings.reducedMotion}
              value={reducedMotion}
              onValueChange={(v) => onTogglePreference('reducedMotion', v)}
            />
          </View>
          <View style={styles.switchRow}>
            <Text style={styles.cardBody}>{en.settings.haptics}</Text>
            <Switch
              accessibilityLabel={en.settings.haptics}
              value={hapticsEnabled}
              onValueChange={(v) => onTogglePreference('hapticsEnabled', v)}
            />
          </View>
        </View>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>{en.settings.legalTitle}</Text>
          <View style={styles.policyGrid}>
            <Button
              compact
              variant="secondary"
              title={en.settings.privacyPolicy}
              onPress={() => onOpenPolicy('privacy')}
            />
            <Button
              compact
              variant="secondary"
              title={en.settings.termsOfUse}
              onPress={() => onOpenPolicy('terms')}
            />
            <Button
              compact
              variant="secondary"
              title={en.settings.safetyStandards}
              onPress={() => onOpenPolicy('safety')}
            />
            <Button
              compact
              variant="secondary"
              title={en.settings.helpSupport}
              onPress={() => onOpenPolicy('help')}
            />
          </View>
        </View>

        {!confirmErase ? (
          <Button
            testID="settings-erase-btn"
            variant="ghost"
            title={en.settings.eraseIdentity}
            onPress={() => setConfirmErase(true)}
          />
        ) : (
          <View style={[styles.card, styles.dangerBorder]}>
            <Text style={styles.dangerTitle}>{en.lock.resetConfirmTitle}</Text>
            <Text style={styles.cardBody}>{en.lock.resetConfirmBody}</Text>
            <View style={styles.modeRow}>
              <Button
                variant="secondary"
                title={en.lock.cancel}
                onPress={() => setConfirmErase(false)}
                style={styles.flex}
              />
              <Button
                variant="danger"
                title={en.lock.resetConfirmCta}
                onPress={onEraseIdentity}
                style={styles.flex}
              />
            </View>
          </View>
        )}
      </ScrollView>
    </ScreenShell>
  );
}

const styles = StyleSheet.create({
  scroll: {
    gap: tokens.space.md,
    paddingBottom: tokens.space.xl,
  },
  tourCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: tokens.space.md,
    backgroundColor: tokens.colors.mintSubtle,
    borderColor: tokens.colors.mintBorder,
    borderWidth: 1,
    borderRadius: tokens.radius.panel,
    padding: tokens.space.base,
  },
  tourGraphic: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  tourCopy: {
    flex: 1,
    gap: 2,
  },
  tourTag: {
    color: tokens.colors.mint,
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 1.1,
  },
  tourChevron: {
    color: tokens.colors.mint,
    fontSize: 24,
    fontWeight: '600',
  },
  card: {
    backgroundColor: tokens.colors.surface,
    borderRadius: tokens.radius.panel,
    padding: tokens.space.lg,
    gap: tokens.space.sm,
  },
  dangerBorder: {
    borderWidth: 1,
    borderColor: tokens.colors.danger,
  },
  cardTitle: {
    color: tokens.colors.text,
    fontSize: tokens.type.body,
    fontWeight: '700',
  },
  dangerTitle: {
    color: tokens.colors.danger,
    fontSize: tokens.type.body,
    fontWeight: '700',
  },
  cardBody: {
    color: tokens.colors.muted,
    fontSize: tokens.type.small,
    lineHeight: 20,
  },
  modeRow: {
    flexDirection: 'row',
    gap: tokens.space.sm,
    paddingTop: tokens.space.xs,
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: tokens.space.md,
  },
  switchCopy: {
    flex: 1,
    gap: tokens.space.xs,
  },
  policyGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: tokens.space.sm,
  },
  flex: {
    flex: 1,
  },
});
