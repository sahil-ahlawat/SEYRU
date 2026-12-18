import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Button } from '../components/Button';
import { ScreenShell } from '../components/ScreenShell';
import { tokens } from '../theme/tokens';

interface PhotoViewerScreenProps {
  mediaHandle: string;
  ttlSeconds: number;
  onClose: (mediaHandle: string) => void;
  onLockNow: () => void;
}

/**
 * Guarded view-once media presentation shell.
 * Actual decoded pixel buffer / playback key resides in native surface and is destroyed on close/lock.
 */
export function PhotoViewerScreen({
  mediaHandle,
  ttlSeconds,
  onClose,
  onLockNow,
}: PhotoViewerScreenProps): React.JSX.Element {
  const [remaining, setRemaining] = useState(ttlSeconds);

  useEffect(() => {
    const id = setInterval(() => {
      setRemaining((prev) => {
        if (prev <= 1) {
          clearInterval(id);
          onClose(mediaHandle);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(id);
  }, [mediaHandle, onClose]);

  return (
    <ScreenShell
      onBack={() => onClose(mediaHandle)}
      backLabel="Close"
      onLockNow={onLockNow}
    >
      <View style={styles.frame}>
        <View style={styles.nativeViewport}>
          <Text style={styles.label}>
            Protected native media surface • {remaining}s remaining
          </Text>
          <Text style={styles.sub}>
            Playback key is transient and destroyed when closed or locked.
          </Text>
        </View>
        <Button
          variant="secondary"
          title="Close now"
          onPress={() => onClose(mediaHandle)}
        />
      </View>
    </ScreenShell>
  );
}

const styles = StyleSheet.create({
  frame: {
    flex: 1,
    gap: tokens.space.md,
  },
  nativeViewport: {
    flex: 1,
    backgroundColor: tokens.colors.surface,
    borderRadius: tokens.radius.panel,
    alignItems: 'center',
    justifyContent: 'center',
    padding: tokens.space.lg,
    gap: tokens.space.sm,
  },
  label: {
    color: tokens.colors.text,
    fontSize: tokens.type.body,
    fontWeight: '700',
    textAlign: 'center',
  },
  sub: {
    color: tokens.colors.muted,
    fontSize: tokens.type.small,
    textAlign: 'center',
  },
});
