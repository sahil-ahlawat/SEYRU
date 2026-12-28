import React, { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { Alert, AppState, BackHandler, Linking, Platform } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { SeyruSyncCoordinator } from './api/syncCoordinator';
import { SeyruWebRtcSession, type CallSignalPayload } from './calls/webrtcEngine';
import type { CallQualityStageId } from './calls/adaptiveQuality';
import {
  NativeBridgeUnavailableError,
  seyruBridge,
} from './native/SeyruSecurityBridge';
import type {
  NativeErrorPayload,
  OpaqueContactSummary,
} from './native/types';
import { appReducer, initialAppState } from './state/appReducer';
import { OnboardingScreen } from './screens/OnboardingScreen';
import { LockScreen } from './screens/LockScreen';
import { InboxScreen } from './screens/InboxScreen';
import { PairingScreen } from './screens/PairingScreen';
import { ChatScreen } from './screens/ChatScreen';
import { PhotoViewerScreen } from './screens/PhotoViewerScreen';
import { CallScreen } from './screens/CallScreen';
import { ContactDetailsScreen } from './screens/ContactDetailsScreen';
import { PrivacySettingsScreen } from './screens/PrivacySettingsScreen';
import { PrivacyTourScreen } from './screens/PrivacyTourScreen';
import { PolicyReaderScreen } from './screens/PolicyReaderScreen';

function toErrorPayload(err: unknown): NativeErrorPayload {
  if (err instanceof NativeBridgeUnavailableError) {
    return {
      code: 'PROTOCOL_GATE_BLOCKED',
      message: err.message,
      recoverable: false,
    };
  }
  if (err instanceof Error) {
    return {
      code: 'UNKNOWN',
      message: err.message,
      recoverable: true,
    };
  }
  return {
    code: 'UNKNOWN',
    message: 'Unexpected security error.',
    recoverable: true,
  };
}

export function App(): React.JSX.Element {
  const [state, dispatch] = useReducer(appReducer, initialAppState);
  const [offers, setOffers] = useState<Set<string>>(() => new Set());
  const syncRef = useRef<SeyruSyncCoordinator | null>(null);

  const refreshContactsRef = useRef<((generation: number) => Promise<void>) | null>(null);
  const rtcRef = useRef<SeyruWebRtcSession | null>(null);
  const activeServerCallIdRef = useRef<string | null>(null);
  const pendingCallRef = useRef<{ routeId: string; callId: string; video: boolean; offerSdp?: string } | null>(null);
  const outgoingCallMetaRef = useRef<{ routeId: string; callId: string; relayOnly: boolean; video: boolean } | null>(null);
  const [callQualityStage, setCallQualityStage] = useState<CallQualityStageId>('balanced_video');
  const [callStreams, setCallStreams] = useState<{ localUrl: string; remoteUrl: string }>({ localUrl: '', remoteUrl: '' });
  const [retentionByRoute, setRetentionByRoute] = useState<Record<string, 'after_view' | '6h' | '24h'>>({});
  const [voiceHandle, setVoiceHandle] = useState<string | null>(null);
  const handleCallSignalRef = useRef<((routeId: string, signal: CallSignalPayload) => void) | null>(null);
  if (!syncRef.current) {
    syncRef.current = new SeyruSyncCoordinator(seyruBridge, {
      onMessageUpdated: (routeId, message) => dispatch({type:'MESSAGE_UPSERT',routeId,message}),
      onAttachment: (route, unread) => setOffers(old => {
        const next = new Set(old);
        if (unread) next.add(route);
        else next.delete(route);
        return next;
      }),
      onProfileUpdated: () => {
        if (guardRef.current.state === 'VISIBLE') {
          void refreshContactsRef.current?.(guardRef.current.sessionGeneration);
        }
      },
      onCallSignal: (routeId, signal) => {
        handleCallSignalRef.current?.(routeId, signal);
      },
      onRetentionChanged: (routeId, mode) => {
        setRetentionByRoute((prev) => ({ ...prev, [routeId]: mode }));
      },
      onConnectivityChanged: (network) => dispatch({ type: 'SET_NETWORK', network }),
    });
  }

  const guardRef = useRef(state.guard);
  guardRef.current = state.guard;
  const setupBusy = useRef(false);
  const [resume, setResume] = useState(0);
  const [busy, setBusy] = useState(false);
  const [privacyTourOpen, setPrivacyTourOpen] = useState(false);
  const lockNow = useCallback(
    async (reason: string) => {
      setPrivacyTourOpen(false);
      syncRef.current?.stopForeground();
      try {
        if (seyruBridge.isAvailable) {
          const snap = await seyruBridge.lockNow(reason);
          dispatch({ type: 'GUARD_UPDATED', guard: snap });
        } else {
          dispatch({
            type: 'GUARD_UPDATED',
            guard: {
              ...guardRef.current,
              state: 'LOCKED',
              sessionGeneration: guardRef.current.sessionGeneration + 1,
              lastReason: 'background',
            },
          });
        }
      } catch (err) {
        dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) });
      }
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!seyruBridge.isAvailable) {
        return;
      }
      try {
        const [caps, snap] = await Promise.all([
          seyruBridge.getCapabilities(),
          seyruBridge.getGuardSnapshot(),
        ]);
        if (!cancelled) {
          dispatch({ type: 'CAPABILITIES_LOADED', capabilities: caps });
          if ('profileReady' in snap && snap.profileReady === true) {
            dispatch({ type: 'IDENTITY_INITIALIZED', guard: snap });
          } else if (snap.sessionGeneration >= guardRef.current.sessionGeneration) {
            dispatch({ type: 'GUARD_UPDATED', guard: snap });
          }
        }
      } catch (err) {
        if (!cancelled) {
          dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) });
        }
      }
    })();

    const unsubGuard = seyruBridge.subscribeGuardEvents((snap) => {
      dispatch({ type: 'GUARD_UPDATED', guard: snap });
    });

    const appStateSub = AppState.addEventListener('change', (next) => {
      if (next === 'active') {
        setResume((n) => n + 1);
      } else if (next === 'background' || guardRef.current.state === 'VISIBLE') {
        const nowMs = Date.now();
        const pickerActive =
          (syncRef.current?.qrPickerReturn && syncRef.current.qrPickerReturn.until > nowMs) ||
          (syncRef.current?.pickerReturn && syncRef.current.pickerReturn.until > nowMs) ||
          (syncRef.current?.profilePickerReturn && syncRef.current.profilePickerReturn.until > nowMs);
        if (next === 'inactive' && pickerActive) {
          return;
        }
        void lockNow('background');
      }
    });

    const blurSub =
      Platform.OS === 'android'
        ? AppState.addEventListener('blur', () => {
            const nowMs = Date.now();
            const pickerActive =
              (syncRef.current?.qrPickerReturn && syncRef.current.qrPickerReturn.until > nowMs) ||
              (syncRef.current?.pickerReturn && syncRef.current.pickerReturn.until > nowMs) ||
              (syncRef.current?.profilePickerReturn && syncRef.current.profilePickerReturn.until > nowMs);
            if (pickerActive) {
              return;
            }
            if (guardRef.current.state === 'VISIBLE') void lockNow('focus_lost');
          })
        : null;

    const focusSub = Platform.OS === 'android'
      ? AppState.addEventListener('focus', () => setResume((n) => n + 1))
      : null;
    return () => {
      focusSub?.remove();
      cancelled = true;
      unsubGuard();
      appStateSub.remove();
      blurSub?.remove();
    };
  }, [lockNow]);

  useEffect(() => {
    if (!resume || !seyruBridge.isAvailable) return;
    let live = true;
    void seyruBridge.getCapabilities().then((caps) => {
      if (live) dispatch({ type: 'CAPABILITIES_LOADED', capabilities: caps });
    }).catch((err) => {
      if (live) dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) });
    });
    return () => { live = false; };
  }, [resume]);

  // Wait for the replacement screen to commit. Native code also checks focus and generation.
  useEffect(() => {
    if (!seyruBridge.isAvailable || AppState.currentState !== 'active') return;
    const guard = state.guard;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        void seyruBridge.confirmGuardFrame(guard).catch((err) =>
          dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) }));
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [state.guard, state.route.name, resume]);

  useEffect(() => {
    if (Platform.OS !== 'android') {
      return;
    }
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (state.route.name === 'chat') {
        void seyruBridge.closeConversation(state.route.routeId);
        dispatch({ type: 'NAVIGATE', route: { name: 'inbox' } });
        return true;
      }
      if (
        state.route.name === 'pairing' ||
        state.route.name === 'settings' ||
        state.route.name === 'policy'
      ) {
        if (state.route.name === 'settings' && privacyTourOpen) {
          setPrivacyTourOpen(false);
          return true;
        }
        dispatch({
          type: 'NAVIGATE',
          route: state.identityInitialized
            ? state.guard.state === 'VISIBLE'
              ? { name: 'inbox' }
              : { name: 'lock' }
            : { name: 'onboarding' },
        });
        return true;
      }
      if (state.route.name === 'contactDetails' || state.route.name === 'mediaShare') {
        dispatch({ type: 'NAVIGATE', route: { name: 'chat', routeId: state.route.routeId } });
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [privacyTourOpen, state.guard.state, state.identityInitialized, state.route]);

  useEffect(() => {
    const coordinator = syncRef.current;
    if (!coordinator) {
      return;
    }
    if (state.identityInitialized && state.guard.state === 'VISIBLE' && seyruBridge.isAvailable) {
      void coordinator.startForeground(state.guard.sessionGeneration).catch(() => undefined);
    } else {
      coordinator.stopForeground();
      setOffers(new Set());
    }
  }, [state.identityInitialized, state.guard.state, state.guard.sessionGeneration]);

  const refreshContacts = useCallback(async (generation: number) => {
    try {
      const contacts = await seyruBridge.listContacts(generation);
      if (guardRef.current.state !== 'VISIBLE' || guardRef.current.sessionGeneration !== generation) return;
      dispatch({ type: 'CONTACTS_LOADED', contacts });
      const coordinator = syncRef.current;
      const target = coordinator?.pickerReturn;
      if (coordinator && target) {
        coordinator.pickerReturn = null;
        const contact = contacts.find(c => c.routeId === target.route && c.verified && !c.blocked && !c.identityChanged);
        if (contact && target.until > Date.now()) {
          const messages = await seyruBridge.openConversation(target.route, generation);
          if (guardRef.current.state !== 'VISIBLE' || guardRef.current.sessionGeneration !== generation) return;
          if (guardRef.current.mode === 'maximum' || contact.strictestMode === 'maximum') {
            coordinator.setMaximumConversationLive(target.route, true, generation);
          }
          dispatch({ type: 'MESSAGES_LOADED', messages });
          dispatch({ type: 'NAVIGATE', route: { name: 'chat', routeId: target.route } });
          return;
        }
      }
      const qrTarget = coordinator?.qrPickerReturn;
      if (coordinator && qrTarget) {
        coordinator.qrPickerReturn = null;
        if (qrTarget.until > Date.now()) {
          dispatch({ type: 'NAVIGATE', route: { name: 'pairing' } });
          return;
        }
      }
      const profileTarget = coordinator?.profilePickerReturn;
      if (coordinator && profileTarget) {
        coordinator.profilePickerReturn = null;
        if (profileTarget.until > Date.now()) {
          dispatch({ type: 'NAVIGATE', route: { name: 'settings' } });
        }
      }
    } catch (err) {
      dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) });
    }
  }, []);
  refreshContactsRef.current = refreshContacts;

  handleCallSignalRef.current = (routeId, signal) => {
    if (guardRef.current.state !== 'VISIBLE' || signal.action === 'ping') {
      return;
    }
    if (signal.action === 'invite' && signal.callId) {
      if (rtcRef.current || activeServerCallIdRef.current) {
        return;
      }
      pendingCallRef.current = {
        routeId,
        callId: signal.callId,
        video: Boolean(signal.video),
      };
      activeServerCallIdRef.current = signal.callId;
      dispatch({
        type: 'CALL_UPDATED',
        call: {
          callHandle: signal.callId,
          routeId,
          isVideo: Boolean(signal.video),
          relayOnly: guardRef.current.mode !== 'standard',
          state: 'incoming',
          muted: false,
          cameraEnabled: Boolean(signal.video),
          speakerEnabled: false,
          audioRouteLabel: 'Earpiece',
          durationSeconds: 0,
          heldCountdownSeconds: 15,
        },
      });
      dispatch({ type: 'NAVIGATE', route: { name: 'call', routeId, callHandle: signal.callId } });
      return;
    }
    if (signal.action === 'accepted' && signal.callId) {
      const meta = outgoingCallMetaRef.current;
      const readCap = syncRef.current?.getReadCapability(routeId);
      if (meta && meta.callId === signal.callId && rtcRef.current && readCap) {
        void rtcRef.current
          .startOutgoing(readCap, guardRef.current.mode, meta.relayOnly)
          .catch(() => undefined);
      }
      return;
    }
    if (signal.action === 'offer' && signal.sdp) {
      if (rtcRef.current) {
        void rtcRef.current.handleRemoteSignal(signal);
        return;
      }
      pendingCallRef.current = {
        routeId,
        callId: signal.callId,
        video: Boolean(signal.video),
        offerSdp: signal.sdp,
      };
      activeServerCallIdRef.current = signal.callId;
      dispatch({
        type: 'CALL_UPDATED',
        call: {
          callHandle: signal.callId,
          routeId,
          isVideo: Boolean(signal.video),
          relayOnly: guardRef.current.mode !== 'standard',
          state: 'incoming',
          muted: false,
          cameraEnabled: Boolean(signal.video),
          speakerEnabled: false,
          audioRouteLabel: 'Earpiece',
          durationSeconds: 0,
          heldCountdownSeconds: 15,
        },
      });
      dispatch({ type: 'NAVIGATE', route: { name: 'call', routeId, callHandle: signal.callId } });
      return;
    }
    if (signal.action === 'end') {
      activeServerCallIdRef.current = null;
      pendingCallRef.current = null;
      outgoingCallMetaRef.current = null;
    }
    if (rtcRef.current) {
      void rtcRef.current.handleRemoteSignal(signal);
    }
  };

  const refreshAccess = async () => {
    const capabilities = await seyruBridge.getCapabilities();
    dispatch({type: 'CAPABILITIES_LOADED', capabilities});
  };

  const ensureAccess = async (kind: 'camera' | 'microphone' | 'notifications') => {
    const ok = await seyruBridge.requestMediaPermission(kind);
    const capabilities = await seyruBridge.getCapabilities();
    dispatch({ type: 'CAPABILITIES_LOADED', capabilities });
    if (!ok && kind !== 'notifications') {
      const message = kind === 'camera'
        ? 'Allow camera access to continue, or choose Standard during setup.'
        : 'Allow microphone access for audio.';
      Alert.alert('Permission required', message, [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Open settings', onPress: () => { void Linking.openSettings(); } },
      ]);
      throw new Error(message);
    }
  };

  const withMedia = async (camera: boolean, mic: boolean) => {
    if (camera) await ensureAccess('camera');
    if (mic) await ensureAccess('microphone');
    return seyruBridge;
  };

  useEffect(() => {
    if (state.identityInitialized && state.guard.state === 'VISIBLE') {
      void refreshContacts(state.guard.sessionGeneration);
    }
  }, [state.identityInitialized, state.guard.state, state.guard.sessionGeneration, refreshContacts]);

  const handleCompleteSetup = async () => {
    if (setupBusy.current || !state.acceptedTerms) return;
    setupBusy.current = true;
    setBusy(true);
    dispatch({ type: 'SET_ERROR', error: null });
    try {
      const snap = await seyruBridge.initializeIdentity(state.selectedMode, '2026-12-18');
      dispatch({ type: 'IDENTITY_INITIALIZED', guard: snap });
    } catch (err) {
      dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) });
    } finally {
      setupBusy.current = false;
      setBusy(false);
    }
  };

  const handleUnlock = async () => {
    if (setupBusy.current) return;
    setupBusy.current = true;
    try {
      const snap = await seyruBridge.requestUnlock();
      dispatch({ type: 'GUARD_UPDATED', guard: snap });
    } catch (err) {
      dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) });
    } finally {
      setupBusy.current = false;
    }
  };

  const handleOpenSettingsFromLock = async () => {
    try {
      const ok = await seyruBridge.requestSettingsUnlock();
      dispatch({ type: 'SETTINGS_UNLOCKED', unlocked: ok });
    } catch (err) {
      dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) });
    }
  };

  const handleSwitchToStandardMode = async () => {
    if (setupBusy.current) return;
    setupBusy.current = true;
    try {
      const snap = await seyruBridge.switchToStandardMode();
      dispatch({ type: 'GUARD_UPDATED', guard: snap });
    } catch (err) {
      dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) });
    } finally {
      setupBusy.current = false;
    }
  };

  const handleEraseIdentity = async () => {
    try {
      setPrivacyTourOpen(false);
      setOffers(new Set());
      if (syncRef.current) {
        if (guardRef.current.state === 'VISIBLE') {
          await syncRef.current.deletePermanentHandle(guardRef.current.sessionGeneration);
        }
        syncRef.current.pickerReturn = null;
        syncRef.current.qrPickerReturn = null;
        syncRef.current.profilePickerReturn = null;
      }
      await seyruBridge.eraseIdentity(3000);
      const freshGuard = await seyruBridge.getGuardSnapshot();
      dispatch({ type: 'IDENTITY_ERASED' });
      dispatch({ type: 'GUARD_UPDATED', guard: freshGuard });
    } catch (err) {
      dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) });
    }
  };

  const handleOpenChat = async (routeId: string) => {
    try {
      const messages = await seyruBridge.openConversation(
        routeId,
        state.guard.sessionGeneration,
      );
      if (state.guard.mode === 'maximum' || findContact(routeId)?.strictestMode === 'maximum') {
        syncRef.current?.setMaximumConversationLive(
          routeId,
          true,
          state.guard.sessionGeneration,
        );
      }
      dispatch({ type: 'MESSAGES_LOADED', messages });
      setOffers(old => {
        const next = new Set(old);
        next.delete(routeId);
        return next;
      });
      dispatch({ type: 'NAVIGATE', route: { name: 'chat', routeId } });
    } catch (err) {
      dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) });
    }
  };

  const handleDeleteConversation = useCallback(
    async (routeId: string) => {
      const gen = guardRef.current.sessionGeneration;
      syncRef.current?.forgetMedia(routeId);
      try {
        await seyruBridge.clearConversation(routeId, gen);
        await seyruBridge.removeContact(routeId, gen);
        await refreshContacts(gen);
      } catch (err) {
        dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) });
      }
    },
    [refreshContacts],
  );

  const findContact = (routeId: string): OpaqueContactSummary | undefined =>
    state.contacts.find((c) => c.routeId === routeId);

  const noFaceWarning = null;

  const inboxContacts: OpaqueContactSummary[] = state.contacts.map(c =>
    offers.has(c.routeId) && !c.blocked && !c.identityChanged
      ? {...c, unreadCount: Math.max(1, c.unreadCount), unreadKind: 'text'} : c);

  const renderScreen = (): React.JSX.Element => {
    const r = state.route;
    if (r.name === 'policy') {
      return (
        <PolicyReaderScreen
          topic={r.topic}
          onBack={() =>
            dispatch({
              type: 'NAVIGATE',
              route: state.identityInitialized
                ? state.settingsUnlocked || state.guard.state === 'VISIBLE'
                  ? { name: 'settings' }
                  : { name: 'lock' }
                : { name: 'onboarding' },
            })
          }
        />
      );
    }

    if (!state.identityInitialized || r.name === 'onboarding') {
      return (
        <OnboardingScreen
          step={state.onboardingStep}
          busy={busy}
          onRefreshAccess={refreshAccess}
          acceptedTerms={state.acceptedTerms}
          selectedMode={state.selectedMode}
          capabilities={state.capabilities}
          error={state.errorBanner}
          onSetStep={(step) => dispatch({ type: 'SET_ONBOARDING_STEP', step })}
          onToggleTerms={(accepted) =>
            dispatch({ type: 'SET_TERMS_ACCEPTED', accepted })
          }
          onSelectMode={(mode) => dispatch({ type: 'SET_SELECTED_MODE', mode })}
          onCompleteSetup={() => {
            void handleCompleteSetup();
          }}
          onOpenPolicy={(topic) =>
            dispatch({ type: 'NAVIGATE', route: { name: 'policy', topic } })
          }
          onDismissError={() => dispatch({ type: 'SET_ERROR', error: null })}
        />
      );
    }

    if (r.name === 'settings' && (state.guard.state === 'VISIBLE' || state.settingsUnlocked)) {
      if (privacyTourOpen) {
        return (
          <PrivacyTourScreen
            onDone={() => setPrivacyTourOpen(false)}
            onBack={() => setPrivacyTourOpen(false)}
            ctaLabel="Done"
          />
        );
      }
      return (
        <PrivacySettingsScreen
          onRefreshAccess={refreshAccess}
          mode={state.guard.mode}
          sessionGeneration={state.guard.sessionGeneration}
          noFaceWarning={noFaceWarning}
          capabilities={state.capabilities}
          onBeginProfilePhotoPick={() => {
            if (syncRef.current) {
              syncRef.current.profilePickerReturn = { until: Date.now() + 120000 };
            }
          }}
          onProfileSaved={async (savedProfile) => {
            if (syncRef.current) {
              syncRef.current.profilePickerReturn = null;
            }
            if (state.guard.state === 'VISIBLE') {
              await syncRef.current?.broadcastProfile(savedProfile, state.guard.sessionGeneration);
            }
          }}
          relayCallsDefault={state.relayCallsDefault}
          directConnectionEnabled={state.directConnectionEnabled}
          pushEnabled={state.pushEnabled}
          reducedMotion={state.reducedMotion}
          hapticsEnabled={state.hapticsEnabled}
          onChangeMode={(mode) => {
            void seyruBridge
              .setProtectionMode(mode, state.guard.sessionGeneration)
              .then((snap) => dispatch({ type: 'GUARD_UPDATED', guard: snap }))
              .catch((err) => dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) }));
          }}
          onTogglePreference={(key, value) =>
            dispatch({ type: 'SET_PREFERENCE', key, value })
          }
          onOpenPolicy={(topic) =>
            dispatch({ type: 'NAVIGATE', route: { name: 'policy', topic } })
          }
          onOpenPrivacyTour={() => setPrivacyTourOpen(true)}
          onEraseIdentity={() => {
            void handleEraseIdentity();
          }}
          onBack={() =>
            dispatch({
              type: 'NAVIGATE',
              route: state.guard.state === 'VISIBLE' ? { name: 'inbox' } : { name: 'lock' },
            })
          }
          onLockNow={() => {
            void lockNow('user_lock');
          }}
        />
      );
    }

    if (state.guard.state === 'VISIBLE' && r.name === 'call' && state.activeCall && state.activeCall.state !== 'ended') {
      const contact = findContact(r.routeId);
      const activeCall = state.activeCall;
      return (
        <CallScreen
          alias={contact?.localAlias ?? 'Contact'}
          peerPhotoUri={contact?.peerPhotoDataUri}
          mode={state.guard.mode}
          call={activeCall}
          localStreamUrl={callStreams.localUrl}
          remoteStreamUrl={callStreams.remoteUrl}
          qualityStage={callQualityStage}
          onChangeQualityPreset={(preset) => {
            void rtcRef.current?.setQualityPreset(preset);
          }}
          onAccept={() => {
            void withMedia(activeCall.isVideo, true)
              .then(async (bridge) => {
                const pending = pendingCallRef.current;
                pendingCallRef.current = null;
                const readCap = syncRef.current?.getReadCapability(r.routeId);
                if (pending && readCap && syncRef.current) {
                  await syncRef.current.acceptServerCall(r.routeId, pending.callId);
                  activeServerCallIdRef.current = pending.callId;
                  const session = new SeyruWebRtcSession(
                    syncRef.current.gateway,
                    {
                      sendSignal: (rid, sig) => syncRef.current!.sendCallSignal(rid, sig, state.guard.sessionGeneration),
                      onStageChanged: (stage) => setCallQualityStage(stage),
                      onStreamChanged: (s) => setCallStreams(s),
                      onRemoteEnded: () => {
                        rtcRef.current = null;
                        activeServerCallIdRef.current = null;
                        pendingCallRef.current = null;
                        setCallStreams({ localUrl: '', remoteUrl: '' });
                        dispatch({ type: 'CALL_UPDATED', call: null });
                        dispatch({ type: 'NAVIGATE', route: { name: 'chat', routeId: r.routeId } });
                      },
                    },
                    r.routeId,
                    pending.callId,
                    pending.video,
                    syncRef.current.resolveCallRouteId(r.routeId),
                  );
                  rtcRef.current = session;
                  setCallQualityStage(session.currentStage);
                  if (pending.offerSdp) {
                    await session.acceptIncoming(readCap, state.guard.mode, state.guard.mode !== 'standard', pending.offerSdp);
                  } else {
                    await session.prepareIncoming(readCap, state.guard.mode, state.guard.mode !== 'standard');
                    await syncRef.current.sendCallSignal(
                      r.routeId,
                      { action: 'accepted', callId: pending.callId },
                      state.guard.sessionGeneration,
                    );
                  }
                  return { ...activeCall, state: 'active' as const };
                }
                return bridge.acceptCall(activeCall.callHandle, state.guard.sessionGeneration);
              })
              .then((next) => dispatch({ type: 'CALL_UPDATED', call: next }))
              .catch((err) => dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) }));
          }}
          onDecline={() => {
            const serverCallId = activeServerCallIdRef.current;
            rtcRef.current?.close(true);
            rtcRef.current = null;
            pendingCallRef.current = null;
            outgoingCallMetaRef.current = null;
            setCallStreams({ localUrl: '', remoteUrl: '' });
            activeServerCallIdRef.current = null;
            if (serverCallId) {
              void syncRef.current?.endServerCall(r.routeId, serverCallId);
            }
            void seyruBridge
              .declineCall(activeCall.callHandle)
              .then(() => {
                dispatch({ type: 'CALL_UPDATED', call: null });
                dispatch({
                  type: 'NAVIGATE',
                  route: state.guard.state === 'VISIBLE' ? { name: 'chat', routeId: r.routeId } : { name: 'lock' },
                });
              })
              .catch((err) => dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) }));
          }}
          onToggleMute={() => {
            rtcRef.current?.setMuted(!activeCall.muted);
            void seyruBridge
              .setCallMuted(
                activeCall.callHandle,
                !activeCall.muted,
                state.guard.sessionGeneration,
              )
              .then((next) => dispatch({ type: 'CALL_UPDATED', call: next }))
              .catch(() => dispatch({ type: 'CALL_UPDATED', call: { ...activeCall, muted: !activeCall.muted } }));
          }}
          onToggleVideo={() => {
            void withMedia(!activeCall.cameraEnabled, false)
              .then((bridge) => {
                rtcRef.current?.setVideoEnabled(!activeCall.cameraEnabled);
                return bridge.setCallVideoEnabled(
                  activeCall.callHandle,
                  !activeCall.cameraEnabled,
                  state.guard.sessionGeneration,
                );
              })
              .then((next) => dispatch({ type: 'CALL_UPDATED', call: next }))
              .catch(() => dispatch({ type: 'CALL_UPDATED', call: { ...activeCall, cameraEnabled: !activeCall.cameraEnabled } }));
          }}
          onToggleSpeaker={() => {
            void seyruBridge
              .toggleSpeaker(
                activeCall.callHandle,
                !activeCall.speakerEnabled,
                state.guard.sessionGeneration,
              )
              .then((next) => dispatch({ type: 'CALL_UPDATED', call: next }))
              .catch((err) => dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) }));
          }}
          onFlipCamera={() => {
            rtcRef.current?.flipCamera();
            void seyruBridge
              .flipCallCamera(activeCall.callHandle, state.guard.sessionGeneration)
              .then((next) => dispatch({ type: 'CALL_UPDATED', call: next }))
              .catch((err) => dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) }));
          }}
          onEndCall={() => {
            const serverCallId = activeServerCallIdRef.current;
            rtcRef.current?.close(true);
            rtcRef.current = null;
            pendingCallRef.current = null;
            outgoingCallMetaRef.current = null;
            setCallStreams({ localUrl: '', remoteUrl: '' });
            activeServerCallIdRef.current = null;
            if (serverCallId) {
              void syncRef.current?.endServerCall(r.routeId, serverCallId);
            }
            void seyruBridge
              .endCall(activeCall.callHandle)
              .catch(() => undefined)
              .finally(() => {
                dispatch({ type: 'CALL_UPDATED', call: null });
                dispatch({
                  type: 'NAVIGATE',
                  route: state.guard.state === 'VISIBLE' ? { name: 'chat', routeId: r.routeId } : { name: 'lock' },
                });
              });
          }}
        />
      );
    }

    if (state.guard.state !== 'VISIBLE' || r.name === 'lock') {
      return (
        <LockScreen
          guard={state.guard}
          frontCameraAvailable={state.capabilities.frontCameraAvailable}
          error={state.errorBanner}
          onUnlock={() => {
            void handleUnlock();
          }}
          onSwitchToStandardMode={() => {
            void handleSwitchToStandardMode();
          }}
          onOpenSettingsWithBiometric={() => {
            void handleOpenSettingsFromLock();
          }}
          onEraseIdentity={() => {
            void handleEraseIdentity();
          }}
          onDismissError={() => dispatch({ type: 'SET_ERROR', error: null })}
        />
      );
    }

    if (r.name === 'pairing') {
      const generation = state.guard.sessionGeneration;
      return <PairingScreen key={generation} coordinator={syncRef.current!}
        generation={generation} mode={state.guard.mode} noFaceWarning={noFaceWarning}
        onDone={async () => {
          await refreshContacts(generation);
          await syncRef.current?.refreshSubscriptions(generation);
          if (guardRef.current.sessionGeneration === generation && guardRef.current.state === 'VISIBLE') {
            dispatch({ type: 'NAVIGATE', route: { name: 'inbox' } });
          }
        }}
        onBack={() => dispatch({ type: 'NAVIGATE', route: { name: 'inbox' } })}
        onLockNow={() => { void lockNow('user_lock'); }} />;
    }

    if (r.name === 'chat') {
      const contact = findContact(r.routeId);
      if (!contact) {
        return (
          <InboxScreen
            mode={state.guard.mode}
            network={state.network}
            noFaceWarning={noFaceWarning}
            contacts={inboxContacts}
            error={state.errorBanner}
            hapticsEnabled={state.hapticsEnabled}
            reducedMotion={state.reducedMotion}
            onOpenChat={(id) => {
              void handleOpenChat(id);
            }}
            onDeleteConversation={(id) => {
              void handleDeleteConversation(id);
            }}
            onAddByQr={() => dispatch({ type: 'NAVIGATE', route: { name: 'pairing' } })}
            onOpenSettings={() =>
              dispatch({ type: 'NAVIGATE', route: { name: 'settings' } })
            }
            onLockNow={() => {
              void lockNow('user_lock');
            }}
            onDismissError={() => dispatch({ type: 'SET_ERROR', error: null })}
          />
        );
      }

      const currentDraft = state.draftTextByRoute[r.routeId] ?? '';
      return (
        <ChatScreen
          generation={state.guard.sessionGeneration}
          contact={contact}
          mode={state.guard.mode}
          maximumRemainingMs={state.guard.maximumRemainingMs}
          noFaceWarning={noFaceWarning}
          network={state.network}
          messages={state.activeMessages}
          draft={currentDraft}
          error={state.errorBanner}
          onChangeDraft={(text) =>
            dispatch({ type: 'SET_DRAFT', routeId: r.routeId, text })
          }
          onSendText={() => {
            const trimmed = currentDraft.trim();
            if (!trimmed) {
              return;
            }
            const sendPromise = syncRef.current!.sendEncryptedText(
              r.routeId, trimmed, state.guard.mode, state.guard.sessionGeneration,
            );
            void sendPromise
              .then((msg) => {
                dispatch({ type: 'SET_DRAFT', routeId: r.routeId, text: '' });
                dispatch({type:'MESSAGE_UPSERT',routeId:r.routeId,message:msg});
              })
              .catch((err) => dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) }));
          }}
          onRetryMessage={(messageHandle) => {
            void seyruBridge
              .retryEncryptedMessage(messageHandle, state.guard.sessionGeneration)
              .then((updated) => {
                dispatch({
                  type: 'MESSAGES_LOADED',
                  messages: state.activeMessages.map((m) =>
                    m.messageHandle === messageHandle ? updated : m,
                  ),
                });
              })
              .catch((err) => dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) }));
          }}
          coordinator={syncRef.current}
          isRecordingVoice={voiceHandle !== null}
          onStartVoiceNote={() => {
            void withMedia(false, true)
              .then((bridge) => bridge.startVoiceRecording(r.routeId, state.guard.sessionGeneration))
              .then((res) => setVoiceHandle(res.recordingHandle))
              .catch((err) => dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) }));
          }}
          onStopVoiceNote={() => {
            const handle = voiceHandle;
            setVoiceHandle(null);
            if (!handle) {
              return;
            }
            void seyruBridge
              .stopAndSendVoiceRecording(handle, 'Voice note', state.guard.sessionGeneration)
              .then(async (msg) => {
                dispatch({ type: 'MESSAGE_UPSERT', routeId: r.routeId, message: msg });
                const session = await syncRef.current?.media(r.routeId, state.guard.sessionGeneration).catch(() => undefined);
                if (session) {
                  session.visible = true;
                  await session.claim().catch(() => undefined);
                  const draftItem = session.items.find((it) => it.out && it.state === 'draft' && it.ext === 'm4a');
                  if (draftItem) {
                    await session.offer(draftItem).catch(() => undefined);
                  }
                }
              })
              .catch((err) => dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) }));
          }}
          onOpenViewOnceMedia={(messageHandle) => {
            void seyruBridge
              .openViewOnceMedia(messageHandle, state.guard.sessionGeneration)
              .then(({ mediaHandle, ttlSeconds }) => {
                dispatch({
                  type: 'NAVIGATE',
                  route: {
                    name: 'photoViewer',
                    routeId: r.routeId,
                    mediaHandle,
                    ttlSeconds,
                  },
                });
              })
              .catch((err) => dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) }));
          }}
          onStartVoiceCall={() => {
            void withMedia(false, true)
              .then(async (bridge) => {
                const relayOnly = state.guard.mode !== 'standard' ? true : !state.directConnectionEnabled && state.relayCallsDefault;
                const call = await bridge.startCall(r.routeId, false, relayOnly, state.guard.sessionGeneration);
                const serverCallId = await syncRef.current?.initiateServerCall(r.routeId, false, state.guard.sessionGeneration);
                if (serverCallId && syncRef.current) {
                  activeServerCallIdRef.current = serverCallId;
                  outgoingCallMetaRef.current = { routeId: r.routeId, callId: serverCallId, relayOnly, video: false };
                  const session = new SeyruWebRtcSession(
                    syncRef.current.gateway,
                    {
                      sendSignal: (rid, sig) => syncRef.current!.sendCallSignal(rid, sig, state.guard.sessionGeneration),
                      onStageChanged: (stage) => setCallQualityStage(stage),
                      onStreamChanged: (s) => setCallStreams(s),
                      onRemoteEnded: () => {
                        rtcRef.current = null;
                        activeServerCallIdRef.current = null;
                        outgoingCallMetaRef.current = null;
                        setCallStreams({ localUrl: '', remoteUrl: '' });
                        dispatch({ type: 'CALL_UPDATED', call: null });
                        dispatch({ type: 'NAVIGATE', route: { name: 'chat', routeId: r.routeId } });
                      },
                    },
                    r.routeId,
                    serverCallId,
                    false,
                    syncRef.current.resolveCallRouteId(r.routeId),
                  );
                  rtcRef.current = session;
                  setCallQualityStage(session.currentStage);
                }
                return call;
              })
              .then((call) => {
                dispatch({ type: 'CALL_UPDATED', call });
                dispatch({
                  type: 'NAVIGATE',
                  route: { name: 'call', routeId: r.routeId, callHandle: call.callHandle },
                });
              })
              .catch((err) => dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) }));
          }}
          onStartVideoCall={() => {
            void withMedia(true, true)
              .then(async (bridge) => {
                const relayOnly = state.guard.mode !== 'standard' ? true : !state.directConnectionEnabled && state.relayCallsDefault;
                const call = await bridge.startCall(r.routeId, true, relayOnly, state.guard.sessionGeneration);
                const serverCallId = await syncRef.current?.initiateServerCall(r.routeId, true, state.guard.sessionGeneration);
                if (serverCallId && syncRef.current) {
                  activeServerCallIdRef.current = serverCallId;
                  outgoingCallMetaRef.current = { routeId: r.routeId, callId: serverCallId, relayOnly, video: true };
                  const session = new SeyruWebRtcSession(
                    syncRef.current.gateway,
                    {
                      sendSignal: (rid, sig) => syncRef.current!.sendCallSignal(rid, sig, state.guard.sessionGeneration),
                      onStageChanged: (stage) => setCallQualityStage(stage),
                      onStreamChanged: (s) => setCallStreams(s),
                      onRemoteEnded: () => {
                        rtcRef.current = null;
                        activeServerCallIdRef.current = null;
                        outgoingCallMetaRef.current = null;
                        setCallStreams({ localUrl: '', remoteUrl: '' });
                        dispatch({ type: 'CALL_UPDATED', call: null });
                        dispatch({ type: 'NAVIGATE', route: { name: 'chat', routeId: r.routeId } });
                      },
                    },
                    r.routeId,
                    serverCallId,
                    true,
                    syncRef.current.resolveCallRouteId(r.routeId),
                  );
                  rtcRef.current = session;
                  setCallQualityStage(session.currentStage);
                }
                return call;
              })
              .then((call) => {
                dispatch({ type: 'CALL_UPDATED', call });
                dispatch({
                  type: 'NAVIGATE',
                  route: { name: 'call', routeId: r.routeId, callHandle: call.callHandle },
                });
              })
              .catch((err) => dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) }));
          }}
          onOpenContactDetails={() =>
            dispatch({
              type: 'NAVIGATE',
              route: { name: 'contactDetails', routeId: r.routeId },
            })
          }
          retentionMode={retentionByRoute[r.routeId] ?? 'after_view'}
          onChangeRetention={(nextMode) => {
            setRetentionByRoute((prev) => ({ ...prev, [r.routeId]: nextMode }));
            void syncRef.current
              ?.sendRetentionMode(r.routeId, nextMode, state.guard.sessionGeneration)
              .catch(() => undefined);
          }}
          onBack={() => {
            if (state.guard.mode === 'maximum' || contact.strictestMode === 'maximum') {
              syncRef.current?.setMaximumConversationLive(
                r.routeId,
                false,
                state.guard.sessionGeneration,
              );
            }
            void seyruBridge.closeConversation(r.routeId);
            dispatch({ type: 'NAVIGATE', route: { name: 'inbox' } });
          }}
          onLockNow={() => {
            void lockNow('user_lock');
          }}
          onDismissError={() => dispatch({ type: 'SET_ERROR', error: null })}
        />
      );
    }

    if (r.name === 'photoViewer') {
      return (
        <PhotoViewerScreen
          mediaHandle={r.mediaHandle}
          ttlSeconds={r.ttlSeconds}
          onClose={(handle) => {
            void seyruBridge.closeViewOnceMedia(handle);
            dispatch({ type: 'NAVIGATE', route: { name: 'chat', routeId: r.routeId } });
          }}
          onLockNow={() => {
            void seyruBridge.closeViewOnceMedia(r.mediaHandle);
            void lockNow('user_lock');
          }}
        />
      );
    }

    if (r.name === 'contactDetails') {
      const contact = findContact(r.routeId);
      if (contact) {
        return (
          <ContactDetailsScreen
            contact={contact}
            onRename={(alias) => {
              void seyruBridge
                .renameContact(r.routeId, alias, state.guard.sessionGeneration)
                .then(() => refreshContacts(state.guard.sessionGeneration))
                .catch((err) => dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) }));
            }}
            onReverify={() =>
              dispatch({ type: 'NAVIGATE', route: { name: 'pairing' } })
            }
            onClearLocal={() => {
              syncRef.current?.forgetMedia(r.routeId);
              void seyruBridge
                .clearConversation(r.routeId, state.guard.sessionGeneration)
                .then(() => {
                  dispatch({ type: 'MESSAGES_LOADED', messages: [] });
                  dispatch({ type: 'NAVIGATE', route: { name: 'chat', routeId: r.routeId } });
                })
                .catch((err) => dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) }));
            }}
            onBlock={() => {
              syncRef.current?.forgetMedia(r.routeId);
              void seyruBridge
                .blockContact(r.routeId, state.guard.sessionGeneration)
                .then(() => refreshContacts(state.guard.sessionGeneration))
                .catch((err) => dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) }));
            }}
            onUnblock={() => {
              void seyruBridge
                .unblockContact(r.routeId, state.guard.sessionGeneration)
                .then(() => refreshContacts(state.guard.sessionGeneration))
                .catch((err) => dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) }));
            }}
            onRemove={() => {
              syncRef.current?.forgetMedia(r.routeId);
              void seyruBridge
                .removeContact(r.routeId, state.guard.sessionGeneration)
                .then(async () => {
                  await refreshContacts(state.guard.sessionGeneration);
                  dispatch({ type: 'NAVIGATE', route: { name: 'inbox' } });
                })
                .catch((err) => dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) }));
            }}
            onSubmitReport={(reason) => {
              void seyruBridge
                .submitSafetyReport(
                  r.routeId,
                  reason,
                  null,
                  state.guard.sessionGeneration,
                )
                .then(() =>
                  dispatch({ type: 'NAVIGATE', route: { name: 'chat', routeId: r.routeId } }),
                )
                .catch((err) => dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) }));
            }}
            onBack={() =>
              dispatch({ type: 'NAVIGATE', route: { name: 'chat', routeId: r.routeId } })
            }
            onLockNow={() => {
              void lockNow('user_lock');
            }}
          />
        );
      }
    }

    return (
      <InboxScreen
        mode={state.guard.mode}
        network={state.network}
        noFaceWarning={noFaceWarning}
        contacts={inboxContacts}
        error={state.errorBanner}
        hapticsEnabled={state.hapticsEnabled}
        reducedMotion={state.reducedMotion}
        onOpenChat={(id) => {
          void handleOpenChat(id);
        }}
        onDeleteConversation={(id) => {
          void handleDeleteConversation(id);
        }}
        onAddByQr={() => dispatch({ type: 'NAVIGATE', route: { name: 'pairing' } })}
        onOpenSettings={() =>
          dispatch({ type: 'NAVIGATE', route: { name: 'settings' } })
        }
        onLockNow={() => {
          void lockNow('user_lock');
        }}
        onDismissError={() => dispatch({ type: 'SET_ERROR', error: null })}
      />
    );
  };

  return <SafeAreaProvider>{renderScreen()}</SafeAreaProvider>;
}

export default App;
