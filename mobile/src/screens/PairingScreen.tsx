import React, {useCallback, useEffect, useRef, useState} from 'react';
import {Image, ScrollView, StyleSheet, Text, TextInput, View} from 'react-native';
import {Banner} from '../components/Banner';
import {Button} from '../components/Button';
import {ScreenShell} from '../components/ScreenShell';
import {tokens} from '../theme/tokens';
import {Pairing, type PairView} from '../api/pairing';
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

export function PairingScreen({generation,mode,noFaceWarning,coordinator,onBack,onDone,onLockNow}:Props) {
  const active = useRef<Pairing|null>(null);
  const [view,setView] = useState<PairView>({step:'start'});
  const [alias,setAlias] = useState('');
  const [notice,setNotice] = useState('');
  const [busy,setBusy] = useState(false);
  const [scan,setScan] = useState(false);
  const [now,setNow] = useState(Date.now());
  const done = useRef(onDone);
  done.current = onDone;

  const stop = useCallback(() => {
    active.current?.stop();
    active.current = null;
    void seyruBridge.pairDevice('stop','{}',generation).catch(() => undefined);
  }, [generation]);
  const reset = useCallback((label = '') => {
    stop();
    setView({step:'start'});
    setAlias('');
    setNotice(label);
    setScan(false);
    setBusy(false);
  }, [stop]);
  const update = useCallback(async (pair:Pairing, name?:string) => {
    try {
      await pair.poll(name);
      if (active.current !== pair) return;
      setView(pair.view);
      if (pair.view.step === 'complete') {
        active.current = null;
        await done.current().catch(() => setNotice('Contact saved. Unlock again to refresh your inbox.'));
      }
    } catch {
      if (active.current === pair) reset('Pairing ended. Check your connection and try a new code.');
    } finally {
      if (active.current === pair && name !== undefined) setBusy(false);
    }
  }, [reset]);
  useEffect(() => {
    const timer = setInterval(() => {
      const pair = active.current;
      const time = Date.now();
      if (!pair || !('until' in pair.view)) return;
      setNow(time);
      if (time >= pair.view.until) reset('Code expired. Start again.');
      else if (pair.view.step !== 'compare') void update(pair);
    }, 1500);
    return () => { clearInterval(timer); stop(); };
  }, [mode,reset,stop,update]);

  async function begin(read:boolean) {
    if (active.current) return;
    if (!coordinator.canPair) {
      setNotice('Live QR pairing is waiting on server device verification (seyruu-api.varjiis.com currently runs in health-only attestation mode). Enable Play Integrity / dev_isolated mode on the server to activate pairing.');
      return;
    }
    const native = (op:string,data:Record<string,unknown>) => seyruBridge.pairDevice(op,JSON.stringify(data),generation);
    const pair = new Pairing(coordinator.gateway,native,() => coordinator.issuePairRoute(mode,generation),mode);
    active.current = pair;
    setBusy(true);
    setNotice('');
    try {
      let ticket: string|undefined;
      if (read) {
        if (!(await seyruBridge.requestMediaPermission('camera'))) throw Error('Allow camera access in Settings to scan a code.');
        if (active.current !== pair) return;
        setScan(true);
        ticket = await native('scan',{});
        if (active.current !== pair) return;
        setScan(false);
        if (!ticket) throw Error('No code found. Move closer and try again.');
      }
      await pair.start(ticket);
      if (pair === active.current) { setNow(Date.now()); setView(pair.view); setBusy(false); }
    } catch (error) {
      if (pair === active.current) {
        const message = error instanceof Error ? error.message : '';
        if (/\(503\)/.test(message)) {
          reset('Server is still in health_only mode (HTTP 503). Enable dev_isolated on seyruu-api.varjiis.com and retry.');
        } else {
          reset(/^(Device verification|Allow camera|No code|Choose the same|Invalid or expired)/.test(message)
            ? message : 'Could not connect. Check both phones and try a fresh code.');
        }
      }
    }
  }

  return <ScreenShell title="Add a contact" softNotice={noFaceWarning} onBack={onBack} onLockNow={onLockNow}>
    <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
      {seyruBridge.pairLab && <Text style={styles.accent}>USB test build · local relay only</Text>}
      {!!notice && <Banner message={notice} tone="info" onDismiss={() => setNotice('')} />}
      {view.step === 'start' && !busy && <View style={styles.card}>
        <Text style={styles.heading}>Pair in person</Text>
        <Text style={styles.body}>Use {mode} mode on both phones. Show your QR code on one phone and scan it on the other.</Text>
        <Button title="Show my QR code" variant="primary" onPress={() => void begin(false)}/>
        <Button title="Scan a QR code" variant="secondary" onPress={() => void begin(true)}/>
        <Text style={styles.note}>Camera frames stay on this phone. Share your code only with the person you want to add.</Text>
      </View>}
      {view.step === 'start' && busy && <Text style={styles.body}>{scan
        ? 'Point the rear camera at their code. Scanning for 30 seconds…'
        : 'Connecting…'}</Text>}
      {view.step === 'waiting' && <>
        <Text style={styles.heading}>Scan on the other phone</Text>
        <View style={styles.frame}><Image accessibilityLabel="Temporary contact QR code" style={styles.qr}
          source={{uri:'data:image/png;base64,'+view.qr}} resizeMode="contain"/></View>
      </>}
      {view.step === 'compare' && <>
        <Text style={styles.heading}>Do the codes match?</Text>
        <Text style={styles.body}>Check every group on both phones. If any differ, cancel.</Text>
        <Text style={styles.code}>{view.code}</Text>
        <TextInput style={styles.input} accessibilityLabel="Contact name" maxLength={48} value={alias}
          autoCorrect={false} placeholderTextColor={tokens.colors.muted} placeholder="Name on this phone" onChangeText={setAlias}/>
        <Button title="Codes match" variant="primary" disabled={busy || !alias.trim()}
          onPress={() => { if (active.current) {setBusy(true); void update(active.current,alias);} }}/>
      </>}
      {view.step === 'approved' && <Text style={styles.heading}>Waiting for their approval…</Text>}
      {view.step === 'complete' && <Text style={styles.heading}>Contact added</Text>}
      {'until' in view && <Text style={styles.note}>Expires in {Math.max(0,Math.ceil((view.until-now)/1000))} seconds</Text>}
      {(busy || view.step !== 'start') && view.step !== 'complete' &&
        <Button variant="secondary" title="Cancel pairing" onPress={() => reset()}/>}
    </ScrollView>
  </ScreenShell>;
}

const c = tokens.colors;
const styles = StyleSheet.create({
  scroll:{padding:22,gap:16}, card:{backgroundColor:c.surface,borderRadius:tokens.radius.panel,padding:18,gap:14}, heading:{fontSize:24,fontWeight:'700',color:c.text},
  body:{fontSize:16,lineHeight:24,color:c.text}, note:{fontSize:14,lineHeight:21,color:c.muted},
  accent:{color:c.mint,fontWeight:'600'},code:{fontSize:22,letterSpacing:1,lineHeight:34,textAlign:'center',color:c.mint},
  frame:{backgroundColor:'#fff',padding:14,borderRadius:18,alignSelf:'center',width:'96%',maxWidth:340},
  qr:{width:'100%',aspectRatio:1},input:{backgroundColor:c.surface,borderRadius:12,padding:16,color:c.text,fontSize:17},
});
