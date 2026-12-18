import React from 'react';
import Svg, { G, Path, Rect } from 'react-native-svg';
import { tokens } from '../theme/tokens';

interface SeyruMarkProps {
  size?: number;
  color?: string;
}

/**
 * Canonical Seyru mint S/chat mark matching design/mark.svg.
 */
export function SeyruMark({ size = 32, color = tokens.colors.mint }: SeyruMarkProps): React.JSX.Element {
  return (
    <Svg
      width={size}
      height={size}
      viewBox="0 0 100 100"
      accessibilityLabel="Seyru mark"
      accessible={false}
    >
      <G fill={color}>
        <Path d="M18 51C14 27 31 13 53 13C65 13 75 17 83 26L70 39C61 29 49 28 41 34C36 38 35 42 36 46Z" />
        <Path d="M82 49C86 73 69 87 47 87C40 87 34 86 29 83L14 89L19 72L30 61C39 71 51 72 59 66C64 62 65 58 64 54Z" />
        <Rect
          x={14}
          y={43.5}
          width={72}
          height={13}
          rx={6.5}
          transform="rotate(-19 50 50)"
        />
      </G>
    </Svg>
  );
}
