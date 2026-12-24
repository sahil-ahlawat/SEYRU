import type {
  DeviceCapabilities,
  GuardSnapshot,
  NativeErrorPayload,
  OnboardingStep,
  OpaqueCallState,
  OpaqueContactSummary,
  OpaqueMessageHandle,
  ProtectionMode,
} from '../native/types';

export type AppRoute =
  | { name: 'onboarding' }
  | { name: 'lock' }
  | { name: 'inbox' }
  | { name: 'pairing' }
  | { name: 'chat'; routeId: string }
  | { name: 'mediaShare'; routeId: string }
  | { name: 'photoViewer'; routeId: string; mediaHandle: string; ttlSeconds: number }
  | { name: 'call'; routeId: string; callHandle: string }
  | { name: 'contactDetails'; routeId: string }
  | { name: 'settings' }
  | { name: 'policy'; topic: 'privacy' | 'terms' | 'safety' | 'help' };

export type NetworkConnectivity = 'online' | 'connecting' | 'offline';

export interface AppState {
  identityInitialized: boolean;
  onboardingStep: OnboardingStep;
  acceptedTerms: boolean;
  selectedMode: ProtectionMode;
  route: AppRoute;
  guard: GuardSnapshot;
  capabilities: DeviceCapabilities;
  network: NetworkConnectivity;
  contacts: OpaqueContactSummary[];
  activeMessages: OpaqueMessageHandle[];
  activeCall: OpaqueCallState | null;
  /** Draft handles per routeId; offline banner never wipes drafts. */
  draftTextByRoute: Record<string, string>;
  errorBanner: NativeErrorPayload | null;
  reducedMotion: boolean;
  hapticsEnabled: boolean;
  relayCallsDefault: boolean;
  directConnectionEnabled: boolean;
  pushEnabled: boolean;
  settingsUnlocked: boolean;
}

export type AppAction =
  | { type: 'CAPABILITIES_LOADED'; capabilities: DeviceCapabilities }
  | { type: 'SET_ONBOARDING_STEP'; step: OnboardingStep }
  | { type: 'SET_TERMS_ACCEPTED'; accepted: boolean }
  | { type: 'SET_SELECTED_MODE'; mode: ProtectionMode }
  | { type: 'IDENTITY_INITIALIZED'; guard: GuardSnapshot }
  | { type: 'GUARD_UPDATED'; guard: GuardSnapshot }
  | { type: 'NAVIGATE'; route: AppRoute }
  | { type: 'SET_NETWORK'; network: NetworkConnectivity }
  | { type: 'CONTACTS_LOADED'; contacts: OpaqueContactSummary[] }
  | { type: 'MESSAGE_UPSERT'; routeId: string; message: OpaqueMessageHandle }
  | { type: 'MESSAGES_LOADED'; messages: OpaqueMessageHandle[] }
  | { type: 'SET_DRAFT'; routeId: string; text: string }
  | { type: 'CALL_UPDATED'; call: OpaqueCallState | null }
  | { type: 'SET_ERROR'; error: NativeErrorPayload | null }
  | { type: 'SETTINGS_UNLOCKED'; unlocked: boolean }
  | {
      type: 'SET_PREFERENCE';
      key: 'reducedMotion' | 'hapticsEnabled' | 'relayCallsDefault' | 'directConnectionEnabled' | 'pushEnabled';
      value: boolean;
    }
  | { type: 'IDENTITY_ERASED' };

export const initialAppState: AppState = {
  identityInitialized: false,
  onboardingStep: 'welcome',
  acceptedTerms: false,
  selectedMode: 'standard',
  route: { name: 'onboarding' },
  guard: {
    state: 'LOCKED',
    mode: 'standard',
    sessionGeneration: 0,
    lastReason: 'initial',
    lastFrameAgeMs: 0,
    maximumRemainingMs: 60_000,
    noFaceRemainingMs: 30_000,
  },
  capabilities: {
    biometricAvailable: false,
    biometricEnrolled: false,
    biometricStrong: false,
    frontCameraAvailable: false,
    cameraPermissionGranted: false,
    micPermissionGranted: false,
    notificationPermissionGranted: false,
    captureProtectionSupported: false,
    integrityRiskSignal: false,
    auditedProtocolLinked: false,
  },
  network: 'online',
  contacts: [],
  activeMessages: [],
  activeCall: null,
  draftTextByRoute: {},
  errorBanner: null,
  reducedMotion: false,
  hapticsEnabled: true,
  relayCallsDefault: true,
  directConnectionEnabled: false,
  pushEnabled: true,
  settingsUnlocked: false,
};

const SENSITIVE_ROUTES = new Set<AppRoute['name']>([
  'inbox',
  'pairing',
  'chat',
  'mediaShare',
  'photoViewer',
  'contactDetails',
]);

export function appReducer(state: AppState, action: AppAction): AppState {
  switch (action.type) {
    case 'CAPABILITIES_LOADED':
      return { ...state, capabilities: action.capabilities };

    case 'SET_ONBOARDING_STEP':
      return { ...state, onboardingStep: action.step };

    case 'SET_TERMS_ACCEPTED':
      return { ...state, acceptedTerms: action.accepted };

    case 'SET_SELECTED_MODE':
      return { ...state, selectedMode: action.mode };

    case 'IDENTITY_INITIALIZED':
      return {
        ...state,
        identityInitialized: true,
        onboardingStep: 'complete',
        guard: action.guard,
        route: action.guard.state === 'VISIBLE' ? { name: 'inbox' } : { name: 'lock' },
      };

    case 'GUARD_UPDATED': {
      const nextGuard = action.guard;
      const isVisible = nextGuard.state === 'VISIBLE';
      if (!isVisible) {
        // Immediately purge transient message handles and drafts on lock (S02/P05)
        const shouldRedirectToLock =
          state.identityInitialized &&
          (SENSITIVE_ROUTES.has(state.route.name) ||
            (state.route.name === 'settings' && !state.settingsUnlocked));
        return {
          ...state,
          guard: nextGuard,
          activeMessages: [],
          contacts: [],
          draftTextByRoute: {},
          settingsUnlocked: false,
          route: shouldRedirectToLock ? { name: 'lock' } : state.route,
        };
      }

      return {
        ...state,
        guard: nextGuard,
        route:
          state.route.name === 'lock' || state.route.name === 'onboarding'
            ? { name: 'inbox' }
            : state.route,
      };
    }

    case 'NAVIGATE': {
      // Fail-closed route guard: never navigate to sensitive routes while locked
      if (SENSITIVE_ROUTES.has(action.route.name) && state.guard.state !== 'VISIBLE') {
        return { ...state, route: { name: 'lock' } };
      }
      // Leaving chat clears transient activeMessages and draft (P05)
      const leavingChat = state.route.name === 'chat' && action.route.name !== 'chat' && action.route.name !== 'mediaShare' && action.route.name !== 'photoViewer';
      const clearedDrafts = leavingChat && state.route.name === 'chat'
        ? (() => {
            const copy = { ...state.draftTextByRoute };
            delete copy[state.route.routeId];
            return copy;
          })()
        : state.draftTextByRoute;

      return {
        ...state,
        route: action.route,
        activeMessages: leavingChat ? [] : state.activeMessages,
        draftTextByRoute: clearedDrafts,
      };
    }

    case 'SET_NETWORK':
      // Never overwrite drafts on offline/connecting state (P03)
      return { ...state, network: action.network };

    case 'CONTACTS_LOADED':
      if (state.guard.state !== 'VISIBLE') {
        return state;
      }
      return { ...state, contacts: action.contacts };

    case 'MESSAGE_UPSERT': {
      const {message, routeId} = action;
      if (state.guard.state !== 'VISIBLE' || message.routeId !== routeId) return state;
      if (state.route.name !== 'chat' || state.route.routeId !== routeId) {
        if (message.direction !== 'in') return state;
        return {...state,contacts:state.contacts.map(c => c.routeId === routeId ?
          {...c,unreadKind:'text' as const,unreadCount:c.unreadCount+1} : c)};
      }
      const messages = state.activeMessages.slice();
      const index = messages.findIndex(m => m.messageHandle === message.messageHandle);
      if (index < 0) messages.push(message);
      else if (messages[index]?.status !== 'delivered') messages[index] = message;
      return {...state,activeMessages:messages};
    }
    case 'MESSAGES_LOADED':
      if (state.guard.state !== 'VISIBLE') {
        return state;
      }
      return { ...state, activeMessages: action.messages };

    case 'SET_DRAFT':
      if (state.guard.state !== 'VISIBLE') {
        return state;
      }
      return {
        ...state,
        draftTextByRoute: {
          ...state.draftTextByRoute,
          [action.routeId]: action.text,
        },
      };

    case 'CALL_UPDATED':
      return { ...state, activeCall: action.call };

    case 'SET_ERROR':
      return { ...state, errorBanner: action.error };

    case 'SETTINGS_UNLOCKED':
      return {
        ...state,
        settingsUnlocked: action.unlocked,
        route: action.unlocked ? { name: 'settings' } : state.route,
      };

    case 'SET_PREFERENCE':
      if (state.guard.mode === 'high' || state.guard.mode === 'maximum') {
        if (action.key === 'relayCallsDefault') {
          // High & Maximum modes enforce TURN relay-only calls (S04 / Section 10-11)
          return { ...state, relayCallsDefault: true, directConnectionEnabled: false };
        }
        if (action.key === 'directConnectionEnabled') {
          // Direct P2P is strictly restricted to Standard mode
          return { ...state, directConnectionEnabled: false };
        }
      }
      return { ...state, [action.key]: action.value };

    case 'IDENTITY_ERASED':
      return {
        ...initialAppState,
        capabilities: state.capabilities,
      };
  }
}
