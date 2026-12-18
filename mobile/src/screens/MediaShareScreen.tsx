import React, { useState } from 'react';
import { ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Banner } from '../components/Banner';
import { Button } from '../components/Button';
import { ScreenShell } from '../components/ScreenShell';
import { en } from '../i18n/en';
import { tokens } from '../theme/tokens';
import type { NativeErrorPayload, ProtectionMode } from '../native/types';

interface MediaShareScreenProps {
  mode: ProtectionMode;
  cameraAvailable: boolean;
  micAvailable: boolean;
  uploadingProgress: number | null;
  error: NativeErrorPayload | null;
  onCapturePhoto: (ttlSeconds: 5 | 10 | 30, caption: string) => void;
  onCaptureVideo: (caption: string) => void;
  onPickMedia: (ttlSeconds: 5 | 10 | 30, caption: string) => void;
  onStartVoiceRecording: () => void;
  onStopVoiceRecording: (caption: string) => void;
  onCancelUpload: () => void;
  onBack: () => void;
  onLockNow: () => void;
  onDismissError: () => void;
}

export function MediaShareScreen({
  mode,
  cameraAvailable,
  micAvailable,
  uploadingProgress,
  error,
  onCapturePhoto,
  onCaptureVideo,
  onPickMedia,
  onStartVoiceRecording,
  onStopVoiceRecording,
  onCancelUpload,
  onBack,
  onLockNow,
  onDismissError,
}: MediaShareScreenProps): React.JSX.Element {
  const [ttl, setTtl] = useState<5 | 10 | 30>(5);
  const [caption, setCaption] = useState('');
  const [recording, setRecording] = useState(false);

  return (
    <ScreenShell
      title={en.media.sheetTitle}
      subtitle={`${en.media.metadataStripped} ${en.media.noAutoSave}`}
      onBack={onBack}
      onLockNow={onLockNow}
    >
      <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        {error ? (
          <Banner message={error.message} tone="danger" onDismiss={onDismissError} />
        ) : null}

        <View style={styles.card}>
          <Text style={styles.label}>{en.media.timerLabel}</Text>
          <View style={styles.timerRow}>
            {([5, 10, 30] as const).map((sec) => {
              const lockedMax = mode === 'maximum' && sec !== 5;
              return (
                <Button
                  key={sec}
                  compact
                  disabled={lockedMax}
                  variant={ttl === sec ? 'primary' : 'secondary'}
                  title={`${sec}s`}
                  onPress={() => setTtl(sec)}
                  style={styles.flex}
                />
              );
            })}
          </View>
          <TextInput
            value={caption}
            onChangeText={setCaption}
            placeholder={en.media.captionPlaceholder}
            placeholderTextColor={tokens.colors.muted}
            autoComplete="off"
            autoCorrect={false}
            style={styles.input}
          />
        </View>

        {uploadingProgress !== null ? (
          <View style={styles.card}>
            <Text style={styles.label}>
              {en.media.uploading} {Math.round(uploadingProgress * 100)}%
            </Text>
            <Button
              variant="danger"
              title={en.media.cancelUpload}
              onPress={onCancelUpload}
            />
          </View>
        ) : (
          <View style={styles.actions}>
            <Button
              variant="primary"
              disabled={!cameraAvailable}
              title={en.media.cameraPhoto}
              onPress={() => onCapturePhoto(ttl, caption.trim())}
            />
            <Button
              variant="secondary"
              disabled={!cameraAvailable}
              title={en.media.cameraVideo}
              onPress={() => onCaptureVideo(caption.trim())}
            />
            <Button
              variant="secondary"
              title={en.media.systemPicker}
              onPress={() => onPickMedia(ttl, caption.trim())}
            />
            {!recording ? (
              <Button
                variant="secondary"
                disabled={!micAvailable}
                title={`${en.media.voiceNote} (${en.media.tapToStart})`}
                onPress={() => {
                  setRecording(true);
                  onStartVoiceRecording();
                }}
              />
            ) : (
              <Button
                variant="primary"
                title={en.media.tapToStop}
                onPress={() => {
                  setRecording(false);
                  onStopVoiceRecording(caption.trim());
                }}
              />
            )}
          </View>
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
  card: {
    backgroundColor: tokens.colors.surface,
    borderRadius: tokens.radius.panel,
    padding: tokens.space.lg,
    gap: tokens.space.md,
  },
  label: {
    color: tokens.colors.text,
    fontSize: tokens.type.body,
    fontWeight: '700',
  },
  timerRow: {
    flexDirection: 'row',
    gap: tokens.space.sm,
  },
  input: {
    backgroundColor: tokens.colors.ink,
    color: tokens.colors.text,
    borderRadius: tokens.radius.bubble,
    paddingHorizontal: tokens.space.base,
    paddingVertical: tokens.space.md,
    fontSize: tokens.type.body,
  },
  actions: {
    gap: tokens.space.md,
  },
  flex: {
    flex: 1,
  },
});
