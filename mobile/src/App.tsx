import React, { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { Alert, AppState, BackHandler, Linking, Platform } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { SeyruSyncCoordinator } from './api/syncCoordinator';
import {
  NativeBridgeUnavailableError,
  seyruBridge,
} from './native/SeyruSecurityBridge';
import type {
  NativeErrorPayload,
  OpaqueContactSummary,
  PairingVerificationInfo,
} from './native/types';
import { appReducer, initialAppState } from './state/appReducer';
import { OnboardingScreen } from './screens/OnboardingScreen';
import { LockScreen } from './screens/LockScreen';
import { InboxScreen } from './screens/InboxScreen';
import { PairingScreen } from './screens/PairingScreen';
import { ChatScreen } from './screens/ChatScreen';
import { MediaShareScreen } from './screens/MediaShareScreen';
import { PhotoViewerScreen } from './screens/PhotoViewerScreen';
import { CallScreen } from './screens/CallScreen';
import { ContactDetailsScreen } from './screens/ContactDetailsScreen';
import { PrivacySettingsScreen } from './screens/PrivacySettingsScreen';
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
  const [activeInvite, setActiveInvite] = useState<{
    inviteId: string;
    qrPayload: string;
    expiresAtUtc: string;
  } | null>(null);
  const [pendingVerify, setPendingVerify] = useState<PairingVerificationInfo | null>(null);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [recordingHandle, setRecordingHandle] = useState<string | null>(null);
  const syncRef = useRef<SeyruSyncCoordinator | null>(null);

  if (!syncRef.current) {
    syncRef.current = new SeyruSyncCoordinator(seyruBridge, {
      onConnectivityChanged: (network) => dispatch({ type: 'SET_NETWORK', network }),
    });
  }

  const guardRef = useRef(state.guard);
  guardRef.current = state.guard;
  const setupBusy = useRef(false);
  const [resume, setResume] = useState(0);
  const [alerts, setAlerts] = useState(false);
  const [busy, setBusy] = useState(false);
  const lockNow = useCallback(
    async (reason: string) => {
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
        void lockNow('background');
      }
    });

    const blurSub =
      Platform.OS === 'android'
        ? AppState.addEventListener('blur', () => {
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
  }, [state.guard.state, state.identityInitialized, state.route]);

  useEffect(() => {
    const coordinator = syncRef.current;
    if (!coordinator) {
      return;
    }
    if (state.identityInitialized && state.guard.state === 'VISIBLE' && seyruBridge.isAvailable) {
      void coordinator.startForeground(state.guard.sessionGeneration).catch(() => undefined);
    } else {
      coordinator.stopForeground();
    }
  }, [state.identityInitialized, state.guard.state, state.guard.sessionGeneration]);

  const refreshContacts = useCallback(async (generation: number) => {
    try {
      const contacts = await seyruBridge.listContacts(generation);
      dispatch({ type: 'CONTACTS_LOADED', contacts });
    } catch (err) {
      dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) });
    }
  }, []);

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
      if (state.selectedMode !== 'standard') await ensureAccess('camera');
      if (alerts) await ensureAccess('notifications');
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
      if (state.guard.mode !== 'standard') await ensureAccess('camera');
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

  const handleEraseIdentity = async () => {
    try {
      await seyruBridge.eraseIdentity(3000);
      dispatch({ type: 'IDENTITY_ERASED' });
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
      if (state.guard.mode === 'maximum') {
        syncRef.current?.setMaximumConversationLive(
          routeId,
          true,
          state.guard.sessionGeneration,
        );
      }
      dispatch({ type: 'MESSAGES_LOADED', messages });
      dispatch({ type: 'NAVIGATE', route: { name: 'chat', routeId } });
    } catch (err) {
      dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) });
    }
  };

  const findContact = (routeId: string): OpaqueContactSummary | undefined =>
    state.contacts.find((c) => c.routeId === routeId);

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
          alerts={alerts}
          onAlerts={setAlerts}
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
          onOpenDeviceSettings={() => {
            if (Platform.OS === 'android') {
              void Linking.sendIntent(Number(Platform.Version) >= 30 ? 'android.settings.BIOMETRIC_ENROLL' : 'android.settings.SECURITY_SETTINGS').catch(() => Linking.sendIntent('android.settings.SECURITY_SETTINGS')).catch(() => Linking.openSettings());
            } else {
              Alert.alert('Set up biometrics', 'Open Settings, then Face ID & Passcode or Touch ID & Passcode. Return to Seyru after enrollment.');
            }
          }}
          onDismissError={() => dispatch({ type: 'SET_ERROR', error: null })}
        />
      );
    }

    if (r.name === 'settings' && (state.guard.state === 'VISIBLE' || state.settingsUnlocked)) {
      return (
        <PrivacySettingsScreen
          mode={state.guard.mode}
          capabilities={state.capabilities}
          relayCallsDefault={state.relayCallsDefault}
          directConnectionEnabled={state.directConnectionEnabled}
          pushEnabled={state.pushEnabled}
          reducedMotion={state.reducedMotion}
          hapticsEnabled={state.hapticsEnabled}
          onChangeMode={(mode) => {
            void withMedia(mode !== 'standard', false)
              .then((bridge) => bridge.setProtectionMode(mode, state.guard.sessionGeneration))
              .then((snap) => dispatch({ type: 'GUARD_UPDATED', guard: snap }))
              .catch((err) => dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) }));
          }}
          onTogglePreference={(key, value) =>
            dispatch({ type: 'SET_PREFERENCE', key, value })
          }
          onOpenPolicy={(topic) =>
            dispatch({ type: 'NAVIGATE', route: { name: 'policy', topic } })
          }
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
          mode={state.guard.mode}
          call={activeCall}
          onAccept={() => {
            void withMedia(activeCall.isVideo, true)
              .then((bridge) => bridge.acceptCall(activeCall.callHandle, state.guard.sessionGeneration))
              .then((next) => dispatch({ type: 'CALL_UPDATED', call: next }))
              .catch((err) => dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) }));
          }}
          onDecline={() => {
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
            void seyruBridge
              .setCallMuted(
                activeCall.callHandle,
                !activeCall.muted,
                state.guard.sessionGeneration,
              )
              .then((next) => dispatch({ type: 'CALL_UPDATED', call: next }))
              .catch((err) => dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) }));
          }}
          onToggleVideo={() => {
            void withMedia(!activeCall.cameraEnabled, false)
              .then((bridge) => bridge.setCallVideoEnabled(
                activeCall.callHandle,
                !activeCall.cameraEnabled,
                state.guard.sessionGeneration,
              ))
              .then((next) => dispatch({ type: 'CALL_UPDATED', call: next }))
              .catch((err) => dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) }));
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
            void seyruBridge
              .flipCallCamera(activeCall.callHandle, state.guard.sessionGeneration)
              .then((next) => dispatch({ type: 'CALL_UPDATED', call: next }))
              .catch((err) => dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) }));
          }}
          onEndCall={() => {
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
          error={state.errorBanner}
          onUnlock={() => {
            void handleUnlock();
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
      return (
        <PairingScreen
          cameraAvailable={state.capabilities.frontCameraAvailable}
          activeInvite={activeInvite}
          pendingVerification={pendingVerify}
          error={state.errorBanner}
          onGenerateInvite={() => {
            void seyruBridge
              .createInvite(state.guard.sessionGeneration)
              .then((invite) => setActiveInvite(invite))
              .catch((err) => dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) }));
          }}
          onCancelInvite={() => {
            if (!activeInvite) {
              return;
            }
            void seyruBridge
              .cancelInvite(activeInvite.inviteId, state.guard.sessionGeneration)
              .then(() => setActiveInvite(null))
              .catch((err) => dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) }));
          }}
          onInspectPayload={(payload) => {
            void seyruBridge
              .inspectInvite(payload, state.guard.sessionGeneration)
              .then((info) => setPendingVerify(info))
              .catch((err) => dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) }));
          }}
          onConfirmPairing={(inviteId, alias) => {
            void seyruBridge
              .confirmPairing(inviteId, alias, state.guard.sessionGeneration)
              .then(async () => {
                setPendingVerify(null);
                setActiveInvite(null);
                await refreshContacts(state.guard.sessionGeneration);
                dispatch({ type: 'NAVIGATE', route: { name: 'inbox' } });
              })
              .catch((err) => dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) }));
          }}
          onRejectPairing={() => setPendingVerify(null)}
          onBack={() => dispatch({ type: 'NAVIGATE', route: { name: 'inbox' } })}
          onLockNow={() => {
            void lockNow('user_lock');
          }}
          onDismissError={() => dispatch({ type: 'SET_ERROR', error: null })}
        />
      );
    }

    if (r.name === 'chat') {
      const contact = findContact(r.routeId);
      if (!contact) {
        return (
          <InboxScreen
            mode={state.guard.mode}
            network={state.network}
            contacts={state.contacts}
            error={state.errorBanner}
            onOpenChat={(id) => {
              void handleOpenChat(id);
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
            const sendPromise = syncRef.current
              ? syncRef.current
                  .sendEncryptedText(
                    r.routeId,
                    trimmed,
                    state.guard.mode,
                    state.guard.sessionGeneration,
                  )
                  .catch((err) => {
                    if (state.guard.mode === 'maximum') {
                      throw err;
                    }
                    return seyruBridge.sendEncryptedText(
                      r.routeId,
                      trimmed,
                      state.guard.sessionGeneration,
                    );
                  })
              : seyruBridge.sendEncryptedText(r.routeId, trimmed, state.guard.sessionGeneration);
            void sendPromise
              .then((msg) => {
                dispatch({ type: 'SET_DRAFT', routeId: r.routeId, text: '' });
                dispatch({
                  type: 'MESSAGES_LOADED',
                  messages: [...state.activeMessages, msg],
                });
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
          onOpenAttachmentSheet={() =>
            dispatch({ type: 'NAVIGATE', route: { name: 'mediaShare', routeId: r.routeId } })
          }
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
              .then((bridge) => bridge.startCall(
                r.routeId,
                false,
                state.guard.mode !== 'standard' ? true : !state.directConnectionEnabled && state.relayCallsDefault,
                state.guard.sessionGeneration,
              ))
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
              .then((bridge) => bridge.startCall(
                r.routeId,
                true,
                state.guard.mode !== 'standard' ? true : !state.directConnectionEnabled && state.relayCallsDefault,
                state.guard.sessionGeneration,
              ))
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
          onBack={() => {
            if (state.guard.mode === 'maximum') {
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

    if (r.name === 'mediaShare') {
      const sendMediaKind = (kind: 'photo' | 'video' | 'picker', ttl: number, caption: string) => {
        setUploadProgress(0.25);
        void withMedia(kind !== 'picker', kind === 'video')
          .then((bridge) => bridge.captureAndSendMedia(
            r.routeId,
            kind,
            ttl,
            caption,
            state.guard.sessionGeneration,
          ))
          .then((msg) => {
            setUploadProgress(null);
            dispatch({
              type: 'MESSAGES_LOADED',
              messages: [...state.activeMessages, msg],
            });
            dispatch({ type: 'NAVIGATE', route: { name: 'chat', routeId: r.routeId } });
          })
          .catch((err) => {
            setUploadProgress(null);
            dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) });
          });
      };

      return (
        <MediaShareScreen
          mode={state.guard.mode}
          cameraAvailable={state.capabilities.frontCameraAvailable}
          micAvailable={seyruBridge.isAvailable}
          uploadingProgress={uploadProgress}
          error={state.errorBanner}
          onCapturePhoto={(ttl, caption) => sendMediaKind('photo', ttl, caption)}
          onCaptureVideo={(caption) => sendMediaKind('video', 60, caption)}
          onPickMedia={(ttl, caption) => sendMediaKind('picker', ttl, caption)}
          onStartVoiceRecording={() => {
            void withMedia(false, true)
              .then((bridge) => bridge.startVoiceRecording(r.routeId, state.guard.sessionGeneration))
              .then(({ recordingHandle: handle }) => setRecordingHandle(handle))
              .catch((err) => dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) }));
          }}
          onStopVoiceRecording={(caption) => {
            if (!recordingHandle) {
              return;
            }
            setUploadProgress(0.5);
            void seyruBridge
              .stopAndSendVoiceRecording(
                recordingHandle,
                caption,
                state.guard.sessionGeneration,
              )
              .then((msg) => {
                setRecordingHandle(null);
                setUploadProgress(null);
                dispatch({
                  type: 'MESSAGES_LOADED',
                  messages: [...state.activeMessages, msg],
                });
                dispatch({ type: 'NAVIGATE', route: { name: 'chat', routeId: r.routeId } });
              })
              .catch((err) => {
                setUploadProgress(null);
                dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) });
              });
          }}
          onCancelUpload={() => setUploadProgress(null)}
          onBack={() =>
            dispatch({ type: 'NAVIGATE', route: { name: 'chat', routeId: r.routeId } })
          }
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
              void seyruBridge
                .clearConversation(r.routeId, state.guard.sessionGeneration)
                .then(() => {
                  dispatch({ type: 'MESSAGES_LOADED', messages: [] });
                  dispatch({ type: 'NAVIGATE', route: { name: 'chat', routeId: r.routeId } });
                })
                .catch((err) => dispatch({ type: 'SET_ERROR', error: toErrorPayload(err) }));
            }}
            onBlock={() => {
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
        contacts={state.contacts}
        error={state.errorBanner}
        onOpenChat={(id) => {
          void handleOpenChat(id);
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
