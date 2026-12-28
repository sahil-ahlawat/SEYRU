import { NativeEventEmitter, NativeModules, Platform } from 'react-native';
import type {
  DeviceCapabilities,
  GuardSnapshot,
  OpaqueCallState,
  OpaqueContactSummary,
  OpaqueMessageHandle,
  ProtectionMode,
} from './types';

export interface SeyruNativeModuleSpec {
  mediaVault(op: string, payload: string, generation: number): Promise<string>;
  profileVault(op: string, payload: string, generation: number): Promise<string>;
  webCompanion(op: 'begin' | 'seal' | 'open' | 'clear', payload: string, generation: number): Promise<string>;
  requestMediaPermission(kind: 'camera' | 'microphone' | 'notifications'): Promise<boolean>;
  confirmGuardFrame(generation: number, state: string): Promise<boolean>;
  getCapabilities(): Promise<DeviceCapabilities>;
  getGuardSnapshot(): Promise<GuardSnapshot>;
  initializeIdentity(mode: ProtectionMode, acceptedTermsVersion: string): Promise<GuardSnapshot>;
  requestUnlock(generation: number): Promise<GuardSnapshot>;
  switchToStandardMode(): Promise<GuardSnapshot>;
  requestSettingsUnlock(generation: number): Promise<{ authorized: boolean; generation: number }>;
  lockNow(reason: string): Promise<GuardSnapshot>;
  setProtectionMode(mode: ProtectionMode, generation: number): Promise<GuardSnapshot>;
  eraseIdentity(onlineRevocationTimeoutMs: number): Promise<{ erased: boolean; pendingRevocations: number }>;

  listContacts(generation: number): Promise<OpaqueContactSummary[]>;
  readonly pairLab?: boolean;
  readonly devPairingEnabled?: boolean;
  pairDevice(op: string, payload: string, generation: number): Promise<string>;
  renameContact(routeId: string, localAlias: string, generation: number): Promise<void>;
  blockContact(routeId: string, generation: number): Promise<void>;
  unblockContact(routeId: string, generation: number): Promise<void>;
  removeContact(routeId: string, generation: number): Promise<void>;
  clearConversation(routeId: string, generation: number): Promise<void>;

  openConversation(routeId: string, generation: number): Promise<OpaqueMessageHandle[]>;
  closeConversation(routeId: string): Promise<void>;
  sendEncryptedText(routeId: string, draftText: string, generation: number): Promise<OpaqueMessageHandle>;
  retryEncryptedMessage(messageHandle: string, generation: number): Promise<OpaqueMessageHandle>;
  buildLocalPreKeyBundle(routeId: string, writeCapability: string, generation: number): Promise<string>;
  establishPeerSignalSession(
    routeId: string,
    readCapability: string,
    writeCapability: string,
    peerWriteRouteId: string,
    peerWriteCapability: string,
    bundleJson: string,
    mode: ProtectionMode,
    generation: number,
  ): Promise<{ safetyCode: string; verified: boolean }>;
  prepareOutgoingSignalEnvelope(
    routeId: string,
    kind: 'text' | 'receipt' | 'attachment' | 'profile' | 'call' | 'retention',
    bodyText: string,
    deliveryId: string,
    generation: number,
  ): Promise<{
    routeId: string;
    peerRouteId: string;
    writeCapability: string;
    envelopeBase64: string;
    ciphertextType: number;
    liveOnly: boolean;
    messageHandle: string;
  }>;
  markMessageSent(messageHandle: string, seq: number, generation: number): Promise<OpaqueMessageHandle>;
  receiveIncomingSignalEnvelope(
    routeId: string,
    seq: number,
    deliveryId: string,
    payloadBase64: string,
    liveOnly: boolean,
    generation: number,
  ): Promise<{
    handled: boolean;
    message?: OpaqueMessageHandle;
    routeId?: string;
    attachment?: string;
    profileUpdatedRouteId?: string;
    callSignal?: string;
    retentionMode?: string;
    receiptForDeliveryId?: string;
    peerWriteRouteId?: string;
    peerWriteCapability?: string;
  }>;
  getMuxSubscriptions(generation: number): Promise<
    Array<{
      routeId: string;
      readCapability: string;
      afterSeq: number;
      liveActive: boolean;
    }>
  >;
  updateRouteCursor(routeId: string, afterSeq: number, generation: number): Promise<void>;
  captureAndSendMedia(
    routeId: string,
    kind: 'photo' | 'video' | 'picker' | 'voice',
    ttlSeconds: number,
    caption: string,
    generation: number,
  ): Promise<OpaqueMessageHandle>;
  startVoiceRecording(routeId: string, generation: number): Promise<{ recordingHandle: string }>;
  stopAndSendVoiceRecording(
    recordingHandle: string,
    caption: string,
    generation: number,
  ): Promise<OpaqueMessageHandle>;
  cancelMediaUpload(uploadHandle: string): Promise<void>;
  openViewOnceMedia(messageHandle: string, generation: number): Promise<{ mediaHandle: string; ttlSeconds: number }>;
  closeViewOnceMedia(mediaHandle: string): Promise<void>;
  submitSafetyReport(
    routeId: string,
    reason: string,
    selectedMessageHandle: string | null,
    generation: number,
  ): Promise<{ reportId: string; statusCapabilityDigest: string }>;

  startCall(routeId: string, video: boolean, relayOnly: boolean, generation: number): Promise<OpaqueCallState>;
  acceptCall(callHandle: string, generation: number): Promise<OpaqueCallState>;
  declineCall(callHandle: string): Promise<void>;
  setCallMuted(callHandle: string, muted: boolean, generation: number): Promise<OpaqueCallState>;
  setCallVideoEnabled(callHandle: string, enabled: boolean, generation: number): Promise<OpaqueCallState>;
  flipCallCamera(callHandle: string, generation: number): Promise<OpaqueCallState>;
  toggleSpeaker(callHandle: string, speaker: boolean, generation: number): Promise<OpaqueCallState>;
  endCall(callHandle: string): Promise<void>;
}

const rawModule = NativeModules.SeyruSecurityModule as SeyruNativeModuleSpec | undefined;

export class NativeBridgeUnavailableError extends Error {
  readonly code = 'PROTOCOL_GATE_BLOCKED' as const;
  constructor() {
    super(
      `Seyru native security module is unavailable on ${Platform.OS}. Refusing to expose unguarded messaging.`,
    );
    this.name = 'NativeBridgeUnavailableError';
  }
}

export class StaleSessionGenerationError extends Error {
  readonly code = 'STALE_SESSION' as const;
  constructor(expected: number, actual: number) {
    super(`Stale session generation rejected (expected ${expected}, got ${actual}).`);
    this.name = 'StaleSessionGenerationError';
  }
}

export class SeyruSecurityBridge {
  private readonly module: SeyruNativeModuleSpec | undefined;
  private activeGeneration = 0;

  constructor(injected?: SeyruNativeModuleSpec) {
    this.module = injected ?? rawModule;
  }

  mediaVault(op: string, payload: string, generation: number): Promise<string> {
    this.assertValidGeneration(generation);
    return this.requireModule().mediaVault(op, payload, generation);
  }

  profileVault(op: string, payload: string, generation: number): Promise<string> {
    this.assertValidGeneration(generation);
    return this.requireModule().profileVault(op, payload, generation);
  }

  get isAvailable(): boolean {
    return this.module !== undefined;
  }

  get currentGeneration(): number {
    return this.activeGeneration;
  }

  syncGeneration(generation: number): void {
    if (generation >= this.activeGeneration) {
      this.activeGeneration = generation;
    }
  }

  private requireModule(): SeyruNativeModuleSpec {
    if (!this.module) {
      throw new NativeBridgeUnavailableError();
    }
    return this.module;
  }

  private assertValidGeneration(generation: number): void {
    if (generation <= 0 || generation !== this.activeGeneration) {
      throw new StaleSessionGenerationError(this.activeGeneration, generation);
    }
  }

  async getCapabilities(): Promise<DeviceCapabilities> {
    return this.requireModule().getCapabilities();
  }

  async getGuardSnapshot(): Promise<GuardSnapshot> {
    const snap = await this.requireModule().getGuardSnapshot();
    this.activeGeneration = snap.sessionGeneration;
    return snap;
  }

  async initializeIdentity(
    mode: ProtectionMode,
    acceptedTermsVersion: string,
  ): Promise<GuardSnapshot> {
    const snap = await this.requireModule().initializeIdentity(mode, acceptedTermsVersion);
    this.activeGeneration = snap.sessionGeneration;
    return snap;
  }

  async requestMediaPermission(kind: 'camera' | 'microphone' | 'notifications'): Promise<boolean> {
    return this.requireModule().requestMediaPermission(kind);
  }

  async confirmGuardFrame(guard: GuardSnapshot): Promise<boolean> {
    return this.requireModule().confirmGuardFrame(guard.sessionGeneration, guard.state);
  }

  async requestUnlock(): Promise<GuardSnapshot> {
    const mod = this.requireModule();
    const snap = await mod.requestUnlock(this.activeGeneration);
    this.activeGeneration = snap.sessionGeneration;
    return snap;
  }

  async switchToStandardMode(): Promise<GuardSnapshot> {
    const mod = this.requireModule();
    const snap = await mod.switchToStandardMode();
    this.activeGeneration = snap.sessionGeneration;
    return snap;
  }

  async requestSettingsUnlock(): Promise<boolean> {
    const mod = this.requireModule();
    const res = await mod.requestSettingsUnlock(this.activeGeneration);
    this.activeGeneration = res.generation;
    return res.authorized;
  }

  async lockNow(reason = 'user_lock'): Promise<GuardSnapshot> {
    const snap = await this.requireModule().lockNow(reason);
    this.activeGeneration = snap.sessionGeneration;
    return snap;
  }

  async setProtectionMode(mode: ProtectionMode, generation: number): Promise<GuardSnapshot> {
    this.assertValidGeneration(generation);
    const snap = await this.requireModule().setProtectionMode(mode, generation);
    this.activeGeneration = snap.sessionGeneration;
    return snap;
  }

  async listContacts(generation: number): Promise<OpaqueContactSummary[]> {
    this.assertValidGeneration(generation);
    return this.requireModule().listContacts(generation);
  }

  get pairLab() { return this.module?.pairLab === true; }
  get devPairingEnabled() { return this.module?.devPairingEnabled === true; }

  async pairDevice(op: string, payload: string, generation: number) {
    this.assertValidGeneration(generation);
    return this.requireModule().pairDevice(op, payload, generation);
  }

  async renameContact(routeId: string, localAlias: string, generation: number): Promise<void> {
    this.assertValidGeneration(generation);
    return this.requireModule().renameContact(routeId, localAlias, generation);
  }

  async blockContact(routeId: string, generation: number): Promise<void> {
    this.assertValidGeneration(generation);
    return this.requireModule().blockContact(routeId, generation);
  }

  async unblockContact(routeId: string, generation: number): Promise<void> {
    this.assertValidGeneration(generation);
    return this.requireModule().unblockContact(routeId, generation);
  }

  async removeContact(routeId: string, generation: number): Promise<void> {
    this.assertValidGeneration(generation);
    return this.requireModule().removeContact(routeId, generation);
  }

  async clearConversation(routeId: string, generation: number): Promise<void> {
    this.assertValidGeneration(generation);
    return this.requireModule().clearConversation(routeId, generation);
  }

  async openConversation(routeId: string, generation: number): Promise<OpaqueMessageHandle[]> {
    this.assertValidGeneration(generation);
    return this.requireModule().openConversation(routeId, generation);
  }

  async closeConversation(routeId: string): Promise<void> {
    if (!this.module) {
      return;
    }
    return this.module.closeConversation(routeId);
  }

  async sendEncryptedText(
    routeId: string,
    draftText: string,
    generation: number,
  ): Promise<OpaqueMessageHandle> {
    this.assertValidGeneration(generation);
    return this.requireModule().sendEncryptedText(routeId, draftText, generation);
  }

  async retryEncryptedMessage(
    messageHandle: string,
    generation: number,
  ): Promise<OpaqueMessageHandle> {
    this.assertValidGeneration(generation);
    return this.requireModule().retryEncryptedMessage(messageHandle, generation);
  }

  async buildLocalPreKeyBundle(
    routeId: string,
    writeCapability: string,
    generation: number,
  ): Promise<string> {
    this.assertValidGeneration(generation);
    return this.requireModule().buildLocalPreKeyBundle(routeId, writeCapability, generation);
  }

  async establishPeerSignalSession(
    routeId: string,
    readCapability: string,
    writeCapability: string,
    peerWriteRouteId: string,
    peerWriteCapability: string,
    bundleJson: string,
    mode: ProtectionMode,
    generation: number,
  ): Promise<{ safetyCode: string; verified: boolean }> {
    this.assertValidGeneration(generation);
    return this.requireModule().establishPeerSignalSession(
      routeId,
      readCapability,
      writeCapability,
      peerWriteRouteId,
      peerWriteCapability,
      bundleJson,
      mode,
      generation,
    );
  }

  async prepareOutgoingSignalEnvelope(
    routeId: string,
    kind: 'text' | 'receipt' | 'attachment' | 'profile' | 'call' | 'retention',
    bodyText: string,
    deliveryId: string,
    generation: number,
  ): Promise<{
    routeId: string;
    peerRouteId: string;
    writeCapability: string;
    envelopeBase64: string;
    ciphertextType: number;
    liveOnly: boolean;
    messageHandle: string;
  }> {
    this.assertValidGeneration(generation);
    return this.requireModule().prepareOutgoingSignalEnvelope(
      routeId,
      kind,
      bodyText,
      deliveryId,
      generation,
    );
  }

  async markMessageSent(
    messageHandle: string,
    seq: number,
    generation: number,
  ): Promise<OpaqueMessageHandle> {
    this.assertValidGeneration(generation);
    return this.requireModule().markMessageSent(messageHandle, seq, generation);
  }

  async receiveIncomingSignalEnvelope(
    routeId: string,
    seq: number,
    deliveryId: string,
    payloadBase64: string,
    liveOnly: boolean,
    generation: number,
  ): Promise<{
    handled: boolean;
    message?: OpaqueMessageHandle;
    routeId?: string;
    attachment?: string;
    profileUpdatedRouteId?: string;
    callSignal?: string;
    retentionMode?: string;
    receiptForDeliveryId?: string;
    peerWriteRouteId?: string;
    peerWriteCapability?: string;
  }> {
    this.assertValidGeneration(generation);
    return this.requireModule().receiveIncomingSignalEnvelope(
      routeId,
      seq,
      deliveryId,
      payloadBase64,
      liveOnly,
      generation,
    );
  }

  async getMuxSubscriptions(generation: number): Promise<
    Array<{
      routeId: string;
      readCapability: string;
      afterSeq: number;
      liveActive: boolean;
    }>
  > {
    this.assertValidGeneration(generation);
    return this.requireModule().getMuxSubscriptions(generation);
  }

  async updateRouteCursor(routeId: string, afterSeq: number, generation: number): Promise<void> {
    this.assertValidGeneration(generation);
    return this.requireModule().updateRouteCursor(routeId, afterSeq, generation);
  }

  async captureAndSendMedia(
    routeId: string,
    kind: 'photo' | 'video' | 'picker' | 'voice',
    ttlSeconds: number,
    caption: string,
    generation: number,
  ): Promise<OpaqueMessageHandle> {
    this.assertValidGeneration(generation);
    return this.requireModule().captureAndSendMedia(
      routeId,
      kind,
      ttlSeconds,
      caption,
      generation,
    );
  }

  async startVoiceRecording(
    routeId: string,
    generation: number,
  ): Promise<{ recordingHandle: string }> {
    this.assertValidGeneration(generation);
    return this.requireModule().startVoiceRecording(routeId, generation);
  }

  async stopAndSendVoiceRecording(
    recordingHandle: string,
    caption: string,
    generation: number,
  ): Promise<OpaqueMessageHandle> {
    this.assertValidGeneration(generation);
    return this.requireModule().stopAndSendVoiceRecording(
      recordingHandle,
      caption,
      generation,
    );
  }

  async cancelMediaUpload(uploadHandle: string): Promise<void> {
    if (!this.module) {
      return;
    }
    return this.module.cancelMediaUpload(uploadHandle);
  }

  async openViewOnceMedia(
    messageHandle: string,
    generation: number,
  ): Promise<{ mediaHandle: string; ttlSeconds: number }> {
    this.assertValidGeneration(generation);
    return this.requireModule().openViewOnceMedia(messageHandle, generation);
  }

  async closeViewOnceMedia(mediaHandle: string): Promise<void> {
    if (!this.module) {
      return;
    }
    return this.module.closeViewOnceMedia(mediaHandle);
  }

  async submitSafetyReport(
    routeId: string,
    reason: string,
    selectedMessageHandle: string | null,
    generation: number,
  ): Promise<{ reportId: string; statusCapabilityDigest: string }> {
    this.assertValidGeneration(generation);
    return this.requireModule().submitSafetyReport(
      routeId,
      reason,
      selectedMessageHandle,
      generation,
    );
  }

  async startCall(
    routeId: string,
    video: boolean,
    relayOnly: boolean,
    generation: number,
  ): Promise<OpaqueCallState> {
    this.assertValidGeneration(generation);
    return this.requireModule().startCall(routeId, video, relayOnly, generation);
  }

  async acceptCall(callHandle: string, generation: number): Promise<OpaqueCallState> {
    this.assertValidGeneration(generation);
    return this.requireModule().acceptCall(callHandle, generation);
  }

  async declineCall(callHandle: string): Promise<void> {
    return this.requireModule().declineCall(callHandle);
  }

  async setCallMuted(
    callHandle: string,
    muted: boolean,
    generation: number,
  ): Promise<OpaqueCallState> {
    this.assertValidGeneration(generation);
    return this.requireModule().setCallMuted(callHandle, muted, generation);
  }

  async setCallVideoEnabled(
    callHandle: string,
    enabled: boolean,
    generation: number,
  ): Promise<OpaqueCallState> {
    this.assertValidGeneration(generation);
    return this.requireModule().setCallVideoEnabled(callHandle, enabled, generation);
  }

  async flipCallCamera(callHandle: string, generation: number): Promise<OpaqueCallState> {
    this.assertValidGeneration(generation);
    return this.requireModule().flipCallCamera(callHandle, generation);
  }

  async toggleSpeaker(
    callHandle: string,
    speaker: boolean,
    generation: number,
  ): Promise<OpaqueCallState> {
    this.assertValidGeneration(generation);
    return this.requireModule().toggleSpeaker(callHandle, speaker, generation);
  }

  async endCall(callHandle: string): Promise<void> {
    return this.requireModule().endCall(callHandle);
  }

  async eraseIdentity(timeoutMs = 3000): Promise<{ erased: boolean; pendingRevocations: number }> {
    const res = await this.requireModule().eraseIdentity(timeoutMs);
    this.activeGeneration += 1;
    return res;
  }

  subscribeGuardEvents(onSnapshot: (snapshot: GuardSnapshot) => void): () => void {
    if (!this.module || !NativeModules.SeyruSecurityModule) {
      return () => undefined;
    }
    const emitter = new NativeEventEmitter(NativeModules.SeyruSecurityModule);
    const sub = emitter.addListener('SeyruGuardStateChanged', (snap: GuardSnapshot) => {
      this.syncGeneration(snap.sessionGeneration);
      onSnapshot(snap);
    });
    return () => sub.remove();
  }
}

export const seyruBridge = new SeyruSecurityBridge();
