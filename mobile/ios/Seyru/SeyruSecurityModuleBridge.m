#import <React/RCTBridgeModule.h>
#import <React/RCTEventEmitter.h>

@interface RCT_EXTERN_MODULE(SeyruSecurityModule, RCTEventEmitter)

RCT_EXTERN_METHOD(mediaVault:(NSString *)op payload:(NSString *)payload generation:(double)generation resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(webCompanion:(NSString *)op payload:(NSString *)payload generation:(double)generation resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(requestMediaPermission:(NSString *)kind resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(confirmGuardFrame:(double)generation state:(NSString *)state resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(getCapabilities:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(getGuardSnapshot:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(initializeIdentity:(NSString *)mode
                  acceptedTermsVersion:(NSString *)acceptedTermsVersion
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(requestUnlock:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(requestSettingsUnlock:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(lockNow:(NSString *)reason
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(setProtectionMode:(NSString *)mode
                  generation:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(listContacts:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(createInvite:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(cancelInvite:(NSString *)inviteId
                  generation:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(inspectInvite:(NSString *)qrPayload
                  generation:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(confirmPairing:(NSString *)inviteId
                  localAlias:(NSString *)localAlias
                  generation:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(renameContact:(NSString *)routeId
                  localAlias:(NSString *)localAlias
                  generation:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(blockContact:(NSString *)routeId
                  generation:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(unblockContact:(NSString *)routeId
                  generation:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(removeContact:(NSString *)routeId
                  generation:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(clearConversation:(NSString *)routeId
                  generation:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(openConversation:(NSString *)routeId
                  generation:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(closeConversation:(NSString *)routeId
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(sendEncryptedText:(NSString *)routeId
                  draftText:(NSString *)draftText
                  generation:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(retryEncryptedMessage:(NSString *)messageHandle
                  generation:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(captureAndSendMedia:(NSString *)routeId
                  kind:(NSString *)kind
                  ttlSeconds:(double)ttlSeconds
                  caption:(NSString *)caption
                  generation:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(startVoiceRecording:(NSString *)routeId
                  generation:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(stopAndSendVoiceRecording:(NSString *)recordingHandle
                  caption:(NSString *)caption
                  generation:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(cancelMediaUpload:(NSString *)uploadHandle
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(openViewOnceMedia:(NSString *)messageHandle
                  generation:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(closeViewOnceMedia:(NSString *)mediaHandle
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(submitSafetyReport:(NSString *)routeId
                  reason:(NSString *)reason
                  selectedMessageHandle:(NSString *)selectedMessageHandle
                  generation:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(startCall:(NSString *)routeId
                  video:(BOOL)video
                  relayOnly:(BOOL)relayOnly
                  generation:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(acceptCall:(NSString *)callHandle
                  generation:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(declineCall:(NSString *)callHandle
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(setCallMuted:(NSString *)callHandle
                  muted:(BOOL)muted
                  generation:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(setCallVideoEnabled:(NSString *)callHandle
                  enabled:(BOOL)enabled
                  generation:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(flipCallCamera:(NSString *)callHandle
                  generation:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(toggleSpeaker:(NSString *)callHandle
                  speaker:(BOOL)speaker
                  generation:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(endCall:(NSString *)callHandle
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(buildLocalPreKeyBundle:(NSString *)routeId
                  writeCapability:(NSString *)writeCapability
                  generation:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(establishPeerSignalSession:(NSString *)routeId
                  readCapability:(NSString *)readCapability
                  writeCapability:(NSString *)writeCapability
                  peerWriteRouteId:(NSString *)peerWriteRouteId
                  peerWriteCapability:(NSString *)peerWriteCapability
                  bundleJson:(NSString *)bundleJson
                  mode:(NSString *)mode
                  generation:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(prepareOutgoingSignalEnvelope:(NSString *)routeId
                  kind:(NSString *)kind
                  bodyText:(NSString *)bodyText
                  deliveryId:(NSString *)deliveryId
                  generation:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(markMessageSent:(NSString *)messageHandle
                  seq:(double)seq
                  generation:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(receiveIncomingSignalEnvelope:(NSString *)routeId
                  seq:(double)seq
                  deliveryId:(NSString *)deliveryId
                  payloadBase64:(NSString *)payloadBase64
                  liveOnly:(BOOL)liveOnly
                  generation:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(getMuxSubscriptions:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(updateRouteCursor:(NSString *)routeId
                  afterSeq:(double)afterSeq
                  generation:(double)generation
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(eraseIdentity:(double)timeoutMs
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

@end
