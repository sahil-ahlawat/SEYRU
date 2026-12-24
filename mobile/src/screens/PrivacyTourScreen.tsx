import React, { useRef, useState } from 'react';
import {
  FlatList,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import { Button } from '../components/Button';
import { ScreenShell } from '../components/ScreenShell';
import {
  AutoClearGraphic,
  EndToEndGraphic,
  FaceGuardGraphic,
  HardwareVaultGraphic,
  RelayCallGraphic,
  ScreenShieldGraphic,
} from '../components/PrivacyInfographics';
import { tokens } from '../theme/tokens';

interface Slide {
  id: string;
  tag: string;
  title: string;
  body: string;
  Graphic: React.ComponentType<{ size?: number }>;
}

const SLIDES: Slide[] = [
  {
    id: 'e2e',
    tag: 'ENCRYPTION',
    title: 'Zero-trace chats',
    body: 'No phone number. No cloud backup. End-to-end encrypted between both phones.',
    Graphic: EndToEndGraphic,
  },
  {
    id: 'guard',
    tag: 'APP LOCK',
    title: 'Instant biometric lock',
    body: 'Locks the second you switch apps. Opens fast with fingerprint — works in the dark on any phone.',
    Graphic: FaceGuardGraphic,
  },
  {
    id: 'screen',
    tag: 'SCREEN SHIELD',
    title: 'Block captures',
    body: 'Blocks screenshots, screen recording, and hides previews when switching apps.',
    Graphic: ScreenShieldGraphic,
  },
  {
    id: 'relay',
    tag: 'PRIVATE CALLS',
    title: 'Hidden IP relay',
    body: 'High and Maximum route calls through encrypted relay so your IP stays private.',
    Graphic: RelayCallGraphic,
  },
  {
    id: 'vault',
    tag: 'HARDWARE VAULT',
    title: 'Keys stay on phone',
    body: 'Biometric-bound keys live inside your secure chip. We can never read your chats.',
    Graphic: HardwareVaultGraphic,
  },
  {
    id: 'clear',
    tag: 'EPHEMERAL',
    title: 'Auto-clear & live mode',
    body: 'Read messages clear on close. Maximum keeps live chats in memory only.',
    Graphic: AutoClearGraphic,
  },
];

interface PrivacyTourScreenProps {
  onDone: () => void;
  onBack?: () => void;
  ctaLabel?: string;
}

export function PrivacyTourScreen({
  onDone,
  onBack,
  ctaLabel = 'Get started',
}: PrivacyTourScreenProps): React.JSX.Element {
  const { width } = useWindowDimensions();
  const slideWidth = Math.max(260, width - (tokens.space.lg ?? 20) * 2);
  const listRef = useRef<FlatList<Slide>>(null);
  const [index, setIndex] = useState(0);
  const isLast = index >= SLIDES.length - 1;

  const onScrollEnd = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const next = Math.round(e.nativeEvent.contentOffset.x / slideWidth);
    if (next >= 0 && next < SLIDES.length) {
      setIndex(next);
    }
  };

  const goNext = () => {
    if (isLast) {
      onDone();
      return;
    }
    const next = index + 1;
    setIndex(next);
    listRef.current?.scrollToOffset({ offset: next * slideWidth, animated: true });
  };

  return (
    <ScreenShell
      showMark={!onBack}
      onBack={onBack}
      backLabel="Back"
      rightAction={
        !isLast ? (
          <Button testID="privacy-tour-skip" compact variant="ghost" title="Skip" onPress={onDone} />
        ) : undefined
      }
    >
      <View style={styles.root}>
        <FlatList
          ref={listRef}
          data={SLIDES}
          keyExtractor={(s) => s.id}
          horizontal
          pagingEnabled
          showsHorizontalScrollIndicator={false}
          onMomentumScrollEnd={onScrollEnd}
          getItemLayout={(_, i) => ({
            length: slideWidth,
            offset: slideWidth * i,
            index: i,
          })}
          renderItem={({ item }) => {
            const Graphic = item.Graphic;
            return (
              <View style={[styles.slide, { width: slideWidth }]}>
                <View style={styles.graphicWrap}>
                  <Graphic size={224} />
                </View>
                <View style={styles.tagPill}>
                  <Text style={styles.tagText}>{item.tag}</Text>
                </View>
                <Text
                  accessibilityRole="header"
                  style={styles.title}
                  allowFontScaling
                  maxFontSizeMultiplier={2.0}
                >
                  {item.title}
                </Text>
                <Text style={styles.body} allowFontScaling maxFontSizeMultiplier={2.0}>
                  {item.body}
                </Text>
              </View>
            );
          }}
        />

        <View style={styles.footer}>
          <View style={styles.dots} accessibilityLabel={`Slide ${index + 1} of ${SLIDES.length}`}>
            {SLIDES.map((s, i) => (
              <View
                key={s.id}
                style={[styles.dot, i === index ? styles.dotActive : undefined]}
              />
            ))}
          </View>
          <Button
            testID={isLast ? 'privacy-tour-done' : 'privacy-tour-next'}
            variant="primary"
            title={isLast ? ctaLabel : 'Next'}
            onPress={goNext}
          />
        </View>
      </View>
    </ScreenShell>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    justifyContent: 'space-between',
    paddingBottom: tokens.space.base,
  },
  slide: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: tokens.space.base,
    gap: tokens.space.md,
  },
  graphicWrap: {
    marginBottom: tokens.space.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tagPill: {
    backgroundColor: tokens.colors.mintSubtle,
    borderColor: tokens.colors.mintBorder,
    borderWidth: 1,
    borderRadius: tokens.radius.pill,
    paddingHorizontal: tokens.space.md,
    paddingVertical: tokens.space.xs,
  },
  tagText: {
    color: tokens.colors.mint,
    fontSize: 12,
    fontWeight: '700',
    letterSpacing: 1.2,
  },
  title: {
    color: tokens.colors.text,
    fontSize: tokens.type.hero,
    fontWeight: '700',
    textAlign: 'center',
    letterSpacing: -0.6,
  },
  body: {
    color: tokens.colors.muted,
    fontSize: tokens.type.body,
    lineHeight: 24,
    textAlign: 'center',
    maxWidth: 310,
  },
  footer: {
    gap: tokens.space.lg,
    paddingTop: tokens.space.md,
  },
  dots: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    gap: tokens.space.sm,
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: tokens.colors.raised,
  },
  dotActive: {
    width: 24,
    backgroundColor: tokens.colors.mint,
  },
});
