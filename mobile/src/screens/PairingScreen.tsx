import React, {useCallback, useEffect, useRef, useState} from 'react';
import {Image, ScrollView, Share, StyleSheet, Text, TextInput, View} from 'react-native';
import {Banner} from '../components/Banner';
import {Button} from '../components/Button';
import {ScreenShell} from '../components/ScreenShell';
import {tokens} from '../theme/tokens';
import {extractInviteInput, isShortSeyruId, normalizeSeyruId, Pairing} from '../api/pairing';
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

type MyHandle = { code: string; qrPayload: string; qrBase64: string };

export function PairingScreen({generation, mode, noFaceWarning, coordinator, onBack, onDone, onLockNow}: Props) {
  const claimedRef = useRef(false);
  const mountedRef = useRef(true);
  const [myHandle, setMyHandle] = useState<MyHandle | null>(null);
  const [handleLoading, setHandleLoading] = useState(true);
  const [idInput, setIdInput] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [statusText, setStatusText] = useState('');
  const done = useRef(onDone);
  done.current = onDone;

  const loadMyHandle = useCallback(async () => {
    if (!seyruBridge.isAvailable || !coordinator.ensurePermanentHandle) {
      setHandleLoading(false);
      return;
    }
    setHandleLoading(true);
    try {
      const h = await coordinator.ensurePermanentHandle(mode, generation);
      if (mountedRef.current) {
        setMyHandle(h);
      }
    } catch {
      if (mountedRef.current) {
        setNotice('Could not load your Seyru ID yet. Check your internet connection.');
      }
    } finally {
      if (mountedRef.current) {
        setHandleLoading(false);
      }
    }
  }, [coordinator, generation, mode]);

  useEffect(() => {
    mountedRef.current = true;
    void loadMyHandle();
    return () => {
      mountedRef.current = false;
      void seyruBridge.pairDevice('stop', '{}', generation).catch(() => undefined);
    };
  }, [generation, loadMyHandle]);

  const addByText = useCallback(async (rawText: string) => {
    const cleaned = extractInviteInput(rawText);
    if (!cleaned) {
      setNotice('Enter a Seyru ID (like SRY-7K4M9-P2X8Q) or scan a QR code.');
      return;
    }
    setBusy(true);
    setNotice('');
    setStatusText('Adding contact…');
    try {
      // Handle permanent Seyru QR (SEYRU3.SRY-XXXXX-XXXXX) or short ID across ALL platforms!
      const withoutPrefix = cleaned.startsWith('SEYRU3.') ? cleaned.slice(7) : cleaned;
      if (isShortSeyruId(withoutPrefix)) {
        const normalized = normalizeSeyruId(withoutPrefix);
        if (myHandle && normalized === myHandle.code) {
          throw Error('That is your own Seyru ID.');
        }
        await coordinator.addContactByPermanentId(normalized, mode, generation);
        await done.current();
        return;
      }
      // Backward compatibility for legacy SEYRU2. one-time invite links
      if (cleaned.startsWith('SEYRU2.')) {
        const native = (op: string, data: Record<string, unknown>) =>
          seyruBridge.pairDevice(op, JSON.stringify(data), generation);
        const pair = new Pairing(
          coordinator.gateway,
          native,
          () => coordinator.issuePairRoute(mode, generation),
          mode,
          {autoConfirm: true, defaultAlias: 'New contact'},
        );
        await pair.start(cleaned);
        for (let i = 0; i < 6; i++) {
          if (pair.view.step === 'complete') {
            break;
          }
          await new Promise<void>((r) => setTimeout(r, 1000));
          await pair.poll().catch(() => undefined);
        }
        if (pair.view.step === 'complete') {
          await done.current();
          return;
        }
        throw Error('Invite pending on the other device. Ask for their permanent Seyru ID instead.');
      }
      throw Error('Enter a valid Seyru ID (like SRY-7K4M9-P2X8Q).');
    } catch (error) {
      const msg = error instanceof Error ? error.message : '';
      if (/\(404\)/.test(msg)) {
        setNotice('Seyru ID not found. Double-check the ID and try again.');
      } else if (/\(429\)/.test(msg)) {
        setNotice('Too many attempts. Wait a few seconds and try again.');
      } else if (/\(503\)/.test(msg)) {
        setNotice('Server is restarting. Try again in a moment.');
      } else {
        setNotice(msg || 'Could not add contact. Check internet and try again.');
      }
    } finally {
      if (mountedRef.current) {
        setBusy(false);
        setStatusText('');
      }
    }
  }, [coordinator, generation, mode, myHandle]);

  const scanCamera = useCallback(async () => {
    setBusy(true);
    setNotice('');
    setStatusText('Opening camera…');
    try {
      coordinator.qrPickerReturn = {until: Date.now() + 120000};
      const allowed = await seyruBridge.requestMediaPermission('camera');
      if (!allowed) {
        coordinator.qrPickerReturn = null;
        setNotice('Allow camera access in Settings, or choose a QR photo.');
        return;
      }
      const scanned = await seyruBridge.pairDevice('scan', '{}', generation);
      coordinator.qrPickerReturn = null;
      if (!scanned) {
        setNotice('No QR code scanned. Move closer in good light, or pick a QR photo.');
        return;
      }
      await addByText(scanned);
    } catch {
      coordinator.qrPickerReturn = null;
      setNotice('Could not open camera. Use QR photo or enter the Seyru ID.');
    } finally {
      if (mountedRef.current) {
        setBusy(false);
        setStatusText('');
      }
    }
  }, [addByText, coordinator, generation]);

  const pickGallery = useCallback(async () => {
    setBusy(true);
    setNotice('');
    setStatusText('Opening gallery…');
    try {
      coordinator.qrPickerReturn = {until: Date.now() + 120000};
      const decoded = await seyruBridge.pairDevice('pickQr', '{}', generation);
      coordinator.qrPickerReturn = null;
      if (!decoded) {
        setNotice('No Seyru QR code found in that image.');
        return;
      }
      await addByText(decoded);
    } catch {
      coordinator.qrPickerReturn = null;
      setNotice('Could not read QR image. Try entering the Seyru ID.');
    } finally {
      if (mountedRef.current) {
        setBusy(false);
        setStatusText('');
      }
    }
  }, [addByText, coordinator, generation]);

  // Seamlessly claim a QR decoded from the OS gallery picker if app resumed after picking.
  useEffect(() => {
    if (claimedRef.current || !seyruBridge.isAvailable) {
      return;
    }
    claimedRef.current = true;
    void seyruBridge.pairDevice('claimQr', '{}', generation).then((ticket) => {
      if (ticket && (ticket.startsWith('SEYRU3.') || ticket.startsWith('SEYRU2.'))) {
        void addByText(ticket);
      }
    }).catch(() => undefined);
  }, [addByText, generation]);

  const shareId = () => {
    if (!myHandle) {
      return;
    }
    void Share.share({
      message: `Add me on Seyru (works on Android, iPhone & web): ${myHandle.code}`,
    }).catch(() => undefined);
  };

  return (
    <ScreenShell title="Add a contact" softNotice={noFaceWarning} onBack={onBack} onLockNow={onLockNow}>
      <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        {!!notice && <Banner message={notice} tone="info" onDismiss={() => setNotice('')} />}

        <View style={styles.card}>
          <Text style={styles.heading}>Your permanent Seyru ID</Text>
          <Text style={styles.note}>
            Never expires. Works across Android, iPhone & web. Deleted only if you erase your identity.
          </Text>
          {handleLoading ? (
            <Text style={styles.body}>Loading your ID…</Text>
          ) : myHandle ? (
            <>
              <View style={styles.shortCodeBox}>
                <Text selectable style={styles.shortCodeValue}>{myHandle.code}</Text>
                <Button
                  testID="pairing-share-id-btn"
                  compact
                  variant="primary"
                  title="Share my ID"
                  onPress={shareId}
                />
              </View>
              {myHandle.qrBase64 ? (
                <View style={styles.frame}>
                  <Image
                    accessibilityLabel="Permanent contact QR code"
                    style={styles.qr}
                    source={{uri: 'data:image/png;base64,' + myHandle.qrBase64}}
                    resizeMode="contain"
                  />
                </View>
              ) : null}
            </>
          ) : (
            <Button title="Retry loading my ID" variant="secondary" onPress={() => void loadMyHandle()} />
          )}
        </View>

        <View style={styles.card}>
          <Text style={styles.heading}>Add someone</Text>
          <View style={styles.row}>
            <View style={styles.half}>
              <Button
                testID="pairing-scan-camera-btn"
                title="Scan QR"
                variant="secondary"
                disabled={busy}
                onPress={() => void scanCamera()}
              />
            </View>
            <View style={styles.half}>
              <Button
                testID="pairing-scan-gallery-btn"
                title="QR photo"
                variant="secondary"
                disabled={busy}
                onPress={() => void pickGallery()}
              />
            </View>
          </View>
          <TextInput
            testID="pairing-id-input"
            style={styles.input}
            accessibilityLabel="Seyru ID"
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
            title={busy ? (statusText || 'Adding…') : 'Add contact'}
            variant="primary"
            disabled={busy || !idInput.trim()}
            onPress={() => void addByText(idInput)}
          />
        </View>
      </ScrollView>
    </ScreenShell>
  );
}

const c = tokens.colors;
const styles = StyleSheet.create({
  scroll: {padding: 20, gap: 16},
  card: {backgroundColor: c.surface, borderRadius: tokens.radius.panel, padding: 18, gap: 12},
  row: {flexDirection: 'row', gap: 10},
  half: {flex: 1},
  shortCodeBox: {
    backgroundColor: c.mintSubtle,
    borderColor: c.mintBorder,
    borderWidth: 1,
    borderRadius: tokens.radius.panel,
    padding: 16,
    alignItems: 'center',
    gap: 10,
  },
  shortCodeValue: {fontSize: 26, fontWeight: '700', letterSpacing: 2, color: c.text},
  heading: {fontSize: 20, fontWeight: '700', color: c.text},
  body: {fontSize: 16, lineHeight: 24, color: c.text},
  note: {fontSize: 13, lineHeight: 20, color: c.muted},
  frame: {backgroundColor: '#fff', padding: 12, borderRadius: 16, alignSelf: 'center', width: '76%', maxWidth: 240},
  qr: {width: '100%', aspectRatio: 1},
  input: {backgroundColor: c.ink, borderWidth: 1, borderColor: c.raised, borderRadius: 12, padding: 14, color: c.text, fontSize: 17},
});
