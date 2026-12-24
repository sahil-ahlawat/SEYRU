import {
  NativeBridgeUnavailableError,
  SeyruSecurityBridge,
  StaleSessionGenerationError,
  type SeyruNativeModuleSpec,
} from '../src/native/SeyruSecurityBridge';
import { appReducer, initialAppState } from '../src/state/appReducer';
import type { GuardSnapshot } from '../src/native/types';

function makeSnap(overrides: Partial<GuardSnapshot> = {}): GuardSnapshot {
  return {
    state: 'LOCKED',
    mode: 'high',
    sessionGeneration: 1,
    lastReason: 'initial',
    lastFrameAgeMs: 0,
    maximumRemainingMs: 60_000,
    ...overrides,
  };
}

describe('SeyruSecurityBridge fail-closed & sessionGeneration checks (S02/S03/T02)', () => {
  test('fails closed when native module is missing', async () => {
    const bridge = new SeyruSecurityBridge(undefined);
    expect(bridge.isAvailable).toBe(false);
    await expect(bridge.getCapabilities()).rejects.toThrow(NativeBridgeUnavailableError);
    await expect(bridge.requestUnlock()).rejects.toThrow(NativeBridgeUnavailableError);
    await expect(bridge.listContacts(1)).rejects.toThrow(StaleSessionGenerationError);
  });

  test('rejects stale sessionGeneration calls even when native module is present', async () => {
    const mockNative = {
      getGuardSnapshot: jest.fn().mockResolvedValue(makeSnap({ state: 'VISIBLE', sessionGeneration: 5 })),
      listContacts: jest.fn().mockResolvedValue([]),
      openConversation: jest.fn().mockResolvedValue([]),
      lockNow: jest.fn().mockResolvedValue(makeSnap({ state: 'LOCKED', sessionGeneration: 6 })),
    } as unknown as SeyruNativeModuleSpec;

    const bridge = new SeyruSecurityBridge(mockNative);
    await bridge.getGuardSnapshot();
    expect(bridge.currentGeneration).toBe(5);

    await expect(bridge.listContacts(4)).rejects.toThrow(StaleSessionGenerationError);
    await expect(bridge.listContacts(5)).resolves.toEqual([]);

    await bridge.lockNow('user_lock');
    expect(bridge.currentGeneration).toBe(6);
    await expect(bridge.openConversation('route-1', 5)).rejects.toThrow(
      StaleSessionGenerationError,
    );
  });
});

describe('appReducer privacy & lifecycle invariants (P01-P05, S02)', () => {
  test('refuses navigation to sensitive routes while locked', () => {
    const initialized = appReducer(initialAppState, {
      type: 'IDENTITY_INITIALIZED',
      guard: makeSnap({ state: 'LOCKED', sessionGeneration: 2 }),
    });
    expect(initialized.route).toEqual({ name: 'lock' });

    const navAttempt = appReducer(initialized, {
      type: 'NAVIGATE',
      route: { name: 'chat', routeId: 'r-1' },
    });
    expect(navAttempt.route).toEqual({ name: 'lock' });
  });

  test('purges transient messages, contacts, and drafts immediately on lock', () => {
    let state = appReducer(initialAppState, {
      type: 'IDENTITY_INITIALIZED',
      guard: makeSnap({ state: 'VISIBLE', sessionGeneration: 3 }),
    });
    state = appReducer(state, {
      type: 'CONTACTS_LOADED',
      contacts: [
        {
          routeId: 'r-1',
          localAlias: 'Mira Rao',
          verified: true,
          identityChanged: false,
          blocked: false,
          unreadCount: 1,
          unreadKind: 'text',
          strictestMode: 'high',
        },
      ],
    });
    state = appReducer(state, {
      type: 'NAVIGATE',
      route: { name: 'chat', routeId: 'r-1' },
    });
    state = appReducer(state, {
      type: 'SET_DRAFT',
      routeId: 'r-1',
      text: 'Meet at dusk',
    });
    state = appReducer(state, {
      type: 'MESSAGES_LOADED',
      messages: [
        {
          messageHandle: 'm-1',
          routeId: 'r-1',
          direction: 'in',
          kind: 'text',
          status: 'delivered',
          createdAtUtc: '2026-12-18T10:00:00Z',
          expiresAtUtc: '2026-12-19T10:00:00Z',
          ephemeralViewLabel: 'Hello',
        },
      ],
    });

    // Offline banner must NEVER clear drafts while still visible (P03)
    state = appReducer(state, { type: 'SET_NETWORK', network: 'offline' });
    expect(state.draftTextByRoute['r-1']).toBe('Meet at dusk');

    // Lock clears everything immediately
    const locked = appReducer(state, {
      type: 'GUARD_UPDATED',
      guard: makeSnap({ state: 'LOCKED', sessionGeneration: 4, lastReason: 'multiple_faces' }),
    });
    expect(locked.route).toEqual({ name: 'lock' });
    expect(locked.activeMessages).toEqual([]);
    expect(locked.contacts).toEqual([]);
    expect(locked.draftTextByRoute).toEqual({});
  });

  test('leaving chat clears active messages and draft for that route (P05)', () => {
    let state = appReducer(initialAppState, {
      type: 'IDENTITY_INITIALIZED',
      guard: makeSnap({ state: 'VISIBLE', sessionGeneration: 2 }),
    });
    state = appReducer(state, {
      type: 'NAVIGATE',
      route: { name: 'chat', routeId: 'r-1' },
    });
    state = appReducer(state, { type: 'SET_DRAFT', routeId: 'r-1', text: 'temp draft' });
    state = appReducer(state, {
      type: 'MESSAGES_LOADED',
      messages: [
        {
          messageHandle: 'm-1',
          routeId: 'r-1',
          direction: 'in',
          kind: 'text',
          status: 'delivered',
          createdAtUtc: '2026-12-18T10:00:00Z',
          expiresAtUtc: '2026-12-19T10:00:00Z',
        },
      ],
    });

    const backToInbox = appReducer(state, {
      type: 'NAVIGATE',
      route: { name: 'inbox' },
    });
    expect(backToInbox.activeMessages).toEqual([]);
    expect(backToInbox.draftTextByRoute['r-1']).toBeUndefined();
  });

  test('high and maximum modes enforce relayCallsDefault=true and disable directConnectionEnabled (S04)', () => {
    for (const mode of ['high', 'maximum'] as const) {
      const state = appReducer(initialAppState, {
        type: 'IDENTITY_INITIALIZED',
        guard: makeSnap({ state: 'VISIBLE', mode, sessionGeneration: 2 }),
      });
      const updatedRelay = appReducer(state, {
        type: 'SET_PREFERENCE',
        key: 'relayCallsDefault',
        value: false,
      });
      const updatedDirect = appReducer(updatedRelay, {
        type: 'SET_PREFERENCE',
        key: 'directConnectionEnabled',
        value: true,
      });
      expect(updatedDirect.relayCallsDefault).toBe(true);
      expect(updatedDirect.directConnectionEnabled).toBe(false);
    }
  });

  test('erasing identity then syncing native LOCKED snapshot keeps user on welcome with matching generation', () => {
    const initialized = appReducer(initialAppState, {
      type: 'IDENTITY_INITIALIZED',
      guard: makeSnap({ state: 'VISIBLE', mode: 'standard', sessionGeneration: 4 }),
    });
    const erased = appReducer(initialized, { type: 'IDENTITY_ERASED' });
    expect(erased.identityInitialized).toBe(false);
    expect(erased.route).toEqual({ name: 'onboarding' });
    expect(erased.onboardingStep).toBe('welcome');

    const synced = appReducer(erased, {
      type: 'GUARD_UPDATED',
      guard: makeSnap({ state: 'LOCKED', mode: 'standard', sessionGeneration: 5, lastReason: 'user_lock' }),
    });
    expect(synced.identityInitialized).toBe(false);
    expect(synced.route).toEqual({ name: 'onboarding' });
    expect(synced.onboardingStep).toBe('welcome');
    expect(synced.guard.sessionGeneration).toBe(5);
  });
});
