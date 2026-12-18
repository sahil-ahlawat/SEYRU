import React from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { Avatar } from '../components/Avatar';
import { Button } from '../components/Button';
import { ScreenShell } from '../components/ScreenShell';
import { en } from '../i18n/en';
import { tokens } from '../theme/tokens';
import type { OpaqueCallState, ProtectionMode } from '../native/types';

interface CallScreenProps {
  alias: string;
  mode: ProtectionMode;
  call: OpaqueCallState;
  onAccept: () => void;
  onDecline: () => void;
  onToggleMute: () => void;
  onToggleVideo: () => void;
  onToggleSpeaker: () => void;
  onFlipCamera: () => void;
  onEndCall: () => void;
}

function formatDuration(totalSeconds: number): string {
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function callStateLabel(call: OpaqueCallState): string {
  switch (call.state) {
    case 'incoming':
      return en.calls.stateIncoming;
    case 'outgoing':
      return en.calls.stateOutgoing;
    case 'ringing':
      return en.calls.stateRinging;
    case 'connecting':
      return en.calls.stateConnecting;
    case 'active':
      return formatDuration(call.durationSeconds);
    case 'reconnecting':
      return en.calls.stateReconnecting;
    case 'held_privacy':
      return `${en.calls.stateHeldPrivacy} (${call.heldCountdownSeconds}s)`;
    case 'busy':
      return en.calls.stateBusy;
    case 'timeout':
      return en.calls.stateTimeout;
    case 'declined':
      return en.calls.stateDeclined;
    case 'missed':
      return en.calls.stateMissed;
    case 'ended':
    case 'idle':
      return en.calls.stateEnded;
  }
}

export function CallScreen({
  alias,
  mode,
  call,
  onAccept,
  onDecline,
  onToggleMute,
  onToggleVideo,
  onToggleSpeaker,
  onFlipCamera,
  onEndCall,
}: CallScreenProps): React.JSX.Element {
  const title = call.isVideo ? en.calls.videoTitle : en.calls.voiceTitle;
  const shieldLabel =
    mode === 'maximum'
      ? en.chat.maximumShieldLabel
      : mode === 'high'
        ? en.chat.highShieldLabel
        : null;
  const relayLabel =
    mode !== 'standard' || call.relayOnly
      ? `${shieldLabel ? shieldLabel + ' • ' : ''}${en.calls.relayOn}`
      : en.calls.directMode;

  return (
    <ScreenShell
      onBack={onEndCall}
      backLabel={title}
      rightAction={
        <Text style={styles.relayTag} allowFontScaling maxFontSizeMultiplier={1.8}>
          {relayLabel}
        </Text>
      }
    >
      <ScrollView contentContainerStyle={styles.container} showsVerticalScrollIndicator={false}>
        <View style={styles.center}>
          <View style={styles.avatarRing}>
            <Avatar alias={alias} size={96} />
          </View>
          <Text style={styles.alias} allowFontScaling maxFontSizeMultiplier={2.2}>
            {alias}
          </Text>
          <Text
            style={[
              styles.stateText,
              call.state === 'held_privacy' ? styles.dangerText : undefined,
            ]}
            allowFontScaling
            maxFontSizeMultiplier={2.0}
          >
            {callStateLabel(call)}
          </Text>
          <Text style={styles.disclosure} allowFontScaling maxFontSizeMultiplier={1.8}>
            {en.calls.systemTraceDisclosure}
          </Text>
          {call.cameraEnabled ? (
            <Text style={styles.disclosure} allowFontScaling maxFontSizeMultiplier={1.8}>
              {en.calls.videoConsentDisclosure}
            </Text>
          ) : null}
        </View>

        <View style={styles.controlsWrap}>
          {call.state === 'incoming' ? (
            <View style={styles.row}>
              <Button
                variant="danger"
                title={en.calls.decline}
                onPress={onDecline}
                style={styles.flex}
              />
              <Button
                variant="primary"
                title={en.calls.accept}
                onPress={onAccept}
                style={styles.flex}
              />
            </View>
          ) : (
            <>
              <View style={styles.row}>
                <Button
                  compact
                  variant={call.muted ? 'primary' : 'secondary'}
                  title={call.muted ? en.calls.unmute : en.calls.mute}
                  accessibilityLabel={call.muted ? en.calls.unmute : en.calls.mute}
                  onPress={onToggleMute}
                  style={styles.flex}
                />
                <Button
                  compact
                  variant={call.cameraEnabled ? 'primary' : 'secondary'}
                  title={en.calls.video}
                  accessibilityLabel={`${en.calls.video} ${call.cameraEnabled ? 'on' : 'off'}`}
                  onPress={onToggleVideo}
                  style={styles.flex}
                />
                <Button
                  compact
                  variant={call.speakerEnabled ? 'primary' : 'secondary'}
                  title={call.audioRouteLabel || en.calls.speaker}
                  accessibilityLabel={`${en.calls.audioRoute}: ${call.audioRouteLabel || en.calls.speaker}`}
                  onPress={onToggleSpeaker}
                  style={styles.flex}
                />
              </View>
              {call.cameraEnabled && mode !== 'maximum' ? (
                <Button
                  compact
                  variant="secondary"
                  title={en.calls.flipCamera}
                  onPress={onFlipCamera}
                />
              ) : null}
              <Button
                testID="call-end-btn"
                variant="danger"
                title={en.calls.endCall}
                onPress={onEndCall}
              />
            </>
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
    paddingVertical: tokens.space.xl,
    gap: tokens.space.xl,
  },
  relayTag: {
    color: tokens.colors.mint,
    fontSize: tokens.type.small,
    fontWeight: '600',
  },
  center: {
    alignItems: 'center',
    gap: tokens.space.md,
    paddingTop: tokens.space.lg,
  },
  avatarRing: {
    width: 112,
    height: 112,
    borderRadius: 56,
    borderWidth: 2,
    borderColor: tokens.colors.mintBorder,
    alignItems: 'center',
    justifyContent: 'center',
  },
  alias: {
    color: tokens.colors.text,
    fontSize: tokens.type.hero,
    fontWeight: '700',
    textAlign: 'center',
  },
  stateText: {
    color: tokens.colors.muted,
    fontSize: tokens.type.body,
    fontWeight: '600',
    textAlign: 'center',
  },
  dangerText: {
    color: tokens.colors.danger,
  },
  disclosure: {
    color: tokens.colors.muted,
    fontSize: tokens.type.small,
    textAlign: 'center',
    lineHeight: 19,
    maxWidth: 320,
  },
  controlsWrap: {
    gap: tokens.space.md,
  },
  row: {
    flexDirection: 'row',
    gap: tokens.space.sm,
  },
  flex: {
    flex: 1,
  },
});
