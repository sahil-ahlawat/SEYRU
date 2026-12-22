import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, NativeModules, StyleSheet, Text, TextInput, View } from 'react-native';
import { validateApiRequestUrl } from '../api/endpointPolicy';
import type { SeyruNativeModuleSpec } from '../native/SeyruSecurityBridge';
import { Button } from '../components/Button';
import type { OpaqueMessageHandle } from '../native/types';

interface Props {
  generation: number;
  messages: OpaqueMessageHandle[];
  draft: string;
  onDraft: (text: string) => void;
}
interface Link {
  ws: WebSocket;
  queue: Promise<void>;
  approved: boolean;
  seq: number;
  rx: number;
  beat?: ReturnType<typeof setInterval>;
  expiry?: ReturnType<typeof setTimeout>;
}

export function BrowserLink({ generation, messages, draft, onDraft }: Props): React.JSX.Element {
  const [phase, setPhase] = useState<'idle'|'entry'|'waiting'|'confirm'|'linked'>('idle');
  const [value, setValue] = useState('');
  const [code, setCode] = useState('');
  const [proposal, setProposal] = useState('');
  const current = useRef<Link | null>(null);
  const run = useCallback((op: Parameters<SeyruNativeModuleSpec['webCompanion']>[0], payload = ''): Promise<string> =>
    (NativeModules.SeyruSecurityModule as SeyruNativeModuleSpec).webCompanion(op, payload, generation), [generation]);

  const close = useCallback((link: Link | null) => {
    if (link !== current.current) { return; }
    current.current = null;
    if (link) {
      if (link.beat !== undefined) { clearInterval(link.beat); }
      if (link.expiry !== undefined) { clearTimeout(link.expiry); }
      link.ws.close();
      void run('clear').catch(() => undefined);
    }
    setPhase('idle');
    setValue('');
    setCode('');
    setProposal('');
  }, [run]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', state => {
      if (state !== 'active') { close(current.current); }
    });
    return () => { sub.remove(); close(current.current); };
  }, [close]);

  const send = useCallback((link: Link, data: object) => {
    link.queue = link.queue.then(async () => {
      if (link !== current.current || !link.approved) { return; }
      const packet = await run('seal', JSON.stringify({ ...data, seq: ++link.seq }));
      if (current.current === link) { link.ws.send(packet); }
    }).catch(() => close(link));
  }, [close, run]);

  useEffect(() => {
    const link = current.current;
    if (phase !== 'linked' || !link?.approved) { return; }
    const rows = messages.filter(m => m.kind === 'text' && !m.consumed &&
      Date.parse(m.expiresAtUtc) > Date.now() && m.ephemeralViewLabel).slice(-10)
      .map(m => ({ out: m.direction === 'out', text: m.ephemeralViewLabel?.slice(0, 160) }));
    send(link, { type: 'view', rows });
    const expiry = messages.filter(m => m.kind === 'text').map(m => Date.parse(m.expiresAtUtc) - Date.now()).filter(n => n > 0);
    if (!expiry.length) { return; }
    const timer = setTimeout(() => close(link), Math.min(900000, ...expiry));
    return () => clearTimeout(timer);
  }, [phase, messages, close, send]);

  function connect() {
    const token = value.trim();
    if (!/^[a-f0-9]{32}\.[A-Za-z0-9_-]{87}$/.test(token) || current.current) { return; }
    setValue('');
    setPhase('waiting');
    const ws = new WebSocket(validateApiRequestUrl('wss://seyruu-api.varjiis.com', '/v1/web-link'));
    const link: Link = { ws, seq: 0, rx: 0, approved: false, queue: Promise.resolve() };
    current.current = link;
    link.expiry = setTimeout(() => close(link), 90000);
    ws.onclose = ws.onerror = () => close(link);
    ws.onopen = () => {
      if (current.current !== link) { return; }
      ws.send(token.slice(0, 32));
      link.beat = setInterval(() => { if (ws.readyState === 1) { ws.send('ping'); } }, 20000);
      void run('begin', token).then(result => {
        if (current.current !== link) { return; }
        const [key, check] = result.split('.');
        if (!key || !check) { throw new Error(); }
        ws.send('key.' + key);
        setCode(check);
        setPhase('confirm');
      }).catch(() => close(link));
    };
    ws.onmessage = event => {
      if (!link.approved || typeof event.data !== 'string') { return close(link); }
      const packet: string = event.data;
      link.queue = link.queue.then(async () => {
        if (link !== current.current) { return; }
        const msg = JSON.parse(await run('open', packet));
        if (link !== current.current) { return; }
        if (msg.seq !== ++link.rx || typeof msg.text !== 'string' || !msg.text.trim() || msg.text.length > 1800) { throw new Error(); }
        setProposal(msg.text);
      }).catch(() => close(link));
    };
  }

  if (phase === 'idle') { return <Button compact variant="ghost" title="Link browser" onPress={() => setPhase('entry')} />; }
  return <View>
    {phase === 'entry' && <>
      <Text style={styles.text}>Scan the code at seyru.varjiis.com with your phone camera. Paste the copied code here.</Text>
      <TextInput value={value} onChangeText={setValue} secureTextEntry autoCorrect={false} autoCapitalize="none" placeholder="Link code" style={styles.input} />
      <Button compact title="Compare codes" disabled={!/^[a-f0-9]{32}\.[A-Za-z0-9_-]{87}$/.test(value.trim())} onPress={connect} />
    </>}
    {phase === 'waiting' && <Text style={styles.text}>Connecting…</Text>}
    {phase === 'confirm' && <>
      <Text style={styles.text}>Check {code} on your own browser. Approval shares up to 10 recent text previews and updates for this chat. Screenshots are possible. Leave the chat to unlink.</Text>
      <Button compact title="Codes match · Approve" onPress={() => {
        const link = current.current;
        if (!link || link.ws.readyState !== 1) { return; }
        if (link.expiry !== undefined) { clearTimeout(link.expiry); }
        link.approved = true;
        setPhase('linked');
      }} />
    </>}
    {phase === 'linked' && <Text style={styles.linked}>Browser linked · {proposal ? 'Draft received' : 'Text previews only'}</Text>}
    {!!proposal && <Button compact title={draft ? 'Replace draft with browser text' : 'Review browser draft'} onPress={() => {
      onDraft(proposal);
      setProposal('');
      if (current.current) { send(current.current, { type: 'draftAck' }); }
    }} />}
    <Button compact variant="ghost" title={phase === 'linked' ? 'Unlink browser' : 'Cancel link'} onPress={() => close(current.current)} />
  </View>;
}

const styles = StyleSheet.create({
  text: { color: '#F3FAF7' },
  linked: { color: '#A6F2CE' },
  input: { color: '#F3FAF7', minHeight: 48 },
});
