import {DeviceAccess} from './DeviceAccess';
import React, { useEffect, useRef, useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import { Avatar } from '../components/Avatar';
import { Button } from '../components/Button';
import { FaceGuardGraphic } from '../components/PrivacyInfographics';
import { ScreenShell } from '../components/ScreenShell';
import { en } from '../i18n/en';
import { seyruBridge } from '../native/SeyruSecurityBridge';
import { tokens } from '../theme/tokens';
import type { DeviceCapabilities, ProtectionMode, UserProfile } from '../native/types';

interface PrivacySettingsScreenProps {
  mode: ProtectionMode;
  sessionGeneration?: number;
  noFaceWarning?: string | null;
  capabilities: DeviceCapabilities;
  onRefreshAccess: () => Promise<void>;
  onProfileSaved?: (profile: UserProfile) => Promise<void>;
  onBeginProfilePhotoPick?: () => void;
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
  sessionGeneration = 0,
  noFaceWarning,
  capabilities,
  onRefreshAccess,
  onProfileSaved,
  onBeginProfilePhotoPick,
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
  const [profile, setProfile] = useState<UserProfile>({
    displayName: '',
    photoDataUri: '',
    shareName: true,
    sharePhoto: true,
  });
  const [nameDraft, setNameDraft] = useState('');
  const [profileBusy, setProfileBusy] = useState(false);
  const [profileStatus, setProfileStatus] = useState('');
  const claimedPhotoRef = useRef(false);

  useEffect(() => {
    if (!seyruBridge.isAvailable || sessionGeneration <= 0) {
      return;
    }
    let mounted = true;
    void seyruBridge.profileVault('get', '{}', sessionGeneration).then(async (raw) => {
      if (!mounted) {
        return;
      }
      const loaded = JSON.parse(raw) as UserProfile;
      setProfile(loaded);
      setNameDraft(loaded.displayName);
      if (!claimedPhotoRef.current) {
        claimedPhotoRef.current = true;
        const picked = await seyruBridge.profileVault('claimPhoto', '{}', sessionGeneration);
        if (mounted && picked) {
          const updated: UserProfile = { ...loaded, photoDataUri: picked };
          await seyruBridge.profileVault('save', JSON.stringify(updated), sessionGeneration);
          setProfile(updated);
          setProfileStatus('Photo updated and shared per your privacy settings.');
          await onProfileSaved?.(updated);
        }
      }
    }).catch(() => undefined);
    return () => {
      mounted = false;
    };
  }, [onProfileSaved, sessionGeneration]);

  const persistProfile = async (next: UserProfile, statusLabel: string) => {
    if (!seyruBridge.isAvailable || sessionGeneration <= 0) {
      setProfile(next);
      setProfileStatus(statusLabel);
      return;
    }
    setProfileBusy(true);
    setProfileStatus('');
    try {
      const savedRaw = await seyruBridge.profileVault('save', JSON.stringify(next), sessionGeneration);
      const saved = JSON.parse(savedRaw) as UserProfile;
      setProfile(saved);
      setNameDraft(saved.displayName);
      await onProfileSaved?.(saved);
      setProfileStatus(statusLabel);
    } catch {
      Alert.alert('Profile update failed', 'Unable to save your profile right now.');
    } finally {
      setProfileBusy(false);
    }
  };

  const handlePickPhoto = async () => {
    if (!seyruBridge.isAvailable || sessionGeneration <= 0 || profileBusy) {
      return;
    }
    setProfileBusy(true);
    setProfileStatus('');
    try {
      onBeginProfilePhotoPick?.();
      const picked = await seyruBridge.profileVault('pickPhoto', '{}', sessionGeneration);
      if (!picked) {
        return;
      }
      await persistProfile({ ...profile, photoDataUri: picked }, 'Profile photo updated.');
    } catch {
      Alert.alert('Could not open gallery', 'Try choosing another image (JPG or PNG).');
    } finally {
      setProfileBusy(false);
    }
  };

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

        <View style={styles.card} testID="settings-my-profile-card">
          <Text style={styles.cardTitle}>My profile</Text>
          <Text style={styles.cardBody}>
            Optional and end-to-end encrypted. Sent only to connected contacts when sharing is enabled below.
          </Text>
          <View style={styles.profileRow}>
            <Avatar alias={profile.displayName || 'You'} photoUri={profile.photoDataUri} size={68} />
            <View style={styles.profileActions}>
              <Button
                testID="profile-pick-photo-btn"
                compact
                variant="secondary"
                disabled={profileBusy}
                title={profile.photoDataUri ? 'Change photo' : 'Choose photo'}
                onPress={() => void handlePickPhoto()}
              />
              {profile.photoDataUri ? (
                <Button
                  testID="profile-remove-photo-btn"
                  compact
                  variant="ghost"
                  disabled={profileBusy}
                  title="Remove photo"
                  onPress={() => void persistProfile({ ...profile, photoDataUri: '' }, 'Profile photo removed.')}
                />
              ) : null}
            </View>
          </View>
          <TextInput
            testID="profile-name-input"
            value={nameDraft}
            onChangeText={setNameDraft}
            maxLength={48}
            autoCorrect={false}
            placeholder="Your display name (optional)"
            placeholderTextColor={tokens.colors.muted}
            style={styles.profileInput}
          />
          <View style={styles.modeRow}>
            <Button
              testID="profile-save-name-btn"
              compact
              variant="primary"
              disabled={profileBusy || nameDraft.trim() === profile.displayName}
              title="Save name"
              onPress={() => void persistProfile({ ...profile, displayName: nameDraft.trim() }, 'Display name updated.')}
              style={styles.flex}
            />
            {profile.displayName ? (
              <Button
                testID="profile-remove-name-btn"
                compact
                variant="secondary"
                disabled={profileBusy}
                title="Remove name"
                onPress={() => void persistProfile({ ...profile, displayName: '' }, 'Display name removed.')}
                style={styles.flex}
              />
            ) : null}
          </View>
          <View style={styles.switchRow}>
            <View style={styles.switchCopy}>
              <Text style={styles.cardTitle}>Share my name</Text>
              <Text style={styles.cardBody}>Let connected contacts see your display name.</Text>
            </View>
            <Switch
              testID="profile-share-name-switch"
              accessibilityLabel="Share my name with connected contacts"
              value={profile.shareName}
              disabled={profileBusy}
              onValueChange={(shareName) =>
                void persistProfile({ ...profile, shareName }, shareName ? 'Name sharing enabled.' : 'Name hidden from contacts.')
              }
              trackColor={{ false: tokens.colors.raised, true: tokens.colors.mintBorder }}
              thumbColor={profile.shareName ? tokens.colors.mint : tokens.colors.muted}
            />
          </View>
          <View style={styles.switchRow}>
            <View style={styles.switchCopy}>
              <Text style={styles.cardTitle}>Share my photo</Text>
              <Text style={styles.cardBody}>Let connected contacts see your profile picture.</Text>
            </View>
            <Switch
              testID="profile-share-photo-switch"
              accessibilityLabel="Share my profile photo with connected contacts"
              value={profile.sharePhoto}
              disabled={profileBusy}
              onValueChange={(sharePhoto) =>
                void persistProfile({ ...profile, sharePhoto }, sharePhoto ? 'Photo sharing enabled.' : 'Photo hidden from contacts.')
              }
              trackColor={{ false: tokens.colors.raised, true: tokens.colors.mintBorder }}
              thumbColor={profile.sharePhoto ? tokens.colors.mint : tokens.colors.muted}
            />
          </View>
          {profileStatus ? <Text style={styles.profileStatus}>{profileStatus}</Text> : null}
        </View>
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
                title={m.charAt(0).toUpperCase() + m.slice(1)}
                onPress={() => onChangeMode(m)}
                style={styles.flex}
              />
            ))}
          </View>
          {mode === 'maximum' ? (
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
  profileRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: tokens.space.md,
    paddingVertical: tokens.space.xs,
  },
  profileActions: {
    flex: 1,
    gap: tokens.space.xs,
  },
  profileInput: {
    backgroundColor: tokens.colors.ink,
    borderWidth: 1,
    borderColor: tokens.colors.raised,
    borderRadius: 12,
    paddingHorizontal: tokens.space.base,
    paddingVertical: tokens.space.md,
    color: tokens.colors.text,
    fontSize: tokens.type.body,
  },
  profileStatus: {
    color: tokens.colors.mint,
    fontSize: tokens.type.small,
    fontWeight: '600',
  },
});
