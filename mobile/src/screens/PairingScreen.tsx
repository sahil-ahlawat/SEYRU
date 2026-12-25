import React, {useCallback, useEffect, useRef, useState} from 'react';
import {Image, ScrollView, Share, StyleSheet, Text, TextInput, View} from 'react-native';
import {Banner} from '../components/Banner';
import {Button} from '../components/Button';
import {ScreenShell} from '../components/ScreenShell';
import {tokens} from '../theme/tokens';
import {isShortSeyruId, Pairing, type PairView} from '../api/pairing';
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

type PairInputMode = 'show' | 'show_id' | 'camera' | 'gallery' | 'enter_id';

export function PairingScreen({generation, mode, noFaceWarning, coordinator, onBack, onDone, onLockNow}: Props) {
  const active = useRef<Pairing | null>(null);
  const claimedRef = useRef(false);
  const [view, setView] = useState<PairView>({step: 'start'});
  const [alias, setAlias] = useState('');
  const [idInput, setIdInput] = useState('');
  const [showIdForm, setShowIdForm] = useState(false);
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
    setAlias('');
    setNotice(label);
    setScanLabel('');
    setBusy(false);
  }, [stop]);

  const update = useCallback(async (pair: Pairing, name?: string) => {
    try {
      await pair.poll(name);
      if (active.current !== pair) {
        return;
      }
      setView(pair.view);
      if (pair.view.step === 'complete') {
        active.current = null;
        await done.current().catch(() => setNotice('Contact saved. Unlock again to refresh your inbox.'));
      }
    } catch {
      if (active.current === pair) {
        reset('Pairing ended. Check your connection and try a new code.');
      }
    } finally {
      if (active.current === pair && name !== undefined) {
        setBusy(false);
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
        reset('Code expired. Start again.');
      } else if (pair.view.step !== 'compare') {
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
      setNotice(
        'Pairing is not yet enabled on the server (seyruu-api.varjiis.com is running in health_only mode). ' +
        'Set SEYRU_ATTESTATION_MODE=dev_isolated for testing or enforced with Play Integrity for production.',
      );
      return;
    }
    const native = (op: string, data: Record<string, unknown>) =>
      seyruBridge.pairDevice(op, JSON.stringify(data), generation);
    const pair = new Pairing(coordinator.gateway, native, () => coordinator.issuePairRoute(mode, generation), mode);
    active.current = pair;
    setBusy(true);
    setNotice('');
    try {
      if (inputMode === 'show_id') {
        setScanLabel('Creating your 5-minute Seyru ID…');
        await pair.startWithNewShortId();
      } else if (inputMode === 'enter_id') {
        const trimmed = (payloadText ?? idInput).trim();
        if (!trimmed) {
          throw Error('Enter a Seyru ID (e.g., SRY-7K4M9-P2X8Q) or paste a SEYRU2 invite link.');
        }
        setScanLabel('Verifying invite…');
        if (isShortSeyruId(trimmed)) {
          await pair.redeemShortId(trimmed);
        } else {
          await pair.start(trimmed);
        }
      } else {
        let ticket: string | undefined = payloadText;
        if (inputMode === 'camera' && !ticket) {
          if (!(await seyruBridge.requestMediaPermission('camera'))) {
            throw Error('Allow camera access in Settings to scan a code, or choose a QR image from your gallery.');
          }
          if (active.current !== pair) {
            return;
          }
          setScanLabel('Opening camera…');
          coordinator.qrPickerReturn = {until: Date.now() + 120000};
          ticket = await native('scan', {});
          coordinator.qrPickerReturn = null;
          if (active.current !== pair) {
            return;
          }
          setScanLabel('');
          if (!ticket) {
            throw Error('No valid Seyru QR code found. Move closer, ensure good lighting, or pick a screenshot from your gallery.');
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
            throw Error('No valid Seyru QR code found in that image. Ask your contact to share a clear screenshot of their code.');
          }
        }
        await pair.start(ticket);
      }
      if (pair === active.current) {
        setNow(Date.now());
        setView(pair.view);
        setShowIdForm(false);
        setScanLabel('');
        setBusy(false);
      }
    } catch (error) {
      coordinator.qrPickerReturn = null;
      if (pair === active.current) {
        const message = error instanceof Error ? error.message : '';
        if (/\(503\)/.test(message)) {
          reset(
            'Server pairing is paused (HTTP 503: health_only mode). ' +
            'Run scripts/oci/enable-pairing.sh on seyruu-api.varjiis.com (or enable SEYRU_ATTESTATION_MODE=dev_isolated / enforced) and retry.',
          );
        } else if (/\(404\)|\(410\)/.test(message)) {
          reset('Seyru ID not found or expired. Ask your contact for a fresh 5-minute code.');
        } else if (/\(429\)/.test(message)) {
          reset('Too many attempts. Wait 30 seconds before trying another Seyru ID.');
        } else if (/\(401\)|\(403\)/.test(message)) {
          reset('Server rejected device verification (HTTP 401/403). Check Play Integrity / App Attest configuration.');
        } else {
          reset(
            /^(Device verification|Allow camera|No valid|Choose the same|Invalid or expired|Enter a |Seyru ID)/.test(message)
              ? message
              : 'Could not connect. Check both phones and try a fresh code.',
          );
        }
      }
    }
  }, [coordinator, generation, idInput, mode, reset]);

  // Seamlessly claim a QR code decoded from the OS gallery picker if the app locked while picking.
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
    void Share.share({ message }).catch(() => undefined);
  };

  return (
    <ScreenShell title="Add a contact" softNotice={noFaceWarning} onBack={onBack} onLockNow={onLockNow}>
      <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        {seyruBridge.pairLab && <Text style={styles.accent}>USB test build · local relay only</Text>}
        {!!notice && <Banner message={notice} tone="info" onDismiss={() => setNotice('')} />}
        {view.step === 'start' && !busy && (
          <View style={styles.card}>
            <Text style={styles.heading}>Pair securely</Text>
            <Text style={styles.body}>
              Use {mode} mode on both phones. Connect in person by QR, pick a QR screenshot, or share a one-time 5-minute Seyru ID.
            </Text>
            <Button
              testID="pairing-show-qr-btn"
              title="Show my QR code"
              variant="primary"
              onPress={() => void startWith('show')}
            />
            <Button
              testID="pairing-show-id-btn"
              title="Share my Seyru ID"
              variant="secondary"
              onPress={() => void startWith('show_id')}
            />
            <Button
              testID="pairing-scan-camera-btn"
              title="Scan a QR code"
              variant="secondary"
              onPress={() => void startWith('camera')}
            />
            <Button
              testID="pairing-scan-gallery-btn"
              title="Choose QR from gallery"
              variant="secondary"
              onPress={() => void startWith('gallery')}
            />
            <Button
              testID="pairing-enter-id-toggle"
              title={showIdForm ? 'Hide Seyru ID input' : 'Add by Seyru ID'}
              variant="ghost"
              onPress={() => setShowIdForm((v) => !v)}
            />
            {showIdForm ? (
              <View style={styles.idForm}>
                <Text style={styles.note}>
                  Enter a one-time Seyru ID (like SRY-7K4M9-P2X8Q) or paste a full SEYRU2 invite link.
                </Text>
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
                  title="Connect with ID"
                  variant="primary"
                  disabled={!idInput.trim()}
                  onPress={() => void startWith('enter_id')}
                />
              </View>
            ) : null}
            <Text style={styles.note}>
              No phone number or directory is used. Both phones always verify a matching safety code before saving a contact.
            </Text>
          </View>
        )}
        {view.step === 'start' && busy && (
          <Text style={styles.body}>{scanLabel || 'Connecting…'}</Text>
        )}
        {view.step === 'waiting' && (
          <View style={styles.waitingCard}>
            <Text style={styles.heading}>
              {view.shortCode ? 'Share this one-time ID' : 'Scan on the other phone'}
            </Text>
            {view.shortCode ? (
              <View style={styles.shortCodeBox}>
                <Text style={styles.shortCodeLabel}>SEYRU ID · SINGLE USE</Text>
                <Text selectable style={styles.shortCodeValue}>{view.shortCode}</Text>
                <Button
                  testID="pairing-share-id-btn"
                  compact
                  variant="primary"
                  title="Share Seyru ID"
                  onPress={() => shareText(`Add me on Seyru (one-time code, expires in 5 min): ${view.shortCode}`)}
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
              onPress={() => shareText(`Add me on Seyru (expires in 5 min):\n${view.ticket}`)}
            />
          </View>
        )}
        {view.step === 'compare' && (
          <>
            <Text style={styles.heading}>Do the codes match?</Text>
            <Text style={styles.body}>Check every group on both phones. If any differ, cancel.</Text>
            <Text style={styles.code}>{view.code}</Text>
            <TextInput
              style={styles.input}
              accessibilityLabel="Contact name"
              maxLength={48}
              value={alias}
              autoCorrect={false}
              placeholderTextColor={tokens.colors.muted}
              placeholder="Name on this phone"
              onChangeText={setAlias}
            />
            <Button
              title="Codes match"
              variant="primary"
              disabled={busy || !alias.trim()}
              onPress={() => {
                if (active.current) {
                  setBusy(true);
                  void update(active.current, alias);
                }
              }}
            />
          </>
        )}
        {view.step === 'approved' && <Text style={styles.heading}>Waiting for their approval…</Text>}
        {view.step === 'complete' && <Text style={styles.heading}>Contact added</Text>}
        {'until' in view && (
          <Text style={styles.note}>Expires in {Math.max(0, Math.ceil((view.until - now) / 1000))} seconds</Text>
        )}
        {(busy || view.step !== 'start') && view.step !== 'complete' && (
          <Button variant="secondary" title="Cancel pairing" onPress={() => reset()} />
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
  idForm: {gap: 10, paddingTop: 4, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.raised},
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
  code: {fontSize: 22, letterSpacing: 1, lineHeight: 34, textAlign: 'center', color: c.mint},
  frame: {backgroundColor: '#fff', padding: 14, borderRadius: 18, alignSelf: 'center', width: '96%', maxWidth: 340},
  qr: {width: '100%', aspectRatio: 1},
  input: {backgroundColor: c.ink, borderWidth: 1, borderColor: c.raised, borderRadius: 12, padding: 14, color: c.text, fontSize: 17},
});
