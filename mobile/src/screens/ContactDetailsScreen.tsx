import React, { useState } from 'react';
import { ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Avatar } from '../components/Avatar';
import { Button } from '../components/Button';
import { ScreenShell } from '../components/ScreenShell';
import { en } from '../i18n/en';
import { tokens } from '../theme/tokens';
import type { OpaqueContactSummary } from '../native/types';

interface ContactDetailsScreenProps {
  contact: OpaqueContactSummary;
  onRename: (alias: string) => void;
  onReverify: () => void;
  onClearLocal: () => void;
  onBlock: () => void;
  onUnblock: () => void;
  onRemove: () => void;
  onSubmitReport: (reason: string) => void;
  onBack: () => void;
  onLockNow: () => void;
}

export function ContactDetailsScreen({
  contact,
  onRename,
  onReverify,
  onClearLocal,
  onBlock,
  onUnblock,
  onRemove,
  onSubmitReport,
  onBack,
  onLockNow,
}: ContactDetailsScreenProps): React.JSX.Element {
  const [alias, setAlias] = useState(contact.localAlias);
  const [showReport, setShowReport] = useState(false);
  const [reason, setReason] = useState('');

  return (
    <ScreenShell
      title={contact.localAlias}
      subtitle={en.contactDetails.title}
      onBack={onBack}
      onLockNow={onLockNow}
    >
      <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        <View style={styles.profileHeader}>
          <Avatar alias={contact.localAlias} photoUri={contact.peerPhotoDataUri} size={76} />
          {contact.peerDisplayName ? (
            <View style={styles.sharedNameWrap}>
              <Text style={styles.cardBody}>Shared profile name: {contact.peerDisplayName}</Text>
              {contact.peerDisplayName !== contact.localAlias ? (
                <Button
                  testID="contact-use-shared-name-btn"
                  compact
                  variant="secondary"
                  title="Use this name"
                  onPress={() => {
                    setAlias(contact.peerDisplayName!);
                    onRename(contact.peerDisplayName!);
                  }}
                />
              ) : null}
            </View>
          ) : null}
        </View>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>{en.contactDetails.rename}</Text>
          <TextInput
            value={alias}
            onChangeText={setAlias}
            autoComplete="off"
            autoCorrect={false}
            style={styles.input}
          />
          <Button
            variant="secondary"
            disabled={alias.trim().length === 0 || alias.trim() === contact.localAlias}
            title={en.contactDetails.rename}
            onPress={() => onRename(alias.trim())}
          />
        </View>

        <View style={styles.actions}>
          <Button
            variant="secondary"
            title={en.contactDetails.reverify}
            onPress={onReverify}
          />
          <Button
            variant="secondary"
            title={en.contactDetails.clearLocal}
            onPress={onClearLocal}
          />
          {contact.blocked ? (
            <Button
              variant="secondary"
              title={en.contactDetails.unblock}
              onPress={onUnblock}
            />
          ) : (
            <Button
              variant="danger"
              title={en.contactDetails.block}
              onPress={onBlock}
            />
          )}
          <Button
            variant="ghost"
            title={en.contactDetails.remove}
            onPress={onRemove}
          />
          <Button
            variant="secondary"
            title={en.contactDetails.report}
            onPress={() => setShowReport((v) => !v)}
          />
        </View>

        {showReport ? (
          <View style={styles.card}>
            <Text style={styles.cardBody}>{en.contactDetails.reportWarning}</Text>
            <Text style={styles.cardTitle}>{en.contactDetails.reportReasonLabel}</Text>
            <TextInput
              value={reason}
              onChangeText={setReason}
              placeholder="Describe concern"
              placeholderTextColor={tokens.colors.muted}
              multiline
              style={[styles.input, styles.multiline]}
            />
            <Button
              variant="danger"
              disabled={reason.trim().length < 5}
              title={en.contactDetails.submitReport}
              onPress={() => onSubmitReport(reason.trim())}
            />
          </View>
        ) : null}
      </ScrollView>
    </ScreenShell>
  );
}

const styles = StyleSheet.create({
  scroll: {
    gap: tokens.space.base,
    paddingBottom: tokens.space.xl,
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
  input: {
    backgroundColor: tokens.colors.ink,
    color: tokens.colors.text,
    borderRadius: tokens.radius.bubble,
    paddingHorizontal: tokens.space.base,
    paddingVertical: tokens.space.md,
    fontSize: tokens.type.body,
  },
  multiline: {
    minHeight: 80,
    textAlignVertical: 'top',
  },
  actions: {
    gap: tokens.space.sm,
  },
  profileHeader: {
    alignItems: 'center',
    gap: tokens.space.sm,
    paddingVertical: tokens.space.sm,
  },
  sharedNameWrap: {
    alignItems: 'center',
    gap: tokens.space.xs,
  },
});
