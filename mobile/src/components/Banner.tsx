import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { tokens } from '../theme/tokens';
import { en } from '../i18n/en';

export type BannerTone = 'info' | 'warning' | 'danger';

interface BannerProps {
  message: string;
  tone?: BannerTone | undefined;
  onRetry?: (() => void) | undefined;
  onDismiss?: (() => void) | undefined;
}

export function Banner({
  message,
  tone = 'info',
  onRetry,
  onDismiss,
}: BannerProps): React.JSX.Element {
  const borderColor =
    tone === 'danger'
      ? tokens.colors.danger
      : tone === 'warning'
        ? tokens.colors.warning
        : tokens.colors.mintBorder;

  return (
    <View
      accessible
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
      style={[styles.container, { borderColor }]}
    >
      <Text
        style={[
          styles.text,
          { color: tone === 'danger' ? tokens.colors.danger : tokens.colors.text },
        ]}
        allowFontScaling
        maxFontSizeMultiplier={2.2}
      >
        {message}
      </Text>
      <View style={styles.actions}>
        {onRetry ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={en.errors.retry}
            onPress={onRetry}
            style={styles.actionBtn}
          >
            <Text style={styles.actionText}>{en.errors.retry}</Text>
          </Pressable>
        ) : null}
        {onDismiss ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={en.errors.dismiss}
            onPress={onDismiss}
            style={styles.actionBtn}
          >
            <Text style={styles.mutedAction}>{en.errors.dismiss}</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    backgroundColor: tokens.colors.surface,
    borderWidth: 1,
    borderRadius: tokens.radius.bubble,
    paddingHorizontal: tokens.space.base,
    paddingVertical: tokens.space.md,
    gap: tokens.space.sm,
  },
  text: {
    fontSize: tokens.type.small,
    lineHeight: 19,
  },
  actions: {
    flexDirection: 'row',
    gap: tokens.space.md,
    flexWrap: 'wrap',
  },
  actionBtn: {
    minHeight: tokens.touchMin,
    justifyContent: 'center',
    paddingHorizontal: tokens.space.sm,
  },
  actionText: {
    color: tokens.colors.mint,
    fontSize: tokens.type.small,
    fontWeight: '700',
  },
  mutedAction: {
    color: tokens.colors.muted,
    fontSize: tokens.type.small,
    fontWeight: '600',
  },
});
