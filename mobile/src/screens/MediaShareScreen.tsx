import React, { useEffect, useReducer, useRef, useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { SeyruSyncCoordinator } from '../api/syncCoordinator';
import { partBytes, type LiveMedia, type Transfer } from '../api/liveMedia';
import { tokens } from '../theme/tokens';

type Props = { coordinator: SeyruSyncCoordinator; route: string; generation: number; pick: number };
const photo = (a: Transfer) => ['jpg', 'jpeg', 'png'].includes(a.ext);
const label = (a: Transfer) => photo(a) ? 'Photo' : a.ext.toUpperCase();
const size = (bytes: number) => bytes < 1048576 ? Math.ceil(bytes / 1024) + ' KB' :
  (bytes / 1048576).toFixed(1) + ' MB';

function detail(a: Transfer) {
  if (a.busy) return (a.out ? 'Sending ' : 'Downloading ') +
    Math.min(99, Math.floor(a.next * partBytes * 100 / a.size)) + '%';
  switch (a.state) {
    case 'draft': return a.mode === 'maximum' ? 'Both of you must keep this chat open.' :
      'Stays on your phone until they download it. Keep Seyru open.';
    case 'sending': return 'Sending invitation…';
    case 'retry': return a.mode === 'maximum' ? 'Both of you need this chat open.' : 'Couldn’t confirm delivery.';
    case 'sent': return 'Waiting for download · Keep Seyru open';
    case 'received': return a.once ? 'Opens once for 10 seconds' : 'Downloaded';
    case 'delivered': return 'Downloaded by recipient';
    case 'pending': return a.ready > Date.now() ? 'Ready to download' : 'Waiting for sender to reconnect';
  }
}

export function MediaShareScreen({ coordinator, route, generation, pick }: Props): React.JSX.Element | null {
  const [session, setSession] = useState<LiveMedia | null>(null);
  const [notice, setNotice] = useState('');
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  const lastPick = useRef(0);
  const picking = useRef(false);
  useEffect(() => {
    let mounted = true;
    let current: LiveMedia | undefined;
    void coordinator.media(route, generation).then(async s => {
      if (!mounted) return;
      current = s;
      s.visible = true;
      s.changed = refresh;
      setSession(s);
      s.tick(Date.now());
      await s.claim();
    }).catch(() => {
      if (mounted && current) setNotice('Couldn’t open that file. Choose a smaller or supported file.');
    });
    return () => {
      mounted = false;
      if (current) {
        current.changed = () => undefined;
        current.visible = false;
        for (const a of current.items) {
          if (!a.out) { a.busy = false; a.ready = 0; a.probe = 0; }
          if (a.state === 'draft' || a.mode === 'maximum') void current.remove(a, false).catch(() => undefined);
        }
        if (current.mode === 'maximum') coordinator.forgetMedia(route);
      }
    };
  }, [coordinator, generation, route]);

  useEffect(() => {
    if (lastPick.current === pick) return;
    lastPick.current = pick;
    if (!session) {
      setNotice('A verified secure connection is needed. No file was sent.');
      return;
    }
    if (picking.current || session.items.some(a => a.state === 'draft')) return;
    setNotice('');
    picking.current = true;
    void session.pick().catch(() => {
      setNotice('Choose a JPG, PNG, MP4, MOV, M4A, MP3, PDF, DOCX, XLSX or PPTX up to ' +
        (session.mode === 'maximum' ? '2 MB.' : '8 MB.'));
    }).finally(() => { picking.current = false; });
  }, [pick, session]);

  if (!notice && !session?.items.length) return null;
  const run = (work: Promise<unknown>) => {
    setNotice('');
    void work.then(result => {
      if (result === 'saved') setNotice('Saved to Downloads.');
    }).catch(() => setNotice('File unavailable. Check your connection and try again.'));
  };
  return (
    <View>
      {notice ? <Pressable accessibilityRole="button" accessibilityLabel={notice + ' Dismiss'} onPress={() => setNotice('')}>
        <Text style={styles.note}>{notice}  ×</Text>
      </Pressable> : null}
      {session ? <ScrollView style={styles.panel} horizontal showsHorizontalScrollIndicator={false}>
        {session.items.slice().reverse().map(a => {
          const draft = a.state === 'draft';
          const canGet = a.state === 'pending' && !a.busy && a.ready > Date.now();
          const remaining = Math.max(1, Math.ceil((a.until - Date.now()) / 60000));
          const open = () => {
            if (photo(a)) run(session.open(a));
            else Alert.alert('Save outside Seyru?', 'Anyone with access to the saved copy can keep it after this chat expires or is deleted. Only open files you trust.', [
              {text: 'Cancel', style: 'cancel'}, {text: 'Save a copy', onPress: () => run(session.open(a))},
            ]);
          };
          return (
            <View key={a.id} style={styles.card}>
              <View style={styles.row}>
                <Text style={styles.title}>{a.out ? 'You · ' : ''}{label(a)} · {size(a.size)}{a.once ? ' · Once' : ''}</Text>
                <Pressable accessibilityRole="button" accessibilityLabel="Remove attachment"
                  onPress={() => run(session.remove(a, a.state !== 'received' && a.state !== 'delivered'))}>
                  <Text style={styles.remove}>×</Text>
                </Pressable>
              </View>
              <Text accessibilityLiveRegion="polite" style={styles.note}>{detail(a)}</Text>
              <View style={styles.row}>
                {draft && photo(a) ? <Pressable accessibilityRole="switch" accessibilityState={{checked:a.once}}
                  onPress={() => { a.once = !a.once; refresh(); }}>
                  <Text style={styles.link}>{a.once ? '✓ View once' : 'View once'}</Text>
                </Pressable> : <Text style={styles.note}>{remaining > 60 ? Math.ceil(remaining / 60) + 'h' : remaining + 'm'} left</Text>}
                {draft || a.state === 'retry' || canGet || a.state === 'received' ?
                  <Pressable accessibilityRole="button" style={styles.cta}
                    onPress={() => a.out ? run(session.offer(a)) : canGet ? run(session.download(a)) : open()}>
                    <Text style={styles.ctaText}>{a.out ? draft ? 'Send' : 'Retry' :
                      canGet ? a.next ? 'Resume' : 'Download' : photo(a) ? a.once ? 'View once' : 'Open' : 'Save a copy'}</Text>
                  </Pressable> : null}
              </View>
            </View>
          );
        })}
      </ScrollView> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: {flexGrow: 0, maxHeight: 168},
  card: {width: 276, marginRight: 8, paddingHorizontal: 14, paddingBottom: 8, borderRadius: 18, backgroundColor: tokens.colors.surface},
  row: {flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', minHeight: 44},
  title: {color: tokens.colors.text, fontWeight: '600', flexShrink: 1},
  note: {color: tokens.colors.muted, fontSize: 13, paddingVertical: 3},
  remove: {color: tokens.colors.muted, fontSize: 24, width: 44, textAlign: 'right', paddingVertical: 7},
  link: {color: tokens.colors.mint, paddingVertical: 12},
  cta: {backgroundColor: tokens.colors.mint, borderRadius: 16, paddingHorizontal: 16, paddingVertical: 12},
  ctaText: {color: tokens.colors.onMint, fontWeight: '700'},
});
