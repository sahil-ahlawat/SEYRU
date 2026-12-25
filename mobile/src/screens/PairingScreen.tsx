import React, {useCallback, useEffect, useRef, useState} from 'react';
import {Image, ScrollView, Share, StyleSheet, Text, TextInput, View} from 'react-native';
import {Banner} from '../components/Banner';
import {Button} from '../components/Button';
import {ScreenShell} from '../components/ScreenShell';
import {tokens} from '../theme/tokens';
import {extractInviteInput, isShortSeyruId, Pairing, type PairView} from '../api/pairing';
import type {SeyruSyncCoordinator} from '../api/syncCoordinator';
import {seyruBridge} from '../native/SeyruSecurityBridge';
import type {ProtectionMode} from '../native/types';

type Props = {
  generation: number;
  mode: ProtectionMode;
  noFaceWarning?: string | null;
  coordinator: SeyruSyncCoordinator;
  onBack: () => void;
  onDone: () => Promise<void>;
  onLockNow: () => void;
};

type PairInputMode = 'show_id' | 'camera' | 'gallery' | 'enter_id';

function formatCountdown(msRemaining: number): string {
  const totalSec = Math.max(0, Math.ceil(msRemaining / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export function PairingScreen({generation, mode, noFaceWarning, coordinator, onBack, onDone, onLockNow}: Props) {
  const active = useRef<Pairing | null>(null);
  const claimedRef = useRef(false);
  const [view, setView] = useState<PairView>({step: 'start'});
  const [idInput, setIdInput] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [scanLabel, setScanLabel] = useState('');
  const [now, setNow] = useState(Date.now());
  const done = useRef(onDone);
  done.current = onDone;

  const stop = useCallback(() => {
    active.current?.stop();
    active.current = null;
    void seyruBridge.pairDevice('stop', '{}', generation).catch(() => undefined);
  }, [generation]);

  const reset = useCallback((label = '') => {
    stop();
    setView({step: 'start'});
    setNotice(label);
    setScanLabel('');
    setBusy(false);
  }, [stop]);

  const update = useCallback(async (pair: Pairing) => {
    try {
      await pair.poll();
      if (active.current !== pair) {
        return;
      }
      setView(pair.view);
      if (pair.view.step === 'complete') {
        active.current = null;
        await done.current().catch(() => setNotice('Contact added. Open your inbox to chat.'));
      }
    } catch {
      if (active.current === pair) {
        reset('Pairing ended. Check your connection and try again.');
      }
    }
  }, [reset]);

  useEffect(() => {
    const timer = setInterval(() => {
      const pair = active.current;
      const time = Date.now();
      if (!pair || !('until' in pair.view)) {
        return;
      }
      setNow(time);
      if (time >= pair.view.until) {
        reset('Code expired. Create a new one.');
      } else {
        void update(pair);
      }
    }, 1500);
    return () => {
      clearInterval(timer);
      stop();
    };
  }, [mode, reset, stop, update]);

  const startWith = useCallback(async (inputMode: PairInputMode, payloadText?: string) => {
    if (active.current) {
      return;
    }
    if (!coordinator.canPair) {
      setNotice('Unable to reach the Seyru server right now. Check your internet connection.');
      return;
    }
    const native = (op: string, data: Record<string, unknown>) =>
      seyruBridge.pairDevice(op, JSON.stringify(data), generation);
    const pair = new Pairing(
      coordinator.gateway,
      native,
      () => coordinator.issuePairRoute(mode, generation),
      mode,
      {autoConfirm: true, defaultAlias: 'New contact'},
    );
    active.current = pair;
    setBusy(true);
    setNotice('');
    try {
      if (inputMode === 'show_id') {
        setScanLabel('Creating your 30-minute ID & QR…');
        await pair.startWithNewShortId();
      } else if (inputMode === 'enter_id') {
        const cleaned = extractInviteInput(payloadText ?? idInput);
        if (!cleaned) {
          throw Error('Enter a Seyru ID (like SRY-7K4M9-P2X8Q) or paste a SEYRU2 invite link.');
        }
        setScanLabel('Adding contact…');
        if (isShortSeyruId(cleaned)) {
          await pair.redeemShortId(cleaned);
        } else {
          await pair.start(cleaned);
        }
      } else {
        let ticket: string | undefined = payloadText;
        if (inputMode === 'camera' && !ticket) {
          coordinator.qrPickerReturn = {until: Date.now() + 120000};
          const allowed = await seyruBridge.requestMediaPermission('camera');
          if (!allowed) {
            coordinator.qrPickerReturn = null;
            throw Error('Allow camera access in Settings, or pick a QR image from your gallery.');
          }
          if (active.current !== pair) {
            coordinator.qrPickerReturn = null;
            return;
          }
          setScanLabel('Opening camera…');
          ticket = await native('scan', {});
          coordinator.qrPickerReturn = null;
          if (active.current !== pair) {
            return;
          }
          setScanLabel('');
          if (!ticket) {
            throw Error('No QR code scanned. Move closer in good light, or choose a screenshot from your gallery.');
          }
        } else if (inputMode === 'gallery' && !ticket) {
          setScanLabel('Opening gallery…');
          coordinator.qrPickerReturn = {until: Date.now() + 120000};
          ticket = await native('pickQr', {});
          coordinator.qrPickerReturn = null;
          if (active.current !== pair) {
            return;
          }
          setScanLabel('');
          if (!ticket) {
            throw Error('No Seyru QR code found in that image.');
          }
        }
        await pair.start(ticket);
      }
      if (pair !== active.current) {
        return;
      }
      setNow(Date.now());
      setView(pair.view);
      setScanLabel('');
      setBusy(false);
      if (pair.view.step === 'complete') {
        active.current = null;
        await done.current().catch(() => setNotice('Contact added. Open your inbox to chat.'));
      }
    } catch (error) {
      coordinator.qrPickerReturn = null;
      if (pair === active.current) {
        const message = error instanceof Error ? error.message : '';
        if (/\(503\)/.test(message)) {
          reset('Server is temporarily unavailable. Wait a moment and try again.');
        } else if (/\(404\)|\(410\)/.test(message)) {
          reset('Seyru ID not found or expired. Ask your contact for a fresh 30-minute code.');
        } else if (/\(409\)/.test(message)) {
          reset('That code was already used. Ask your contact for a new code.');
        } else if (/\(429\)/.test(message)) {
          reset('Too many attempts. Wait 30 seconds and try again.');
        } else if (/PAIR_FAILED|Could not verify this invitation/i.test(message)) {
          reset('Code rejected. Make sure both sides are using the mobile app (not web) and the same privacy mode.');
        } else {
          reset(
            /^(Device verification|Allow camera|No QR|No Seyru|Choose the same|Invalid or expired|Enter a |Seyru ID)/.test(message)
              ? message
              : 'Could not connect. Check internet on both phones and try a fresh code.',
          );
        }
      }
    }
  }, [coordinator, generation, idInput, mode, reset]);

  // Seamlessly claim a QR code decoded from the OS gallery picker if the app paused while picking.
  useEffect(() => {
    if (claimedRef.current || !seyruBridge.isAvailable) {
      return;
    }
    claimedRef.current = true;
    void seyruBridge.pairDevice('claimQr', '{}', generation).then((ticket) => {
      if (ticket && ticket.startsWith('SEYRU2.')) {
        void startWith('gallery', ticket);
      }
    }).catch(() => undefined);
  }, [generation, startWith]);

  const shareText = (message: string) => {
    void Share.share({message}).catch(() => undefined);
  };

  return (
    <ScreenShell title="Add a contact" softNotice={noFaceWarning} onBack={onBack} onLockNow={onLockNow}>
      <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        {seyruBridge.pairLab && <Text style={styles.accent}>USB test build · local relay only</Text>}
        {!!notice && <Banner message={notice} tone="info" onDismiss={() => setNotice('')} />}
        {view.step === 'start' && !busy && (
          <View style={styles.card}>
            <Text style={styles.heading}>Quick add</Text>
            <Text style={styles.body}>
              One step — no extra approvals. Codes stay valid for 30 minutes.
            </Text>
            <Button
              testID="pairing-show-id-btn"
              title="Show my ID & QR code"
              variant="primary"
              onPress={() => void startWith('show_id')}
            />
            <View style={styles.row}>
              <View style={styles.half}>
                <Button
                  testID="pairing-scan-camera-btn"
                  title="Scan QR"
                  variant="secondary"
                  onPress={() => void startWith('camera')}
                />
              </View>
              <View style={styles.half}>
                <Button
                  testID="pairing-scan-gallery-btn"
                  title="QR photo"
                  variant="secondary"
                  onPress={() => void startWith('gallery')}
                />
              </View>
            </View>
            <View style={styles.idForm}>
              <Text style={styles.note}>Or paste their Seyru ID or invite message:</Text>
              <TextInput
                testID="pairing-id-input"
                style={styles.input}
                accessibilityLabel="Seyru ID or invite link"
                autoCapitalize="characters"
                autoCorrect={false}
                autoComplete="off"
                value={idInput}
                placeholderTextColor={tokens.colors.muted}
                placeholder="SRY-XXXXX-XXXXX"
                onChangeText={setIdInput}
              />
              <Button
                testID="pairing-id-submit-btn"
                title="Add contact"
                variant="primary"
                disabled={!idInput.trim()}
                onPress={() => void startWith('enter_id')}
              />
            </View>
            <Text style={styles.note}>
              Privacy mode: {mode}. Both phones should use the same mode.
            </Text>
          </View>
        )}
        {view.step === 'start' && busy && (
          <View style={styles.card}>
            <Text style={styles.body}>{scanLabel || 'Connecting…'}</Text>
          </View>
        )}
        {view.step === 'waiting' && (
          <View style={styles.waitingCard}>
            <Text style={styles.heading}>Share your ID or QR</Text>
            {view.shortCode ? (
              <View style={styles.shortCodeBox}>
                <Text style={styles.shortCodeLabel}>SEYRU ID · 30 MIN · ONE STEP</Text>
                <Text selectable style={styles.shortCodeValue}>{view.shortCode}</Text>
                <Button
                  testID="pairing-share-id-btn"
                  compact
                  variant="primary"
                  title="Share ID"
                  onPress={() => shareText(`Add me on Seyru (valid 30 min): ${view.shortCode}`)}
                />
              </View>
            ) : null}
            <View style={styles.frame}>
              <Image
                accessibilityLabel="Temporary contact QR code"
                style={styles.qr}
                source={{uri: 'data:image/png;base64,' + view.qr}}
                resizeMode="contain"
              />
            </View>
            <Button
              testID="pairing-share-link-btn"
              compact
              variant="secondary"
              title="Share full invite link"
              onPress={() => shareText(`Add me on Seyru (valid 30 min):\n${view.ticket}`)}
            />
            <Text style={styles.note}>
              As soon as your friend enters this ID or scans the QR, the chat opens automatically on both phones.
            </Text>
          </View>
        )}
        {view.step === 'approved' && (
          <View style={styles.card}>
            <Text style={styles.heading}>Finishing connection…</Text>
            <Text style={styles.body}>Just a second while both phones save the chat.</Text>
          </View>
        )}
        {view.step === 'complete' && <Text style={styles.heading}>Contact added!</Text>}
        {'until' in view && (
          <Text style={styles.note}>Valid for {formatCountdown(view.until - now)}</Text>
        )}
        {(busy || view.step !== 'start') && view.step !== 'complete' && (
          <Button variant="secondary" title="Cancel" onPress={() => reset()} />
        )}
      </ScrollView>
    </ScreenShell>
  );
}

const c = tokens.colors;
const styles = StyleSheet.create({
  scroll: {padding: 22, gap: 16},
  card: {backgroundColor: c.surface, borderRadius: tokens.radius.panel, padding: 18, gap: 12},
  waitingCard: {gap: 14},
  row: {flexDirection: 'row', gap: 10},
  half: {flex: 1},
  idForm: {gap: 10, paddingTop: 10, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.raised},
  shortCodeBox: {
    backgroundColor: c.mintSubtle,
    borderColor: c.mintBorder,
    borderWidth: 1,
    borderRadius: tokens.radius.panel,
    padding: 16,
    alignItems: 'center',
    gap: 10,
  },
  shortCodeLabel: {fontSize: 11, fontWeight: '700', letterSpacing: 1.2, color: c.mint},
  shortCodeValue: {fontSize: 26, fontWeight: '700', letterSpacing: 2, color: c.text},
  heading: {fontSize: 24, fontWeight: '700', color: c.text},
  body: {fontSize: 16, lineHeight: 24, color: c.text},
  note: {fontSize: 14, lineHeight: 21, color: c.muted},
  accent: {color: c.mint, fontWeight: '600'},
  frame: {backgroundColor: '#fff', padding: 14, borderRadius: 18, alignSelf: 'center', width: '96%', maxWidth: 340},
  qr: {width: '100%', aspectRatio: 1},
  input: {backgroundColor: c.ink, borderWidth: 1, borderColor: c.raised, borderRadius: 12, padding: 14, color: c.text, fontSize: 17},
});
