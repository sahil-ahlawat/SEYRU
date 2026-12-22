import { LiveMedia, partBytes, validOffer } from '../src/api/liveMedia';
import type { ProtectionMode } from '../src/native/types';

function pair(mode: ProtectionMode = 'standard', size = 120) {
  const offer = { id: 'a'.repeat(32), size, ext:'jpg', out:true, once:false, mode, until:Date.now()+50000 };
  const records: string[] = [];
  const queue: Array<{to: number; raw: string; live: boolean}> = [];
  function device(to: number) {
    const s = new LiveMedia(mode, async op => {
      records.push(op);
      return op === 'claim' ? JSON.stringify(offer) : '';
    }, async (raw,live) => { queue.push({to,raw,live}); });
    s.visible = true;
    return s;
  }
  const alice = device(1);
  const bob = device(0);
  const flush = async () => {
    while (queue.length) {
      const packet = queue.shift();
      if (packet) await (packet.to ? bob : alice).receive(packet.raw,packet.live);
    }
  };
  return { alice,bob,queue,flush,offer,records };
}

for (const mode of ['standard','high','maximum'] as const) {
  test(mode + ' waits for consent, sends only live frames and needs a peer receipt', async () => {
    const {alice,bob,queue,flush,records} = pair(mode);
    await alice.pick();
    const item = alice.items[0]!;
    await alice.offer(item);
    if (queue[0]?.live !== (mode === 'maximum')) throw Error('Incorrect retention');
    if (queue[0]?.raw.includes('bytes')) throw Error('File in offer');
    await flush();
    const incoming = bob.items[0]!;
    await bob.download(incoming);
    if (queue.length || records.includes('expect')) throw Error('Unsolicited download');
    bob.tick(Date.now());
    await flush();
    await bob.download(incoming);
    const get = queue.shift()!;
    if (!get.live) throw Error('Stored request');
    await alice.receive(get.raw,true);
    if (!queue[0]?.live || alice.items[0]?.state === 'delivered') throw Error('False receipt');
    const data = queue.shift()!;
    await bob.receive(data.raw,true);
    if (!queue[0]?.live || !records.includes('complete')) throw Error('Missing completion');
    await flush();
    if (item.state !== 'delivered' || incoming.state !== 'received') throw Error('Not delivered');
  });
}

test('reject oversized, stale, path-like and weaker-mode offers', () => {
  const {offer} = pair();
  const f = {...offer, t:'offer' as const};
  for (const delta of [{size:partBytes*513},{until:1},{ext:'../jpg'},{ext:'mp4',once:true}]) {
    if (validOffer({...f,...delta},'standard',Date.now())) throw Error('Unsafe offer');
  }
  if (validOffer(f,'maximum',Date.now())) throw Error('Wrong mode');
});

test('offline Maximum offers, early chunks, duplicates and expired offers', async () => {
  const {bob,offer,records} = pair('maximum');
  const raw = JSON.stringify({...offer,t:'offer'});
  await bob.receive(raw,false);
  if (bob.items.length) throw Error('Durable maximum');
  await bob.receive(raw,true);
  await bob.receive(raw,true);
  await bob.receive(JSON.stringify({t:'data',id:offer.id,i:0}),true);
  if (records.join() !== 'store') throw Error('Unsolicited or duplicate');
  bob.tick(offer.until);
  if (bob.items.length || !records.includes('drop')) throw Error('Expired file retained');
});

test('partial transfer resumes at the missing chunk and stops on cancellation', async () => {
  const {alice,bob,queue,flush,records} = pair('high',partBytes*3);
  await alice.pick();
  await alice.offer(alice.items[0]!);
  await flush();
  const file = bob.items[0]!;
  bob.tick(Date.now());
  await flush();
  await bob.download(file);
  await flush();
  if (file.next !== 1 || records.includes('complete')) throw Error('Premature completion');
  bob.tick(Date.now()+9000);
  file.ready = Date.now()+5000;
  await bob.download(file);
  if (JSON.parse(queue.shift()!.raw).i !== 1) throw Error('Resume skipped data');
  await bob.remove(file);
  await flush();
  if (alice.items.length || bob.items.length) throw Error('Cancel ignored');
  bob.active = false;
});
