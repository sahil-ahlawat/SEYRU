import { en } from '../src/i18n/en';
import { getMotionDuration, tokens } from '../src/theme/tokens';

describe('Design tokens & localization compliance (P01-P10, AGENTS.md)', () => {
  test('enforces canonical Seyru palette, touch target >= 48, and 0ms cover motion', () => {
    expect(tokens.colors.ink).toBe('#071719');
    expect(tokens.colors.mint).toBe('#A6F2CE');
    expect(tokens.touchMin).toBeGreaterThanOrEqual(48);
    expect(getMotionDuration('cover', false)).toBe(0);
    expect(getMotionDuration('enter', true)).toBe(0);
    expect(getMotionDuration('enter', false)).toBe(180);
  });

  test('never makes prohibited blanket security claims in English copy', () => {
    const serialized = JSON.stringify(en).toLowerCase();
    for (const forbidden of [
      'spyware-proof',
      'screenshot-proof',
      'completely erased',
      'anonymous',
      '100% secure',
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(en.brand.tagline).toBe('Direct. Encrypted. Effortless.');
  });
});
