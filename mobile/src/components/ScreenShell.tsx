import React, { useEffect, useState } from 'react';
import {
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StatusBar,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { tokens } from '../theme/tokens';
import { SeyruMark } from './SeyruMark';
import { en } from '../i18n/en';

interface ScreenShellProps {
  title?: string | undefined;
  subtitle?: string | undefined;
  showMark?: boolean | undefined;
  onBack?: (() => void) | undefined;
  backLabel?: string | undefined;
  rightAction?: React.ReactNode | undefined;
  onLockNow?: (() => void) | undefined;
  softNotice?: string | null | undefined;
  children: React.ReactNode;
}

export function ScreenShell({
  title,
  subtitle,
  showMark = false,
  onBack,
  backLabel = en.onboarding.backAction,
  rightAction,
  onLockNow,
  softNotice,
  children,
}: ScreenShellProps): React.JSX.Element {
  const [keyboardVisible, setKeyboardVisible] = useState(false);

  useEffect(() => {
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const showSub = Keyboard.addListener(showEvent, () => setKeyboardVisible(true));
    const hideSub = Keyboard.addListener(hideEvent, () => setKeyboardVisible(false));
    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, []);

  return (
    <SafeAreaView
      style={styles.safe}
      edges={keyboardVisible ? ['top', 'right', 'left'] : ['top', 'right', 'bottom', 'left']}
    >
      <StatusBar barStyle="light-content" backgroundColor={tokens.colors.ink} />
      <View style={[styles.root, keyboardVisible ? styles.rootKeyboardOpen : undefined]}>
        {/* Header stays pinned at the top — never pushed up when the keyboard opens */}
        <View style={styles.topBar}>
          <View style={styles.leftRow}>
            {onBack ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={backLabel}
                onPress={onBack}
                style={styles.navTouch}
              >
                <Text style={styles.backText} allowFontScaling maxFontSizeMultiplier={2.0}>
                  {'‹ '}
                  {backLabel}
                </Text>
              </Pressable>
            ) : showMark ? (
              <View style={styles.brandRow}>
                <SeyruMark size={24} />
                <Text style={styles.brandName} allowFontScaling={false}>
                  {en.brand.name}
                </Text>
              </View>
            ) : (
              <Text style={styles.brandName} allowFontScaling={false}>
                {en.brand.name}
              </Text>
            )}
          </View>
          <View style={styles.rightRow}>
            {rightAction}
            {onLockNow ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={en.lock.lockNow}
                onPress={onLockNow}
                style={styles.navTouch}
              >
                <Text style={styles.lockLink} allowFontScaling maxFontSizeMultiplier={1.8}>
                  {en.lock.lockNow}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>

        {softNotice ? (
          <View
            accessible
            accessibilityLiveRegion="polite"
            style={styles.softStrip}
          >
            <View style={styles.softDot} />
            <Text
              style={styles.softText}
              numberOfLines={1}
              ellipsizeMode="tail"
              allowFontScaling
              maxFontSizeMultiplier={1.6}
            >
              {softNotice}
            </Text>
          </View>
        ) : null}

        {title ? (
          <View style={styles.titleBlock}>
            <Text
              accessibilityRole="header"
              style={styles.title}
              allowFontScaling
              maxFontSizeMultiplier={2.2}
            >
              {title}
            </Text>
            {subtitle ? (
              <Text style={styles.subtitle} allowFontScaling maxFontSizeMultiplier={2.0}>
                {subtitle}
              </Text>
            ) : null}
          </View>
        ) : null}

        {/* Only the body shrinks/lifts above the keyboard so the header stays fixed */}
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          style={styles.body}
        >
          {children}
        </KeyboardAvoidingView>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
    backgroundColor: tokens.colors.ink,
  },
  root: {
    flex: 1,
    paddingHorizontal: tokens.space.lg,
    paddingBottom: tokens.space.base,
    gap: tokens.space.sm,
  },
  rootKeyboardOpen: {
    paddingBottom: tokens.space.xs,
    gap: tokens.space.xs,
  },
  topBar: {
    minHeight: tokens.touchMin,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: tokens.space.sm,
  },
  leftRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexShrink: 1,
  },
  rightRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: tokens.space.sm,
  },
  brandRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: tokens.space.sm,
  },
  brandName: {
    color: tokens.colors.text,
    fontSize: tokens.type.title,
    fontWeight: '700',
    letterSpacing: -0.4,
  },
  navTouch: {
    minHeight: tokens.touchMin,
    minWidth: tokens.touchMin,
    justifyContent: 'center',
  },
  backText: {
    color: tokens.colors.text,
    fontSize: tokens.type.body,
    fontWeight: '600',
  },
  lockLink: {
    color: tokens.colors.mint,
    fontSize: tokens.type.small,
    fontWeight: '600',
  },
  softStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: tokens.space.sm,
    backgroundColor: '#231F16',
    borderColor: 'rgba(255, 209, 154, 0.35)',
    borderWidth: 1,
    borderRadius: tokens.radius.pill,
    paddingHorizontal: tokens.space.md,
    paddingVertical: 6,
  },
  softDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
    backgroundColor: tokens.colors.warning,
  },
  softText: {
    flex: 1,
    color: tokens.colors.warning,
    fontSize: 13,
    fontWeight: '600',
  },
  titleBlock: {
    gap: tokens.space.xs,
  },
  title: {
    color: tokens.colors.text,
    fontSize: tokens.type.hero,
    fontWeight: '700',
    letterSpacing: -0.6,
  },
  subtitle: {
    color: tokens.colors.muted,
    fontSize: tokens.type.small,
  },
  body: {
    flex: 1,
  },
});
