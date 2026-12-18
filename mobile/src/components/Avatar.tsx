import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { tokens } from '../theme/tokens';

const PALETTE = [
  tokens.colors.mint,
  tokens.colors.avatarWarm,
  tokens.colors.avatarViolet,
] as const;

interface AvatarProps {
  alias: string;
  colorIndex?: number;
  size?: number;
}

/**
 * Local initials badge only. Never loads remote avatars or images.
 */
export function Avatar({ alias, colorIndex = 0, size = 48 }: AvatarProps): React.JSX.Element {
  const trimmed = alias.trim();
  const initial = trimmed.length > 0 ? trimmed.charAt(0).toUpperCase() : '?';
  const bg = PALETTE[Math.abs(colorIndex) % PALETTE.length] ?? tokens.colors.mint;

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
  initial: {
    color: tokens.colors.onMint,
    fontWeight: '700',
  },
});
