import React, { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Avatar } from '../components/Avatar';
import { Button } from '../components/Button';
import { ScreenShell } from '../components/ScreenShell';
import {
  getQualityProfile,
  type CallQualityPreset,
  type CallQualityStageId,
} from '../calls/adaptiveQuality';
import { en } from '../i18n/en';
import { tokens } from '../theme/tokens';
import type { OpaqueCallState, ProtectionMode } from '../native/types';

interface CallScreenProps {
  alias: string;
  peerPhotoUri?: string | null | undefined;
  mode: ProtectionMode;
  call: OpaqueCallState;
  qualityStage?: CallQualityStageId;
  qualityPreset?: CallQualityPreset;
  onChangeQualityPreset?: (preset: CallQualityPreset) => void;
  onAccept: () => void;
  onDecline: () => void;
  onToggleMute: () => void;
  onToggleVideo: () => void;
  onToggleSpeaker: () => void;
  onFlipCamera: () => void;
  onEndCall: () => void;
}

const QUALITY_OPTIONS: Array<{ id: CallQualityPreset; label: string }> = [
  { id: 'auto', label: 'Auto' },
  { id: 'low_audio', label: 'Audio' },
  { id: 'saver_video', label: '180p' },
  { id: 'balanced_video', label: '360p' },
  { id: 'hd_video', label: 'HD' },
];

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
  peerPhotoUri,
  mode,
  call,
  qualityStage,
  qualityPreset,
  onChangeQualityPreset,
  onAccept,
  onDecline,
  onToggleMute,
  onToggleVideo,
  onToggleSpeaker,
  onFlipCamera,
  onEndCall,
}: CallScreenProps): React.JSX.Element {
  const [localPreset, setLocalPreset] = useState<CallQualityPreset>('auto');
  const activePreset = qualityPreset ?? localPreset;
  const effectiveStageId: CallQualityStageId =
    qualityStage ??
    (activePreset === 'auto'
      ? call.isVideo
        ? 'balanced_video'
        : 'low_audio'
      : activePreset);
  const profile = getQualityProfile(effectiveStageId);
  const isLowBand = profile.rank <= 2;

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

  const selectPreset = (preset: CallQualityPreset) => {
    setLocalPreset(preset);
    onChangeQualityPreset?.(preset);
  };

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
            <Avatar alias={alias} photoUri={peerPhotoUri} size={96} />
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
          <View style={[styles.qualityPill, isLowBand ? styles.qualityPillLow : undefined]}>
            <View style={[styles.qualityDot, isLowBand ? styles.qualityDotLow : undefined]} />
            <Text style={[styles.qualityText, isLowBand ? styles.qualityTextLow : undefined]}>
              {activePreset === 'auto' ? `Auto · ${profile.label}` : profile.label}
            </Text>
          </View>
          {call.isVideo && profile.audioOnly ? (
            <Text style={styles.warningNote}>
              Video paused to keep audio clear on low internet speed.
            </Text>
          ) : null}
          <Text style={styles.disclosure} allowFontScaling maxFontSizeMultiplier={1.8}>
            {en.calls.systemTraceDisclosure}
          </Text>
          {call.cameraEnabled && !profile.audioOnly ? (
            <Text style={styles.disclosure} allowFontScaling maxFontSizeMultiplier={1.8}>
              {en.calls.videoConsentDisclosure}
            </Text>
          ) : null}
        </View>

        <View style={styles.controlsWrap}>
          <View style={styles.qualityCard}>
            <Text style={styles.qualityCardTitle}>Call quality</Text>
            <View style={styles.presetRow}>
              {(call.isVideo ? QUALITY_OPTIONS : QUALITY_OPTIONS.slice(0, 2)).map((opt) => {
                const selected = activePreset === opt.id;
                return (
                  <Pressable
                    key={opt.id}
                    testID={`call-quality-${opt.id}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    onPress={() => selectPreset(opt.id)}
                    style={[styles.presetBtn, selected ? styles.presetBtnActive : undefined]}
                  >
                    <Text style={[styles.presetLabel, selected ? styles.presetLabelActive : undefined]}>
                      {opt.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            <Text style={styles.qualityHint}>
              Adapts automatically to the slower internet speed on both phones (Opus DTX + FEC).
            </Text>
          </View>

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
              {call.cameraEnabled && mode !== 'maximum' && !profile.audioOnly ? (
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
    paddingVertical: tokens.space.lg,
    gap: tokens.space.lg,
  },
  relayTag: {
    color: tokens.colors.mint,
    fontSize: tokens.type.small,
    fontWeight: '600',
  },
  center: {
    alignItems: 'center',
    gap: tokens.space.sm,
    paddingTop: tokens.space.md,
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
  qualityPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: tokens.space.xs,
    backgroundColor: tokens.colors.mintSubtle,
    borderColor: tokens.colors.mintBorder,
    borderWidth: 1,
    borderRadius: tokens.radius.pill,
    paddingHorizontal: tokens.space.md,
    paddingVertical: 5,
    marginTop: tokens.space.xs,
  },
  qualityPillLow: {
    backgroundColor: '#2B2418',
    borderColor: 'rgba(255, 209, 154, 0.45)',
  },
  qualityDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
    backgroundColor: tokens.colors.mint,
  },
  qualityDotLow: {
    backgroundColor: tokens.colors.warning,
  },
  qualityText: {
    color: tokens.colors.mint,
    fontSize: 12,
    fontWeight: '700',
  },
  qualityTextLow: {
    color: tokens.colors.warning,
  },
  warningNote: {
    color: tokens.colors.warning,
    fontSize: tokens.type.small,
    textAlign: 'center',
    maxWidth: 300,
  },
  disclosure: {
    color: tokens.colors.muted,
    fontSize: tokens.type.small,
    textAlign: 'center',
    lineHeight: 19,
    maxWidth: 320,
  },
  controlsWrap: {
    gap: tokens.space.sm,
  },
  qualityCard: {
    backgroundColor: tokens.colors.surface,
    borderRadius: tokens.radius.panel,
    padding: tokens.space.md,
    gap: tokens.space.sm,
  },
  qualityCardTitle: {
    color: tokens.colors.text,
    fontSize: tokens.type.small,
    fontWeight: '700',
  },
  presetRow: {
    flexDirection: 'row',
    gap: tokens.space.xs,
  },
  presetBtn: {
    flex: 1,
    minHeight: 38,
    borderRadius: tokens.radius.pill,
    backgroundColor: tokens.colors.raised,
    alignItems: 'center',
    justifyContent: 'center',
  },
  presetBtnActive: {
    backgroundColor: tokens.colors.mint,
  },
  presetLabel: {
    color: tokens.colors.muted,
    fontSize: 12,
    fontWeight: '700',
  },
  presetLabelActive: {
    color: tokens.colors.onMint,
  },
  qualityHint: {
    color: tokens.colors.muted,
    fontSize: 12,
    lineHeight: 17,
  },
  row: {
    flexDirection: 'row',
    gap: tokens.space.sm,
  },
  flex: {
    flex: 1,
  },
});
