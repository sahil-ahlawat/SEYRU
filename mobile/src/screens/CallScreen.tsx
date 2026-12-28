import React, { useState } from 'react';
import {
  Pressable,
  SafeAreaView,
  StatusBar,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { Avatar } from '../components/Avatar';
import { Button } from '../components/Button';
import {
  getQualityProfile,
  type CallQualityPreset,
  type CallQualityStageId,
} from '../calls/adaptiveQuality';
import { en } from '../i18n/en';
import { tokens } from '../theme/tokens';
import type { OpaqueCallState, ProtectionMode } from '../native/types';

type RtcViewComponent = React.ComponentType<{
  streamURL: string;
  objectFit?: 'contain' | 'cover';
  mirror?: boolean;
  zOrder?: number;
  style?: object;
}>;

function loadRtcView(): RtcViewComponent | null {
  try {
    // Loaded lazily so Jest/headless tests pass cleanly without native WebRTC linked.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require('react-native-webrtc') as { RTCView?: RtcViewComponent };
    return mod.RTCView ?? null;
  } catch {
    return null;
  }
}

interface CallScreenProps {
  alias: string;
  peerPhotoUri?: string | null | undefined;
  mode: ProtectionMode;
  call: OpaqueCallState;
  localStreamUrl?: string;
  remoteStreamUrl?: string;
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
  localStreamUrl = '',
  remoteStreamUrl = '',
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
  const [showQuality, setShowQuality] = useState(false);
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

  const RTCView = call.isVideo ? loadRtcView() : null;
  const hasRemoteVideo = Boolean(call.isVideo && RTCView && remoteStreamUrl);
  const hasLocalVideo = Boolean(call.isVideo && call.cameraEnabled && !profile.audioOnly && RTCView && localStreamUrl);

  const shieldLabel =
    mode === 'maximum'
      ? en.chat.maximumShieldLabel
      : mode === 'high'
        ? en.chat.highShieldLabel
        : null;
  const relayLabel =
    mode !== 'standard' || call.relayOnly
      ? `${shieldLabel ? shieldLabel + ' · ' : ''}${en.calls.relayOn}`
      : 'Encrypted';

  const selectPreset = (preset: CallQualityPreset) => {
    setLocalPreset(preset);
    onChangeQualityPreset?.(preset);
    setShowQuality(false);
  };

  return (
    <View style={styles.fullscreen}>
      <StatusBar hidden={call.isVideo} barStyle="light-content" backgroundColor="#040c0d" />

      {/* Full-bleed remote video background */}
      {hasRemoteVideo && RTCView ? (
        <RTCView streamURL={remoteStreamUrl} objectFit="cover" style={StyleSheet.absoluteFillObject} />
      ) : (
        <View style={styles.centerFallback}>
          <View style={styles.avatarRing}>
            <Avatar alias={alias} photoUri={peerPhotoUri} size={112} />
          </View>
          <Text style={styles.aliasCenter} allowFontScaling maxFontSizeMultiplier={2.0}>
            {alias}
          </Text>
          <Text
            style={[
              styles.stateCenter,
              call.state === 'held_privacy' ? styles.dangerText : undefined,
            ]}
            allowFontScaling
            maxFontSizeMultiplier={1.8}
          >
            {callStateLabel(call)}
          </Text>
          {call.isVideo && profile.audioOnly ? (
            <Text style={styles.warningNote}>
              Video paused to keep audio clear on low bandwidth.
            </Text>
          ) : null}
        </View>
      )}

      {/* Floating top overlay */}
      <SafeAreaView style={styles.topOverlay}>
        <View style={styles.topBar}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="End call and go back"
            onPress={onEndCall}
            style={styles.glassChip}
          >
            <Text style={styles.glassChipText}>‹ Back</Text>
          </Pressable>
          <View style={styles.topCenter}>
            <Text style={styles.topAlias} numberOfLines={1}>
              {alias}
            </Text>
            <Text style={styles.topSub}>
              {callStateLabel(call)} · {relayLabel}
            </Text>
          </View>
          <Pressable
            testID="call-quality-toggle"
            accessibilityRole="button"
            accessibilityLabel="Call quality"
            onPress={() => setShowQuality((v) => !v)}
            style={[styles.glassChip, isLowBand ? styles.qualityPillLow : undefined]}
          >
            <Text style={[styles.glassChipText, isLowBand ? styles.qualityTextLow : undefined]}>
              {activePreset === 'auto' ? profile.label : activePreset.toUpperCase()}
            </Text>
          </Pressable>
        </View>
      </SafeAreaView>

      {/* Corner PiP local camera preview */}
      {hasLocalVideo && RTCView ? (
        <View style={styles.pipWrap}>
          <RTCView streamURL={localStreamUrl} objectFit="cover" mirror zOrder={1} style={styles.pipVideo} />
        </View>
      ) : null}

      {/* Floating bottom dock */}
      <SafeAreaView style={styles.bottomOverlay}>
        {showQuality ? (
          <View style={styles.qualityCard}>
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
              Adapts automatically to both endpoints (Opus DTX + FEC).
            </Text>
          </View>
        ) : null}

        <View style={styles.dock}>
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
                {call.cameraEnabled && mode !== 'maximum' && !profile.audioOnly ? (
                  <Button
                    compact
                    variant="secondary"
                    title={en.calls.flipCamera}
                    onPress={onFlipCamera}
                  />
                ) : null}
              </View>
              <Button
                testID="call-end-btn"
                variant="danger"
                title={en.calls.endCall}
                onPress={onEndCall}
              />
            </>
          )}
        </View>
      </SafeAreaView>
    </View>
  );
}

const styles = StyleSheet.create({
  fullscreen: {
    flex: 1,
    backgroundColor: '#040c0d',
  },
  centerFallback: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: tokens.space.xl,
    gap: tokens.space.sm,
    backgroundColor: '#061518',
  },
  avatarRing: {
    width: 132,
    height: 132,
    borderRadius: 66,
    borderWidth: 2,
    borderColor: tokens.colors.mintBorder,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(47, 210, 154, 0.08)',
  },
  aliasCenter: {
    color: tokens.colors.text,
    fontSize: tokens.type.hero,
    fontWeight: '700',
    textAlign: 'center',
    marginTop: tokens.space.sm,
  },
  stateCenter: {
    color: tokens.colors.muted,
    fontSize: tokens.type.body,
    fontWeight: '600',
    textAlign: 'center',
  },
  dangerText: {
    color: tokens.colors.danger,
  },
  warningNote: {
    color: tokens.colors.warning,
    fontSize: tokens.type.small,
    textAlign: 'center',
    maxWidth: 300,
    marginTop: tokens.space.xs,
  },
  topOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    backgroundColor: 'rgba(4, 12, 13, 0.58)',
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: tokens.space.sm,
    paddingHorizontal: tokens.space.md,
    paddingVertical: tokens.space.sm,
  },
  topCenter: {
    flex: 1,
    alignItems: 'center',
  },
  topAlias: {
    color: tokens.colors.text,
    fontSize: 16,
    fontWeight: '700',
  },
  topSub: {
    color: tokens.colors.mint,
    fontSize: 11.5,
    fontWeight: '600',
  },
  glassChip: {
    minHeight: 36,
    paddingHorizontal: 12,
    borderRadius: tokens.radius.pill,
    backgroundColor: 'rgba(16, 38, 41, 0.78)',
    borderWidth: 1,
    borderColor: 'rgba(166, 242, 206, 0.25)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  glassChipText: {
    color: tokens.colors.text,
    fontSize: 12,
    fontWeight: '700',
  },
  qualityPillLow: {
    backgroundColor: '#2B2418',
    borderColor: 'rgba(255, 209, 154, 0.45)',
  },
  qualityTextLow: {
    color: tokens.colors.warning,
  },
  pipWrap: {
    position: 'absolute',
    right: 16,
    bottom: 168,
    width: 108,
    height: 152,
    borderRadius: 16,
    overflow: 'hidden',
    borderWidth: 2,
    borderColor: tokens.colors.mint,
    backgroundColor: '#071719',
    elevation: 6,
  },
  pipVideo: {
    width: '100%',
    height: '100%',
  },
  bottomOverlay: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(4, 12, 13, 0.7)',
    paddingHorizontal: tokens.space.md,
    paddingTop: tokens.space.sm,
    paddingBottom: tokens.space.md,
    gap: tokens.space.sm,
  },
  dock: {
    gap: tokens.space.sm,
  },
  qualityCard: {
    backgroundColor: 'rgba(16, 38, 41, 0.92)',
    borderRadius: tokens.radius.panel,
    padding: tokens.space.md,
    gap: tokens.space.xs,
    borderWidth: 1,
    borderColor: 'rgba(166, 242, 206, 0.16)',
  },
  presetRow: {
    flexDirection: 'row',
    gap: tokens.space.xs,
  },
  presetBtn: {
    flex: 1,
    minHeight: 36,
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
    fontSize: 11.5,
    textAlign: 'center',
  },
  row: {
    flexDirection: 'row',
    gap: tokens.space.xs,
    alignItems: 'center',
  },
  flex: {
    flex: 1,
  },
});
