import React from 'react';
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { Avatar } from '../components/Avatar';
import { Banner } from '../components/Banner';
import { Button } from '../components/Button';
import { ScreenShell } from '../components/ScreenShell';
import { en } from '../i18n/en';
import { tokens } from '../theme/tokens';
import type {
  NativeErrorPayload,
  OpaqueContactSummary,
  ProtectionMode,
} from '../native/types';
import type { NetworkConnectivity } from '../state/appReducer';

interface InboxScreenProps {
  mode: ProtectionMode;
  network: NetworkConnectivity;
  noFaceWarning?: string | null;
  contacts: OpaqueContactSummary[];
  error: NativeErrorPayload | null;
  onOpenChat: (routeId: string) => void;
  onAddByQr: () => void;
  onOpenSettings: () => void;
  onLockNow: () => void;
  onDismissError: () => void;
}

function formatUnreadKind(kind: OpaqueContactSummary['unreadKind']): string {
  switch (kind) {
    case 'photo':
      return en.inbox.viewOncePhoto;
    case 'voice':
      return en.inbox.voiceNote;
    case 'video':
      return en.inbox.videoClip;
    case 'text':
      return en.inbox.newMessage;
    case 'none':
      return en.inbox.noUnread;
  }
}

export function InboxScreen({
  mode,
  network,
  noFaceWarning,
  contacts,
  error,
  onOpenChat,
  onAddByQr,
  onOpenSettings,
  onLockNow,
  onDismissError,
}: InboxScreenProps): React.JSX.Element {
  const modeSubtitle =
    mode === 'maximum'
      ? en.inbox.guardMaximum
      : mode === 'high'
        ? en.inbox.guardOn
        : en.inbox.guardStandard;

  return (
    <ScreenShell
      title={en.inbox.title}
      subtitle={modeSubtitle}
      onLockNow={onLockNow}
      rightAction={
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={en.settings.title}
          onPress={onOpenSettings}
          style={styles.settingsTouch}
        >
          <Text style={styles.settingsLink} allowFontScaling maxFontSizeMultiplier={1.8}>
            {en.settings.title}
          </Text>
        </Pressable>
      }
    >
      <View style={styles.root}>
        {noFaceWarning ? (
          <Banner message={noFaceWarning} tone="warning" />
        ) : null}

        {error ? (
          <Banner message={error.message} tone="danger" onDismiss={onDismissError} />
        ) : null}

        {network === 'offline' ? (
          <Banner message={en.inbox.offlineBanner} tone="warning" />
        ) : network === 'connecting' ? (
          <Banner message={en.inbox.connectingBanner} tone="info" />
        ) : null}

        {contacts.length === 0 ? (
          <View style={styles.emptyWrap}>
            <Text style={styles.emptyTitle} allowFontScaling maxFontSizeMultiplier={2.0}>
              {en.inbox.emptyTitle}
            </Text>
            <Text style={styles.emptyBody} allowFontScaling maxFontSizeMultiplier={2.0}>
              {en.inbox.emptyBody}
            </Text>
          </View>
        ) : (
          <FlatList
            data={contacts}
            keyExtractor={(item) => item.routeId}
            showsVerticalScrollIndicator={false}
            renderItem={({ item, index }) => (
              <Pressable
                testID={`inbox-contact-${item.routeId}`}
                accessibilityRole="button"
                accessibilityLabel={`${item.localAlias}, ${formatUnreadKind(item.unreadKind)}${item.unreadCount > 0 ? `, ${en.inbox.unreadLabel}` : ''}`}
                onPress={() => onOpenChat(item.routeId)}
                style={({ pressed }) => [
                  styles.row,
                  { opacity: pressed ? 0.72 : 1 },
                ]}
              >
                <Avatar alias={item.localAlias} colorIndex={index} size={50} />
                <View style={styles.rowBody}>
                  <View style={styles.rowTop}>
                    <Text
                      style={styles.alias}
                      numberOfLines={1}
                      allowFontScaling
                      maxFontSizeMultiplier={2.0}
                    >
                      {item.localAlias}
                    </Text>
                    {item.identityChanged ? (
                      <Text style={styles.changedFlag}>{en.chat.unverifiedStatus}</Text>
                    ) : null}
                  </View>
                  <Text
                    style={styles.kindText}
                    numberOfLines={1}
                    allowFontScaling
                    maxFontSizeMultiplier={2.0}
                  >
                    {formatUnreadKind(item.unreadKind)}
                  </Text>
                </View>
                <View style={styles.rowRight}>
                  {item.unreadCount > 0 ? (
                    <View style={styles.unreadPill}>
                      <Text style={styles.unreadText}>{en.inbox.unreadLabel}</Text>
                    </View>
                  ) : null}
                  <Text style={styles.chevron}>›</Text>
                </View>
              </Pressable>
            )}
          />
        )}

        <Button
          testID="inbox-add-qr-btn"
          variant="primary"
          title={en.inbox.addContactCta}
          onPress={onAddByQr}
        />
      </View>
    </ScreenShell>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    gap: tokens.space.md,
  },
  settingsTouch: {
    minHeight: tokens.touchMin,
    justifyContent: 'center',
    paddingHorizontal: tokens.space.xs,
  },
  settingsLink: {
    color: tokens.colors.muted,
    fontSize: tokens.type.small,
    fontWeight: '600',
  },
  emptyWrap: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    gap: tokens.space.sm,
    paddingHorizontal: tokens.space.lg,
  },
  emptyTitle: {
    color: tokens.colors.text,
    fontSize: tokens.type.title,
    fontWeight: '700',
    textAlign: 'center',
  },
  emptyBody: {
    color: tokens.colors.muted,
    fontSize: tokens.type.body,
    lineHeight: 23,
    textAlign: 'center',
  },
  row: {
    minHeight: 72,
    flexDirection: 'row',
    alignItems: 'center',
    gap: tokens.space.md,
    paddingVertical: tokens.space.md,
    borderBottomWidth: 1,
    borderBottomColor: tokens.colors.divider,
  },
  rowBody: {
    flex: 1,
    gap: tokens.space.xs,
  },
  rowTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: tokens.space.sm,
  },
  alias: {
    color: tokens.colors.text,
    fontSize: tokens.type.body,
    fontWeight: '700',
  },
  changedFlag: {
    color: tokens.colors.danger,
    fontSize: tokens.type.small,
    fontWeight: '600',
  },
  kindText: {
    color: tokens.colors.muted,
    fontSize: tokens.type.small,
  },
  rowRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: tokens.space.sm,
  },
  unreadPill: {
    backgroundColor: tokens.colors.mintSubtle,
    borderColor: tokens.colors.mintBorder,
    borderWidth: 1,
    borderRadius: tokens.radius.pill,
    paddingHorizontal: tokens.space.sm,
    paddingVertical: 2,
  },
  unreadText: {
    color: tokens.colors.mint,
    fontSize: tokens.type.small,
    fontWeight: '700',
  },
  chevron: {
    color: tokens.colors.muted,
    fontSize: 22,
  },
});
