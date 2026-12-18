import React, { useState } from 'react';
import { ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Banner } from '../components/Banner';
import { Button } from '../components/Button';
import { ScreenShell } from '../components/ScreenShell';
import { en } from '../i18n/en';
import { tokens } from '../theme/tokens';
import type { NativeErrorPayload, PairingVerificationInfo } from '../native/types';

interface PairingScreenProps {
  cameraAvailable: boolean;
  activeInvite: { inviteId: string; qrPayload: string; expiresAtUtc: string } | null;
  pendingVerification: PairingVerificationInfo | null;
  error: NativeErrorPayload | null;
  onGenerateInvite: () => void;
  onCancelInvite: () => void;
  onInspectPayload: (payload: string) => void;
  onConfirmPairing: (inviteId: string, alias: string) => void;
  onRejectPairing: () => void;
  onBack: () => void;
  onLockNow: () => void;
  onDismissError: () => void;
}

export function PairingScreen({
  cameraAvailable,
  activeInvite,
  pendingVerification,
  error,
  onGenerateInvite,
  onCancelInvite,
  onInspectPayload,
  onConfirmPairing,
  onRejectPairing,
  onBack,
  onLockNow,
  onDismissError,
}: PairingScreenProps): React.JSX.Element {
  const [tab, setTab] = useState<'show' | 'scan' | 'transfer'>('show');
  const [pastedPayload, setPastedPayload] = useState('');
  const [alias, setAlias] = useState('');

  return (
    <ScreenShell
      title={en.pairing.title}
      onBack={onBack}
      onLockNow={onLockNow}
    >
      <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        {error ? (
          <Banner message={error.message} tone="danger" onDismiss={onDismissError} />
        ) : null}

        {pendingVerification ? (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>{en.pairing.verifyTitle}</Text>
            <Text style={styles.cardBody}>{en.pairing.verifyBody}</Text>
            <View style={styles.codeBox}>
              <Text selectable style={styles.safetyCode}>
                {pendingVerification.safetyCode}
              </Text>
              <Text style={styles.fingerprint}>
                ID: {pendingVerification.peerIdentityFingerprint}
              </Text>
            </View>
            <Text style={styles.inputLabel}>{en.pairing.aliasLabel}</Text>
            <TextInput
              testID="pairing-alias-input"
              value={alias}
              onChangeText={setAlias}
              placeholder={en.pairing.aliasPlaceholder}
              placeholderTextColor={tokens.colors.muted}
              autoComplete="off"
              autoCorrect={false}
              style={styles.input}
            />
            <View style={styles.row}>
              <Button
                variant="secondary"
                title={en.pairing.rejectPair}
                onPress={onRejectPairing}
                style={styles.flex}
              />
              <Button
                testID="pairing-confirm-btn"
                variant="primary"
                disabled={alias.trim().length === 0}
                title={en.pairing.confirmPair}
                onPress={() => onConfirmPairing(pendingVerification.inviteId, alias.trim())}
                style={styles.flex}
              />
            </View>
          </View>
        ) : (
          <>
            <View style={styles.tabs}>
              <Button
                compact
                variant={tab === 'show' ? 'primary' : 'secondary'}
                title={en.pairing.showQrTab}
                onPress={() => setTab('show')}
                style={styles.flex}
              />
              <Button
                compact
                variant={tab === 'scan' ? 'primary' : 'secondary'}
                disabled={!cameraAvailable}
                title={en.pairing.scanQrTab}
                onPress={() => setTab('scan')}
                style={styles.flex}
              />
              <Button
                compact
                variant={tab === 'transfer' ? 'primary' : 'secondary'}
                title={en.pairing.accessibleTransferTab}
                onPress={() => setTab('transfer')}
                style={styles.flex}
              />
            </View>

            {tab === 'show' ? (
              <View style={styles.card}>
                {activeInvite ? (
                  <>
                    <Text style={styles.cardTitle}>
                      {en.pairing.expiryPrefix}: {activeInvite.expiresAtUtc}
                    </Text>
                    <View style={styles.codeBox}>
                      <Text selectable style={styles.payloadText}>
                        {activeInvite.qrPayload}
                      </Text>
                    </View>
                    <Button
                      variant="secondary"
                      title={en.pairing.cancelInvite}
                      onPress={onCancelInvite}
                    />
                  </>
                ) : (
                  <Button
                    testID="pairing-generate-btn"
                    variant="primary"
                    title={en.pairing.generateInvite}
                    onPress={onGenerateInvite}
                  />
                )}
              </View>
            ) : null}

            {tab === 'scan' ? (
              <View style={styles.card}>
                <Text style={styles.cardBody}>
                  Isolated native camera scanner activates here with conversation pixels hidden.
                </Text>
                <TextInput
                  value={pastedPayload}
                  onChangeText={setPastedPayload}
                  placeholder={en.pairing.pasteInviteLabel}
                  placeholderTextColor={tokens.colors.muted}
                  autoComplete="off"
                  autoCorrect={false}
                  style={styles.input}
                />
                <Button
                  variant="primary"
                  disabled={pastedPayload.trim().length === 0}
                  title={en.onboarding.continueAction}
                  onPress={() => onInspectPayload(pastedPayload.trim())}
                />
              </View>
            ) : null}

            {tab === 'transfer' ? (
              <View style={styles.card}>
                <Text style={styles.cardBody}>
                  {en.pairing.accessibleTransferDisclosure}
                </Text>
                <TextInput
                  testID="pairing-paste-input"
                  value={pastedPayload}
                  onChangeText={setPastedPayload}
                  placeholder={en.pairing.pasteInviteLabel}
                  placeholderTextColor={tokens.colors.muted}
                  autoComplete="off"
                  autoCorrect={false}
                  multiline
                  style={[styles.input, styles.multiline]}
                />
                <Button
                  testID="pairing-inspect-btn"
                  variant="primary"
                  disabled={pastedPayload.trim().length === 0}
                  title={en.onboarding.continueAction}
                  onPress={() => onInspectPayload(pastedPayload.trim())}
                />
              </View>
            ) : null}
          </>
        )}
      </ScrollView>
    </ScreenShell>
  );
}

const styles = StyleSheet.create({
  scroll: {
    gap: tokens.space.base,
    paddingBottom: tokens.space.xl,
  },
  tabs: {
    flexDirection: 'row',
    gap: tokens.space.sm,
  },
  card: {
    backgroundColor: tokens.colors.surface,
    borderRadius: tokens.radius.panel,
    padding: tokens.space.lg,
    gap: tokens.space.md,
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
  codeBox: {
    backgroundColor: tokens.colors.ink,
    borderRadius: tokens.radius.bubble,
    padding: tokens.space.base,
    gap: tokens.space.xs,
    borderWidth: 1,
    borderColor: tokens.colors.mintBorder,
  },
  safetyCode: {
    color: tokens.colors.mint,
    fontSize: tokens.type.title,
    fontWeight: '700',
    letterSpacing: 1.5,
  },
  fingerprint: {
    color: tokens.colors.muted,
    fontSize: tokens.type.small,
  },
  payloadText: {
    color: tokens.colors.text,
    fontSize: tokens.type.small,
  },
  inputLabel: {
    color: tokens.colors.text,
    fontSize: tokens.type.small,
    fontWeight: '600',
  },
  input: {
    backgroundColor: tokens.colors.ink,
    color: tokens.colors.text,
    borderRadius: tokens.radius.bubble,
    paddingHorizontal: tokens.space.base,
    paddingVertical: tokens.space.md,
    fontSize: tokens.type.body,
    borderWidth: 1,
    borderColor: tokens.colors.raised,
  },
  multiline: {
    minHeight: 88,
    textAlignVertical: 'top',
  },
  row: {
    flexDirection: 'row',
    gap: tokens.space.sm,
  },
  flex: {
    flex: 1,
  },
});
