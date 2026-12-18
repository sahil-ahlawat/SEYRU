import rawTokens from '../../../design/tokens.json';

/**
 * Canonical design tokens sourced directly from design/tokens.json.
 * Color contrast ratios on #071719 / #102629 are verified >= 4.5:1 for text & mint accents.
 */
export const tokens = {
  colors: {
    ink: rawTokens.colors.ink,
    surface: rawTokens.colors.surface,
    raised: rawTokens.colors.raised,
    mint: rawTokens.colors.mint,
    text: rawTokens.colors.text,
    muted: rawTokens.colors.muted,
    danger: rawTokens.colors.danger,
    onMint: rawTokens.colors.onMint,
    // Semantic additions strictly derived from palette
    mintSubtle: '#19332D',
    mintBorder: '#497761',
    avatarWarm: '#F8C6AC',
    avatarViolet: '#C2B9FF',
    warning: '#FFD19A',
    divider: '#193437',
  },
  space: {
    xs: rawTokens.space[0], // 4
    sm: rawTokens.space[1], // 8
    md: rawTokens.space[2], // 12
    base: rawTokens.space[3], // 16
    lg: rawTokens.space[4], // 20
    xl: rawTokens.space[5], // 24
    xxl: rawTokens.space[6], // 32
    xxxl: rawTokens.space[7], // 48
    huge: rawTokens.space[8], // 64
  },
  radius: rawTokens.radius,
  type: rawTokens.type,
  motionMs: rawTokens.motionMs,
  touchMin: rawTokens.touchMin,
} as const;

export type SeyruTokens = typeof tokens;

export function getMotionDuration(
  kind: keyof typeof tokens.motionMs,
  reducedMotion: boolean,
): number {
  if (kind === 'cover' || reducedMotion) {
    return 0;
  }
  return tokens.motionMs[kind];
}
