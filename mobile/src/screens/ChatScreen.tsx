import type { SeyruSyncCoordinator } from '../api/syncCoordinator';
import { MediaShareScreen } from './MediaShareScreen';
import { BrowserLink } from './BrowserLink';
import React, { useEffect, useRef, useState } from 'react';
import {
  FlatList,
  Keyboard,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Avatar } from '../components/Avatar';
import { Banner } from '../components/Banner';
import { Button } from '../components/Button';
import { ScreenShell } from '../components/ScreenShell';
import { en } from '../i18n/en';
import { tokens } from '../theme/tokens';
import type {
  NativeErrorPayload,
  OpaqueContactSummary,
  OpaqueMessageHandle,
  ProtectionMode,
} from '../native/types';
import type { NetworkConnectivity } from '../state/appReducer';

interface ChatScreenProps {
  generation: number;
  contact: OpaqueContactSummary;
  mode: ProtectionMode;
  maximumRemainingMs: number;
  noFaceWarning?: string | null;
  network: NetworkConnectivity;
  messages: OpaqueMessageHandle[];
  draft: string;
  error: NativeErrorPayload | null;
  onChangeDraft: (text: string) => void;
  onSendText: () => void;
  onRetryMessage: (messageHandle: string) => void;
  coordinator: SeyruSyncCoordinator | null;
  onOpenViewOnceMedia: (messageHandle: string) => void;
  onStartVoiceNote?: () => void;
  onStopVoiceNote?: () => void;
  isRecordingVoice?: boolean;
  onStartVoiceCall: () => void;
  onStartVideoCall: () => void;
  retentionMode?: 'after_view' | '6h' | '24h';
  onChangeRetention?: (mode: 'after_view' | '6h' | '24h') => void;
  onOpenContactDetails: () => void;
  onBack: () => void;
  onLockNow: () => void;
  onDismissError: () => void;
}

function statusLabel(status: OpaqueMessageHandle['status']): string {
  switch (status) {
    case 'sending':
      return en.chat.statusSending;
    case 'awaiting_ack':
      return en.chat.statusAwaitingAck;
    case 'delivered':
      return en.chat.statusDelivered;
    case 'queued':
      return en.chat.statusQueued;
    case 'delivery_uncertain':
      return en.chat.statusDeliveryUncertain;
    case 'failed':
      return en.chat.statusFailed;
    case 'expired':
      return en.chat.statusExpired;
  }
}

export function ChatScreen({
  generation,
  contact,
  mode,
  maximumRemainingMs,
  noFaceWarning,
  network,
  messages,
  draft,
  error,
  onChangeDraft,
  onSendText,
  onRetryMessage,
  coordinator,
  onOpenViewOnceMedia,
  onStartVoiceNote,
  onStopVoiceNote,
  isRecordingVoice = false,
  onStartVoiceCall,
  onStartVideoCall,
  retentionMode = 'after_view',
  onChangeRetention,
  onOpenContactDetails,
  onBack,
  onLockNow,
  onDismissError,
}: ChatScreenProps): React.JSX.Element {
  const [confirmMediaHandle, setConfirmMediaHandle] = useState<string | null>(null);
  const [keyboardVisible, setKeyboardVisible] = useState(false);
  const composerRef = useRef<TextInput | null>(null);
  const listRef = useRef<FlatList<OpaqueMessageHandle> | null>(null);

  useEffect(() => {
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const showSub = Keyboard.addListener(showEvent, () => setKeyboardVisible(true));
    const hideSub = Keyboard.addListener(hideEvent, () => setKeyboardVisible(false));
    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, []);

  const handleSendText = () => {
    if (contact.blocked || contact.identityChanged || draft.trim().length === 0) {
      return;
    }
    onSendText();
    // Dismiss keyboard after sending (WhatsApp-style), without affecting incoming messages
    composerRef.current?.blur();
    Keyboard.dismiss();
  };

  const [pick, setPick] = useState(0);
  const trustLine = contact.identityChanged
    ? en.chat.unverifiedStatus
    : mode === 'maximum'
      ? `${en.chat.maximumShieldLabel} · ${en.chat.maximumTag} (${Math.ceil(maximumRemainingMs / 1000)}s)`
      : mode === 'high'
        ? `${en.chat.highShieldLabel} · ${en.chat.viewerGuardTag}`
        : en.chat.verifiedStatus;

  return (
    <ScreenShell
      onBack={onBack}
      backLabel={contact.localAlias}
      softNotice={noFaceWarning}
      onLockNow={onLockNow}
      rightAction={
        <View style={styles.callRow}>
          <Button
            compact
            variant="ghost"
            accessibilityLabel={en.chat.voiceCallLabel}
            title="Call"
            disabled={contact.blocked || contact.identityChanged}
            onPress={onStartVoiceCall}
          />
          <Button
            compact
            variant="ghost"
            accessibilityLabel={en.chat.videoCallLabel}
            title="Video"
            disabled={contact.blocked || contact.identityChanged}
            onPress={onStartVideoCall}
          />
          <Button
            compact
            variant="ghost"
            accessibilityLabel={en.contactDetails.title}
            title="Info"
            onPress={onOpenContactDetails}
          />
        </View>
      }
    >
      <View style={styles.root}>
        {!keyboardVisible ? (
          <View style={styles.trustRow}>
            <Avatar alias={contact.localAlias} photoUri={contact.peerPhotoDataUri} size={30} />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={trustLine}
              onPress={onOpenContactDetails}
              style={styles.flex}
            >
              <Text
                numberOfLines={1}
                ellipsizeMode="tail"
                style={[
                  styles.trustSub,
                  contact.identityChanged ? styles.dangerText : undefined,
                ]}
                allowFontScaling
                maxFontSizeMultiplier={1.8}
              >
                {contact.peerDisplayName && contact.peerDisplayName !== contact.localAlias
                  ? `~${contact.peerDisplayName} · ${trustLine}`
                  : trustLine}
              </Text>
            </Pressable>
          </View>
        ) : null}
        {!keyboardVisible && mode === 'standard' && contact.strictestMode === 'standard' && contact.verified && !contact.identityChanged && !contact.blocked ? (
          <BrowserLink key={contact.routeId + generation} generation={generation} messages={messages} onDraft={onChangeDraft} draft={draft} />
        ) : null}

        {error ? (
          <Banner message={error.message} tone="danger" onDismiss={onDismissError} />
        ) : null}

        {network === 'offline' ? (
          <Banner message={en.inbox.offlineBanner} tone="warning" />
        ) : null}

        {!keyboardVisible ? (
          <View style={styles.retentionRow}>
            <Text style={styles.readClearNotice} allowFontScaling maxFontSizeMultiplier={1.8}>
              {retentionMode === '6h'
                ? en.chat.readClear6h
                : retentionMode === '24h'
                  ? en.chat.readClear24h
                  : en.chat.readClearNotice}
            </Text>
            {onChangeRetention ? (
              <View style={styles.retentionPills}>
                {([
                  ['after_view', 'View'],
                  ['6h', '6h'],
                  ['24h', '24h'],
                ] as const).map(([id, lbl]) => {
                  const active = retentionMode === id;
                  return (
                    <Pressable
                      key={id}
                      testID={`retention-${id}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      onPress={() => onChangeRetention(id)}
                      style={[styles.retentionChip, active ? styles.retentionChipActive : undefined]}
                    >
                      <Text style={[styles.retentionChipText, active ? styles.retentionChipTextActive : undefined]}>
                        {lbl}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : null}
          </View>
        ) : null}

        <FlatList
          ref={listRef}
          data={messages}
          keyExtractor={(item) => item.messageHandle}
          contentContainerStyle={styles.listContent}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="none"
          initialNumToRender={16}
          maxToRenderPerBatch={10}
          windowSize={7}
          onContentSizeChange={() => listRef.current?.scrollToEnd({ animated: false })}
          renderItem={({ item }) => {
            const isOut = item.direction === 'out';
            const isMedia = item.kind !== 'text';
            return (
              <View
                style={[
                  styles.bubble,
                  isOut ? styles.outBubble : styles.inBubble,
                ]}
              >
                {isMedia ? (
                  item.consumed ? (
                    <Text style={isOut ? styles.outMuted : styles.inMuted}>
                      {en.chat.mediaExpired}
                    </Text>
                  ) : (
                    <Button
                      compact
                      variant={isOut ? 'secondary' : 'primary'}
                      title={
                        item.kind === 'photo'
                          ? `${en.chat.openPhoto} · ${item.viewOnceSeconds ?? 5}s`
                          : item.kind === 'video'
                            ? en.chat.openVideo
                            : en.chat.openVoice
                      }
                      onPress={() => setConfirmMediaHandle(item.messageHandle)}
                    />
                  )
                ) : (
                  <Text
                    style={isOut ? styles.outText : styles.inText}
                    allowFontScaling
                    maxFontSizeMultiplier={2.2}
                  >
                    {item.ephemeralViewLabel ?? ''}
                  </Text>
                )}

                {isOut ? (
                  <Pressable
                    disabled={item.status !== 'failed'}
                    onPress={() => onRetryMessage(item.messageHandle)}
                  >
                    <Text style={styles.statusTag}>
                      {statusLabel(item.status)}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            );
          }}
        />

        {coordinator && !contact.blocked && !contact.identityChanged ? (
          <MediaShareScreen key={contact.routeId + generation} coordinator={coordinator}
            route={contact.routeId} generation={generation} pick={pick} />
        ) : null}
        <View style={styles.composerRow}>
          <Button
            variant="secondary"
            accessibilityLabel={en.chat.attachLabel}
            title="+"
            disabled={contact.blocked || contact.identityChanged}
            onPress={() => setPick(n => n + 1)}
            style={styles.iconBtn}
          />
          {onStartVoiceNote && onStopVoiceNote ? (
            <Button
              testID="chat-voice-btn"
              compact
              variant={isRecordingVoice ? 'danger' : 'secondary'}
              accessibilityLabel={isRecordingVoice ? 'Stop and send voice note' : 'Record voice note'}
              title={isRecordingVoice ? 'Stop' : 'Mic'}
              disabled={contact.blocked || contact.identityChanged}
              onPress={isRecordingVoice ? onStopVoiceNote : onStartVoiceNote}
              style={styles.micBtn}
            />
          ) : null}
          <TextInput
            ref={composerRef}
            testID="chat-composer-input"
            value={draft}
            onChangeText={onChangeDraft}
            placeholder={en.chat.composerPlaceholder}
            placeholderTextColor={tokens.colors.muted}
            multiline
            maxLength={4000}
            autoComplete="off"
            autoCorrect={false}
            spellCheck={false}
            textContentType="none"
            importantForAutofill="no"
            keyboardAppearance="dark"
            disableFullscreenUI
            returnKeyType="send"
            submitBehavior="blurAndSubmit"
            onSubmitEditing={handleSendText}
            editable={!contact.blocked && !contact.identityChanged}
            style={styles.composerInput}
          />
          <Button
            testID="chat-send-btn"
            variant="primary"
            accessibilityLabel={en.chat.sendLabel}
            title={en.chat.sendLabel}
            disabled={
              contact.blocked ||
              contact.identityChanged ||
              draft.trim().length === 0
            }
            onPress={handleSendText}
          />
        </View>
      </View>

      <Modal
        visible={confirmMediaHandle !== null}
        transparent
        animationType="none"
        onRequestClose={() => setConfirmMediaHandle(null)}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>{en.chat.viewOnceWarningTitle}</Text>
            <Text style={styles.modalBody}>{en.chat.viewOnceWarningBody}</Text>
            <View style={styles.modalActions}>
              <Button
                variant="secondary"
                title={en.lock.cancel}
                onPress={() => setConfirmMediaHandle(null)}
                style={styles.flex}
              />
              <Button
                variant="primary"
                title={en.chat.confirmOpen}
                onPress={() => {
                  const target = confirmMediaHandle;
                  setConfirmMediaHandle(null);
                  if (target) {
                    onOpenViewOnceMedia(target);
                  }
                }}
                style={styles.flex}
              />
            </View>
          </View>
        </View>
      </Modal>
    </ScreenShell>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    gap: tokens.space.sm,
  },
  callRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: tokens.space.xs,
  },
  trustRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: tokens.space.sm,
  },
  trustSub: {
    color: tokens.colors.muted,
    fontSize: tokens.type.small,
  },
  dangerText: {
    color: tokens.colors.danger,
  },
  retentionRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: tokens.space.xs,
    paddingVertical: tokens.space.xs,
  },
  retentionPills: {
    flexDirection: 'row',
    gap: 4,
  },
  retentionChip: {
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 99,
    backgroundColor: tokens.colors.surface,
    borderWidth: 1,
    borderColor: 'rgba(166, 242, 206, 0.16)',
  },
  retentionChipActive: {
    backgroundColor: tokens.colors.mint,
    borderColor: tokens.colors.mint,
  },
  retentionChipText: {
    fontSize: 11,
    fontWeight: '700',
    color: tokens.colors.muted,
  },
  retentionChipTextActive: {
    color: tokens.colors.onMint,
  },
  readClearNotice: {
    color: tokens.colors.muted,
    fontSize: tokens.type.small,
    flexShrink: 1,
  },
  listContent: {
    flexGrow: 1,
    justifyContent: 'flex-end',
    gap: tokens.space.sm,
    paddingVertical: tokens.space.sm,
  },
  bubble: {
    maxWidth: '82%',
    borderRadius: 18,
    paddingHorizontal: 14,
    paddingVertical: 10,
    gap: 4,
    borderWidth: StyleSheet.hairlineWidth,
  },
  inBubble: {
    alignSelf: 'flex-start',
    backgroundColor: '#12292d',
    borderColor: 'rgba(166, 242, 206, 0.12)',
    borderBottomLeftRadius: 5,
  },
  outBubble: {
    alignSelf: 'flex-end',
    backgroundColor: '#0d4a3a',
    borderColor: 'rgba(47, 210, 154, 0.28)',
    borderBottomRightRadius: 5,
  },
  inText: {
    color: tokens.colors.text,
    fontSize: tokens.type.body,
    lineHeight: 22,
  },
  outText: {
    color: '#eef7f4',
    fontSize: tokens.type.body,
    lineHeight: 22,
  },
  inMuted: {
    color: tokens.colors.muted,
    fontSize: tokens.type.small,
  },
  outMuted: {
    color: '#a6f2ce',
    fontSize: tokens.type.small,
  },
  statusTag: {
    color: '#a6f2ce',
    fontSize: 11,
    opacity: 0.85,
    alignSelf: 'flex-end',
  },
  composerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: tokens.space.xs,
    paddingTop: tokens.space.xs,
  },
  iconBtn: {
    width: 42,
    minHeight: 42,
    paddingHorizontal: 0,
  },
  micBtn: {
    minWidth: 46,
    minHeight: 42,
    paddingHorizontal: 8,
  },
  composerInput: {
    flex: 1,
    minHeight: 42,
    maxHeight: 88,
    backgroundColor: tokens.colors.surface,
    color: tokens.colors.text,
    borderRadius: tokens.radius.bubble,
    paddingHorizontal: tokens.space.md,
    paddingVertical: 8,
    fontSize: tokens.type.body,
    textAlignVertical: 'center',
    includeFontPadding: false,
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(7, 23, 25, 0.92)',
    justifyContent: 'center',
    padding: tokens.space.lg,
  },
  modalCard: {
    backgroundColor: tokens.colors.surface,
    borderRadius: tokens.radius.panel,
    padding: tokens.space.lg,
    gap: tokens.space.md,
  },
  modalTitle: {
    color: tokens.colors.text,
    fontSize: tokens.type.title,
    fontWeight: '700',
  },
  modalBody: {
    color: tokens.colors.muted,
    fontSize: tokens.type.body,
    lineHeight: 22,
  },
  modalActions: {
    flexDirection: 'row',
    gap: tokens.space.sm,
  },
  flex: {
    flex: 1,
  },
});
