import React from 'react';
import {
  Pressable,
  StyleSheet,
  Text,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { tokens } from '../theme/tokens';

export type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'ghost';

interface ButtonProps {
  title?: string | undefined;
  accessibilityLabel?: string | undefined;
  accessibilityHint?: string | undefined;
  onPress: () => void;
  variant?: ButtonVariant | undefined;
  disabled?: boolean | undefined;
  compact?: boolean | undefined;
  leftSlot?: React.ReactNode | undefined;
  style?: StyleProp<ViewStyle> | undefined;
  testID?: string | undefined;
}

export function Button({
  title,
  accessibilityLabel,
  accessibilityHint,
  onPress,
  variant = 'secondary',
  disabled = false,
  compact = false,
  leftSlot,
  style,
  testID,
}: ButtonProps): React.JSX.Element {
  const bg =
    variant === 'primary'
      ? tokens.colors.mint
      : variant === 'danger'
        ? tokens.colors.danger
        : variant === 'ghost'
          ? 'transparent'
          : tokens.colors.surface;

  const fg =
    variant === 'primary' || variant === 'danger'
      ? tokens.colors.onMint
      : tokens.colors.text;

  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? title}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.base,
        compact ? styles.compact : styles.full,
        {
          backgroundColor: bg,
          opacity: disabled ? 0.45 : pressed ? 0.72 : 1,
          borderColor: variant === 'ghost' ? tokens.colors.raised : 'transparent',
          borderWidth: variant === 'ghost' ? 1 : 0,
        },
        style,
      ]}
    >
      {leftSlot}
      {title ? (
        <Text
          style={[styles.label, { color: fg }]}
          allowFontScaling
          maxFontSizeMultiplier={2.2}
        >
          {title}
        </Text>
      ) : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  base: {
    minHeight: tokens.touchMin,
    minWidth: tokens.touchMin,
    borderRadius: tokens.radius.pill,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: tokens.space.sm,
  },
  full: {
    paddingHorizontal: tokens.space.lg,
    paddingVertical: tokens.space.md,
  },
  compact: {
    paddingHorizontal: tokens.space.md,
    paddingVertical: tokens.space.sm,
  },
  label: {
    fontSize: tokens.type.body,
    fontWeight: '700',
    textAlign: 'center',
  },
});
