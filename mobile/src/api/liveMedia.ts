import type { ProtectionMode } from '../native/types';

// Only an offer may enter the offline queue. No file names, previews or keys.
export const partBytes = 16384;
const limits = { standard: 86400000, high: 3600000, maximum: 60000 };
const formats = /^(jpg|jpeg|png|mp4|mov|m4a|mp3|pdf|docx|xlsx|pptx)$/;
export type Item = {
  id: string; ext: string; size: number; until: number; mode: ProtectionMode;
  out: boolean; once: boolean;
};
type Action = 'offer' | 'probe' | 'ready' | 'get' | 'data' | 'done' | 'cancel';
type Frame = Pick<Item, 'id'> & Partial<Omit<Item, 'out'>> & { t: Action; i?: number };
export type Transfer = Item & {
  next: number; ready: number; busy: boolean; waiting: number; probe: number;
  state: 'draft' | 'sending' | 'retry' | 'sent' | 'pending' | 'received' | 'delivered';
};
type Vault = (op: string, item?: Partial<Item>, index?: number) => Promise<string>;
type Wire = (body: string, live: boolean, ttl: number) => Promise<void>;

export function validOffer(x: Frame, mode: ProtectionMode, now: number): boolean {
  return x.mode === mode && typeof x.ext === 'string' && formats.test(x.ext) &&
    typeof x.once === 'boolean' && (!x.once || /^(jpg|jpeg|png)$/.test(x.ext)) &&
    typeof x.size === 'number' && Number.isSafeInteger(x.size) && x.size > 0 &&
    x.size <= (mode === 'maximum' ? 2 : 8) * 1024 * 1024 &&
    typeof x.until === 'number' && Number.isSafeInteger(x.until) &&
    x.until > now && x.until <= now + limits[mode];
}

function metadata(x: Item): Item {
  const { id, ext, size, until, mode, once, out } = x;
  return { id, ext, size, until, mode, once, out };
}

export class LiveMedia {
  items: Transfer[] = [];
  active = true;
  visible = false;
  changed: () => void = () => undefined;
  mode: ProtectionMode;
  private vault: Vault;
  private wire: Wire;
  constructor(mode: ProtectionMode, vault: Vault, wire: Wire) {
    this.mode = mode;
    this.vault = vault;
    this.wire = wire;
  }

  private add(x: Item, state: Transfer['state']): Transfer {
    const a = { ...metadata(x), next: 0, ready: 0, busy: false, waiting: 0, probe: 0, state };
    this.items.push(a);
    this.changed();
    return a;
  }

  async restore() {
    const saved: Array<Item & {complete: boolean}> = JSON.parse(await this.vault('list'));
    for (const x of saved) {
      if (this.active && x.mode === this.mode && x.until > Date.now()) {
        this.add(x, x.out ? 'sent' : x.complete ? 'received' : 'pending');
      }
    }
  }

  async pick() {
    if (this.items.length >= 6) throw Error('Remove an attachment first.');
    await this.vault('pick');
    await this.claim();
  }

  async claim() {
    if (!this.active || !this.visible || this.items.some(a => a.state === 'draft')) return;
    for (const item of this.items) {
      if (item.state === 'received') await this.vault('export', metadata(item));
    }
    const raw = await this.vault('claim', {mode: this.mode, until: Date.now() + limits[this.mode]});
    if (raw && this.active && this.visible) this.add(JSON.parse(raw), 'draft');
  }

  private send(a: Transfer, t: Action, i?: number) {
    if (!this.active || a.until <= Date.now() || !this.items.includes(a)) throw Error('Expired');
    const { id, ext, size, until, mode, once } = metadata(a);
    const frame = t === 'offer' ? {t, id, ext, size, until, mode, once} : {t, id, i};
    return this.wire(JSON.stringify(frame), t !== 'offer' || mode === 'maximum',
      Math.max(1, Math.floor((until - Date.now()) / 1000)));
  }

  async offer(a: Transfer) {
    if (!a.out || !['draft','retry'].includes(a.state)) return;
    a.state = 'sending';
    this.changed();
    try {
      await this.vault('store', metadata(a));
      await this.send(a, 'offer');
      if (this.items.includes(a) && !a.busy && !a.next) a.state = 'sent';
    } catch {
      if (!a.busy) a.state = 'retry';
    }
    this.changed();
  }

  async remove(a: Transfer, notify = true) {
    if (!this.items.includes(a)) return;
    if (notify && a.state !== 'draft' && a.until > Date.now()) {
      void this.send(a, 'cancel').catch(() => undefined);
    }
    this.items = this.items.filter(it => it !== a);
    this.changed();
    await this.vault('drop', metadata(a));
  }

  async open(a: Transfer) {
    if (a.state !== 'received') return '';
    const status = await this.vault('open', metadata(a));
    if (!status && this.active && !a.once) await this.vault('export', metadata(a));
    if (status === 'saved') return status;
    if (a.once) await this.remove(a, false);
    return '';
  }

  private async pull(a: Transfer) {
    if (!this.visible || !this.active || !a.busy || !this.items.includes(a)) return;
    a.waiting = Date.now() + 8000;
    try {
      await this.vault('expect', metadata(a), a.next);
      if (a.busy && this.visible) await this.send(a, 'get', a.next);
    } catch {
      a.busy = false;
      a.next = 0;
      a.ready = 0;
      this.changed();
    }
  }

  async download(a: Transfer) {
    if (a.busy || a.state !== 'pending' || Date.now() >= a.ready || !this.visible) return;
    if (this.items.some(x => x.busy && !x.out)) throw Error('Finish the current download first.');
    for (const pending of this.items) {
      if (pending !== a && pending.state === 'pending') pending.next = 0;
    }
    a.busy = true;
    this.changed();
    await this.pull(a);
  }

  async receive(raw: string, live: boolean) {
    if (!this.active || raw.length > 512) return;
    const f: Frame = JSON.parse(raw);
    if (!f || typeof f.id !== 'string' || !/^[a-f0-9]{32}$/.test(f.id)) return;
    const now = Date.now();
    if ((!live && (f.t !== 'offer' || this.mode === 'maximum')) ||
        (this.mode === 'maximum' && !this.visible)) return;
    let a = this.items.find(x => x.id === f.id);
    if (f.t === 'offer' && !a && this.items.length < 6 && validOffer(f, this.mode, now)) {
      const item = metadata({...f, out: false} as Item);
      await this.vault('store', item);
      if (!this.active) return;
      a = this.add(item, 'pending');
    }
    if (!a || a.state === 'delivered' || a.until <= now || a.state === 'draft') return;
    if (f.t === 'cancel') {
      await this.remove(a, false);
    } else if (a.out && f.t === 'probe') {
      await this.send(a, 'ready');
    } else if (!a.out && f.t === 'ready') {
      a.ready = now + 14500;
    } else if (a.out && f.t === 'get' && typeof f.i === 'number' && Number.isInteger(f.i) &&
               f.i >= 0 && f.i * partBytes < a.size && f.i <= a.next && now >= a.probe) {
      a.probe = now + 190;
      a.busy = true;
      a.waiting = now + 8000;
      a.next = f.i + 1;
      await this.send(a, 'data', f.i);
    } else if (!a.out && f.t === 'data' && a.busy && f.i === a.next) {
      // The native vault authenticated and appended exactly the requested bytes.
      a.next++;
      if (a.next * partBytes >= a.size) {
        try {
          await this.vault('complete', metadata(a));
        } catch {
          a.next = 0;
          a.busy = false;
          this.changed();
          return;
        }
        a.busy = false;
        a.state = 'received';
        await this.send(a, 'done');
      } else {
        a.waiting = now + 8000;
        setTimeout(() => { if (this.active) void this.pull(a); }, 225);
      }
    } else if (a.out && f.t === 'done' && a.next * partBytes >= a.size) {
      a.busy = false;
      a.state = 'delivered';
      await this.vault('drop', metadata(a));
    }
    this.changed();
  }

  tick(now: number) {
    for (const a of this.items) {
      if (a.until <= now) {
        void this.remove(a, false).catch(() => undefined);
        continue;
      }
      if (a.busy && a.waiting <= now) {
        a.busy = false;
        a.ready = 0;
      }
      if (this.visible && a.state === 'pending' && !a.busy && a.probe <= now) {
        a.probe = now + 10000;
        void this.send(a, 'probe').catch(() => { a.ready = 0; });
      }
    }
    if (this.visible && this.items.length) this.changed();
  }
}
