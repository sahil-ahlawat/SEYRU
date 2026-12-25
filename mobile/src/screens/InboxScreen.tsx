import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  Easing,
  FlatList,
  PanResponder,
  Pressable,
  StyleSheet,
  Text,
  Vibration,
  View,
  useWindowDimensions,
} from 'react-native';
import { Avatar } from '../components/Avatar';
import { Banner } from '../components/Banner';
import { Button } from '../components/Button';
import { ScreenShell } from '../components/ScreenShell';
import { en } from '../i18n/en';
import { tokens } from '../theme/tokens';
import type {
  NativeErrorPayload,
  OpaqueContactSummary,
  ProtectionMode,
} from '../native/types';
import type { NetworkConnectivity } from '../state/appReducer';

interface InboxScreenProps {
  mode: ProtectionMode;
  network: NetworkConnectivity;
  noFaceWarning?: string | null;
  contacts: OpaqueContactSummary[];
  error: NativeErrorPayload | null;
  hapticsEnabled?: boolean;
  reducedMotion?: boolean;
  onOpenChat: (routeId: string) => void;
  onDeleteConversation?: (routeId: string) => void;
  onAddByQr: () => void;
  onOpenSettings: () => void;
  onLockNow: () => void;
  onDismissError: () => void;
}

const ROW_HEIGHT = 76;
const REVEAL_SNAP_PX = 96;
const SHORT_SWIPE_PX = 68;

function formatUnreadKind(kind: OpaqueContactSummary['unreadKind']): string {
  switch (kind) {
    case 'photo':
      return en.inbox.viewOncePhoto;
    case 'voice':
      return en.inbox.voiceNote;
    case 'video':
      return en.inbox.videoClip;
    case 'text':
      return en.inbox.newMessage;
    case 'none':
      return en.inbox.noUnread;
  }
}

interface SwipeRowProps {
  item: OpaqueContactSummary;
  index: number;
  width: number;
  hapticsEnabled: boolean;
  reducedMotion: boolean;
  onOpen: () => void;
  onDelete: () => void;
}

function SwipeableConversationRow({
  item,
  index,
  width,
  hapticsEnabled,
  reducedMotion,
  onOpen,
  onDelete,
}: SwipeRowProps): React.JSX.Element {
  const translateX = useRef(new Animated.Value(0)).current;
  const collapse = useRef(new Animated.Value(1)).current;
  const [armed, setArmed] = useState(false);
  const [isOpen, setIsOpen] = useState(false);
  const isDeleting = useRef(false);
  const armedRef = useRef(false);
  const offsetRef = useRef(0);
  const longSwipeThreshold = Math.min(240, Math.max(176, width * 0.52));

  const triggerDeleteAnimation = () => {
    if (isDeleting.current) {
      return;
    }
    isDeleting.current = true;
    const duration = reducedMotion ? 10 : 220;
    Animated.timing(translateX, {
      toValue: width,
      duration,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: false,
    }).start(() => {
      Animated.timing(collapse, {
        toValue: 0,
        duration: reducedMotion ? 10 : 190,
        easing: Easing.inOut(Easing.ease),
        useNativeDriver: false,
      }).start(() => onDelete());
    });
  };

  const snapTo = (toValue: number) => {
    offsetRef.current = toValue;
    setIsOpen(toValue > 0);
    setArmed(false);
    armedRef.current = false;
    Animated.spring(translateX, {
      toValue,
      friction: 8,
      tension: 80,
      useNativeDriver: false,
    }).start();
  };

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_, g) =>
          !isDeleting.current &&
          Math.abs(g.dx) > 8 &&
          Math.abs(g.dx) > Math.abs(g.dy) * 1.4 &&
          (g.dx > 0 || offsetRef.current > 0),
        onPanResponderGrant: () => {
          translateX.stopAnimation();
        },
        onPanResponderMove: (_, g) => {
          if (isDeleting.current) {
            return;
          }
          const next = Math.max(0, Math.min(width, offsetRef.current + g.dx));
          translateX.setValue(next);
          const nowArmed = next >= longSwipeThreshold;
          if (nowArmed !== armedRef.current) {
            armedRef.current = nowArmed;
            setArmed(nowArmed);
            if (nowArmed && hapticsEnabled) {
              Vibration.vibrate(14);
            }
          }
        },
        onPanResponderRelease: (_, g) => {
          if (isDeleting.current) {
            return;
          }
          const total = Math.max(0, offsetRef.current + g.dx);
          if (total >= longSwipeThreshold || (g.vx > 1.2 && total > SHORT_SWIPE_PX * 1.8)) {
            triggerDeleteAnimation();
          } else if (total >= SHORT_SWIPE_PX) {
            snapTo(REVEAL_SNAP_PX);
          } else {
            snapTo(0);
          }
        },
        onPanResponderTerminate: () => {
          if (!isDeleting.current) {
            snapTo(0);
          }
        },
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [longSwipeThreshold, hapticsEnabled, width, reducedMotion],
  );

  const actionScale = translateX.interpolate({
    inputRange: [0, SHORT_SWIPE_PX, longSwipeThreshold],
    outputRange: [0.85, 1, 1.08],
    extrapolate: 'clamp',
  });

  const actionOpacity = translateX.interpolate({
    inputRange: [0, 28, SHORT_SWIPE_PX],
    outputRange: [0, 0.65, 1],
    extrapolate: 'clamp',
  });

  const animatedHeight = collapse.interpolate({
    inputRange: [0, 1],
    outputRange: [0, ROW_HEIGHT],
  });

  return (
    <Animated.View
      testID={`inbox-swipe-row-${item.routeId}`}
      style={[
        styles.swipeShell,
        {
          height: animatedHeight,
          opacity: collapse,
        },
      ]}
    >
      <View
        style={[
          styles.deleteBackdrop,
          armed ? styles.deleteBackdropArmed : undefined,
        ]}
      >
        <Pressable
          testID={`inbox-delete-btn-${item.routeId}`}
          accessibilityRole="button"
          accessibilityLabel={`Delete conversation with ${item.localAlias}`}
          onPress={triggerDeleteAnimation}
          style={styles.deletePress}
        >
          <Animated.View
            style={[
              styles.deleteLabelWrap,
              {
                opacity: actionOpacity,
                transform: [{ scale: actionScale }],
              },
            ]}
          >
            <Text style={styles.deleteGlyph}>⌫</Text>
            <Text style={styles.deleteText}>
              {armed ? 'Release to delete' : 'Delete'}
            </Text>
          </Animated.View>
        </Pressable>
      </View>

      <Animated.View
        style={[styles.foregroundRow, { transform: [{ translateX }] }]}
        {...panResponder.panHandlers}
      >
        <Pressable
          testID={`inbox-contact-${item.routeId}`}
          accessibilityRole="button"
          accessibilityHint="Swipe right to delete conversation"
          accessibilityLabel={`${item.localAlias}, ${formatUnreadKind(item.unreadKind)}${item.unreadCount > 0 ? `, ${en.inbox.unreadLabel}` : ''}`}
          onPress={() => {
            if (isOpen) {
              snapTo(0);
            } else {
              onOpen();
            }
          }}
          style={({ pressed }) => [
            styles.row,
            { opacity: pressed ? 0.78 : 1 },
          ]}
        >
          <Avatar
            alias={item.localAlias}
            photoUri={item.peerPhotoDataUri}
            colorIndex={index}
            size={50}
          />
          <View style={styles.rowBody}>
            <View style={styles.rowTop}>
              <Text
                style={styles.alias}
                numberOfLines={1}
                allowFontScaling
                maxFontSizeMultiplier={2.0}
              >
                {item.localAlias}
              </Text>
              {item.peerDisplayName && item.peerDisplayName !== item.localAlias ? (
                <Text style={styles.peerNameTag} numberOfLines={1}>
                  ~{item.peerDisplayName}
                </Text>
              ) : null}
              {item.identityChanged ? (
                <Text style={styles.changedFlag}>{en.chat.unverifiedStatus}</Text>
              ) : null}
            </View>
            <Text
              style={styles.kindText}
              numberOfLines={1}
              allowFontScaling
              maxFontSizeMultiplier={2.0}
            >
              {formatUnreadKind(item.unreadKind)}
            </Text>
          </View>
          <View style={styles.rowRight}>
            {item.unreadCount > 0 ? (
              <View style={styles.unreadPill}>
                <Text style={styles.unreadText}>{en.inbox.unreadLabel}</Text>
              </View>
            ) : null}
            <Text style={styles.chevron}>›</Text>
          </View>
        </Pressable>
      </Animated.View>
    </Animated.View>
  );
}

export function InboxScreen({
  mode,
  network,
  noFaceWarning,
  contacts,
  error,
  hapticsEnabled = true,
  reducedMotion = false,
  onOpenChat,
  onDeleteConversation,
  onAddByQr,
  onOpenSettings,
  onLockNow,
  onDismissError,
}: InboxScreenProps): React.JSX.Element {
  const { width } = useWindowDimensions();
  const [hiddenIds, setHiddenIds] = useState<Set<string>>(() => new Set());
  const [undoItem, setUndoItem] = useState<{ routeId: string; alias: string } | null>(null);
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingDeleteRef = useRef<string | null>(null);
  const deleteFnRef = useRef(onDeleteConversation);
  deleteFnRef.current = onDeleteConversation;

  const commitPending = () => {
    if (undoTimerRef.current) {
      clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    const target = pendingDeleteRef.current;
    pendingDeleteRef.current = null;
    setUndoItem(null);
    if (target) {
      deleteFnRef.current?.(target);
    }
  };

  useEffect(() => {
    return () => {
      // Never retain deleted chats across unmount or lock; commit immediately.
      commitPending();
    };
  }, []);

  const handleSwipeDelete = (contact: OpaqueContactSummary) => {
    // Commit any earlier pending delete first before staging the new one.
    if (pendingDeleteRef.current && pendingDeleteRef.current !== contact.routeId) {
      commitPending();
    }
    setHiddenIds((prev) => {
      const next = new Set(prev);
      next.add(contact.routeId);
      return next;
    });
    pendingDeleteRef.current = contact.routeId;
    setUndoItem({ routeId: contact.routeId, alias: contact.localAlias });
    undoTimerRef.current = setTimeout(() => {
      commitPending();
    }, 4000);
  };

  const handleUndo = () => {
    if (undoTimerRef.current) {
      clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    const target = pendingDeleteRef.current;
    pendingDeleteRef.current = null;
    setUndoItem(null);
    if (target) {
      setHiddenIds((prev) => {
        const next = new Set(prev);
        next.delete(target);
        return next;
      });
    }
  };

  const visibleContacts = contacts.filter((c) => !hiddenIds.has(c.routeId));
  const modeSubtitle =
    mode === 'maximum'
      ? en.inbox.guardMaximum
      : mode === 'high'
        ? en.inbox.guardOn
        : en.inbox.guardStandard;

  return (
    <ScreenShell
      title={en.inbox.title}
      subtitle={modeSubtitle}
      softNotice={noFaceWarning}
      onLockNow={() => {
        commitPending();
        onLockNow();
      }}
      rightAction={
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={en.settings.title}
          onPress={onOpenSettings}
          style={styles.settingsTouch}
        >
          <Text style={styles.settingsLink} allowFontScaling maxFontSizeMultiplier={1.8}>
            {en.settings.title}
          </Text>
        </Pressable>
      }
    >
      <View style={styles.root}>
        {error ? (
          <Banner message={error.message} tone="danger" onDismiss={onDismissError} />
        ) : null}

        {network === 'offline' ? (
          <Banner message={en.inbox.offlineBanner} tone="warning" />
        ) : network === 'connecting' ? (
          <Banner message={en.inbox.connectingBanner} tone="info" />
        ) : null}

        {visibleContacts.length === 0 ? (
          <View style={styles.emptyWrap}>
            <Text style={styles.emptyTitle} allowFontScaling maxFontSizeMultiplier={2.0}>
              {en.inbox.emptyTitle}
            </Text>
            <Text style={styles.emptyBody} allowFontScaling maxFontSizeMultiplier={2.0}>
              Add someone you know with a QR code, gallery image, or short-lived Seyru ID. No phone number or directory.
            </Text>
          </View>
        ) : (
          <FlatList
            data={visibleContacts}
            keyExtractor={(item) => item.routeId}
            showsVerticalScrollIndicator={false}
            ListFooterComponent={
              <Text style={styles.hint} allowFontScaling maxFontSizeMultiplier={1.8}>
                Long swipe right on a chat to delete it
              </Text>
            }
            renderItem={({ item, index }) => (
              <SwipeableConversationRow
                item={item}
                index={index}
                width={width}
                hapticsEnabled={hapticsEnabled}
                reducedMotion={reducedMotion}
                onOpen={() => onOpenChat(item.routeId)}
                onDelete={() => handleSwipeDelete(item)}
              />
            )}
          />
        )}

        {undoItem ? (
          <View style={styles.undoBar} accessibilityLiveRegion="polite">
            <Text style={styles.undoText} numberOfLines={1}>
              Deleted {undoItem.alias}
            </Text>
            <Pressable
              testID="inbox-undo-delete-btn"
              accessibilityRole="button"
              accessibilityLabel="Undo delete conversation"
              onPress={handleUndo}
              style={styles.undoBtn}
            >
              <Text style={styles.undoBtnText}>Undo</Text>
            </Pressable>
          </View>
        ) : null}

        <Button
          testID="inbox-add-qr-btn"
          variant="primary"
          title="+ Add contact"
          onPress={onAddByQr}
        />
      </View>
    </ScreenShell>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    gap: tokens.space.md,
  },
  settingsTouch: {
    minHeight: tokens.touchMin,
    justifyContent: 'center',
    paddingHorizontal: tokens.space.xs,
  },
  settingsLink: {
    color: tokens.colors.muted,
    fontSize: tokens.type.small,
    fontWeight: '600',
  },
  emptyWrap: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    gap: tokens.space.sm,
    paddingHorizontal: tokens.space.lg,
  },
  emptyTitle: {
    color: tokens.colors.text,
    fontSize: tokens.type.title,
    fontWeight: '700',
    textAlign: 'center',
  },
  emptyBody: {
    color: tokens.colors.muted,
    fontSize: tokens.type.body,
    lineHeight: 23,
    textAlign: 'center',
  },
  swipeShell: {
    overflow: 'hidden',
    position: 'relative',
    justifyContent: 'center',
  },
  deleteBackdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: '#5B1F27',
    justifyContent: 'center',
    borderBottomWidth: 1,
    borderBottomColor: tokens.colors.divider,
  },
  deleteBackdropArmed: {
    backgroundColor: '#A62333',
  },
  deletePress: {
    flex: 1,
    justifyContent: 'center',
    paddingLeft: tokens.space.lg,
  },
  deleteLabelWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: tokens.space.sm,
  },
  deleteGlyph: {
    color: tokens.colors.text,
    fontSize: 20,
    fontWeight: '700',
  },
  deleteText: {
    color: tokens.colors.text,
    fontSize: tokens.type.small,
    fontWeight: '700',
  },
  foregroundRow: {
    backgroundColor: tokens.colors.ink,
    height: ROW_HEIGHT,
  },
  row: {
    height: ROW_HEIGHT,
    flexDirection: 'row',
    alignItems: 'center',
    gap: tokens.space.md,
    paddingVertical: tokens.space.md,
    borderBottomWidth: 1,
    borderBottomColor: tokens.colors.divider,
  },
  rowBody: {
    flex: 1,
    gap: tokens.space.xs,
  },
  rowTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: tokens.space.sm,
  },
  alias: {
    color: tokens.colors.text,
    fontSize: tokens.type.body,
    fontWeight: '700',
  },
  peerNameTag: {
    color: tokens.colors.muted,
    fontSize: tokens.type.small,
    flexShrink: 1,
  },
  changedFlag: {
    color: tokens.colors.danger,
    fontSize: tokens.type.small,
    fontWeight: '600',
  },
  kindText: {
    color: tokens.colors.muted,
    fontSize: tokens.type.small,
  },
  rowRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: tokens.space.sm,
  },
  unreadPill: {
    backgroundColor: tokens.colors.mintSubtle,
    borderColor: tokens.colors.mintBorder,
    borderWidth: 1,
    borderRadius: tokens.radius.pill,
    paddingHorizontal: tokens.space.sm,
    paddingVertical: 2,
  },
  unreadText: {
    color: tokens.colors.mint,
    fontSize: tokens.type.small,
    fontWeight: '700',
  },
  chevron: {
    color: tokens.colors.muted,
    fontSize: 22,
  },
  hint: {
    color: tokens.colors.muted,
    fontSize: 12,
    textAlign: 'center',
    paddingVertical: tokens.space.md,
    opacity: 0.75,
  },
  undoBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: tokens.colors.surface,
    borderColor: tokens.colors.mintBorder,
    borderWidth: 1,
    borderRadius: tokens.radius.panel,
    paddingHorizontal: tokens.space.base,
    paddingVertical: tokens.space.sm,
    minHeight: tokens.touchMin,
  },
  undoText: {
    color: tokens.colors.text,
    fontSize: tokens.type.small,
    fontWeight: '600',
    flex: 1,
  },
  undoBtn: {
    paddingHorizontal: tokens.space.md,
    paddingVertical: tokens.space.xs,
  },
  undoBtnText: {
    color: tokens.colors.mint,
    fontSize: tokens.type.small,
    fontWeight: '700',
  },
});
