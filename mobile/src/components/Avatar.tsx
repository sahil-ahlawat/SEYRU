import React from 'react';
import { Image, StyleSheet, Text, View } from 'react-native';
import { tokens } from '../theme/tokens';

const PALETTE = [
  tokens.colors.mint,
  tokens.colors.avatarWarm,
  tokens.colors.avatarViolet,
] as const;

interface AvatarProps {
  alias: string;
  /** Optional sanitized data URI shared over E2EE by a connected contact or local profile. */
  photoUri?: string | null | undefined;
  colorIndex?: number;
  size?: number;
}

/**
 * Local initials badge or E2EE-synced contact profile photo (never loads remote URLs).
 */
export function Avatar({ alias, photoUri, colorIndex = 0, size = 48 }: AvatarProps): React.JSX.Element {
  const trimmed = alias.trim();
  const initial = trimmed.length > 0 ? trimmed.charAt(0).toUpperCase() : '?';
  const bg = PALETTE[Math.abs(colorIndex) % PALETTE.length] ?? tokens.colors.mint;
  const isSafeLocalDataUri =
    typeof photoUri === 'string' &&
    (photoUri.startsWith('data:image/jpeg;base64,') || photoUri.startsWith('data:image/png;base64,'));

  if (isSafeLocalDataUri) {
    return (
      <Image
        accessible={false}
        source={{ uri: photoUri }}
        resizeMode="cover"
        style={[
          styles.image,
          {
            width: size,
            height: size,
            borderRadius: size / 2,
          },
        ]}
      />
    );
  }

  return (
    <View
      accessible={false}
      style={[
        styles.circle,
        {
          width: size,
          height: size,
          borderRadius: size / 2,
          backgroundColor: bg,
        },
      ]}
    >
      <Text
        style={[
          styles.initial,
          {
            fontSize: Math.round(size * 0.4),
          },
        ]}
        allowFontScaling={false}
      >
        {initial}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  circle: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  image: {
    backgroundColor: tokens.colors.surface,
    borderWidth: 1,
    borderColor: tokens.colors.mintBorder,
  },
  initial: {
    color: tokens.colors.onMint,
    fontWeight: '700',
  },
});
