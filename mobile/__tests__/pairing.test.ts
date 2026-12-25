import {isShortSeyruId, normalizeSeyruId, Pairing, parseTicket} from '../src/api/pairing';

const inviteId = 'c'.repeat(32);
const secret = 's'.repeat(43);
const key = 'k'.repeat(43);
const a = 'a'.repeat(32);
const b = 'b'.repeat(32);
function check(ok:boolean) { if (!ok) throw Error('pairing invariant failed'); }

test('rejects expired, malformed and wrong-mode tickets before creating a route', () => {
  const ticket = ['SEYRU2',inviteId,secret,key,'high',10000].join('.');
  check(parseTicket(ticket,'high',500).invite === inviteId);
  for (const t of [ticket+'.',ticket.replace(key,secret),ticket.replace('high','standard'),ticket.replace('10000','400')]) {
    let rejected = false;
    try { parseTicket(t,'high',500); } catch { rejected = true; }
    check(rejected);
  }
});

test('both people must approve before either device saves a peer', async () => {
  let ticket = '';
  const finished:string[] = [];
  const state = {inviteId,creatorConfirmed:false,redeemerConfirmed:false,status:'pending',
    redeemerBundleEnc:'sealed-b',redeemerRouteId:b};
  const api = {
    async createInvite() { return {inviteId,expiresAtUtc:new Date(Date.now()+300000).toISOString()}; },
    async redeemInvite() {
      state.status = 'redeemed';
      return {inviteId,creatorRouteId:a,creatorBundleEnc:'sealed-a',status:state.status};
    },
    async checkInvite() { return {...state}; },
    async confirmInvite(read:string,id:string,route:string) {
      check(id === inviteId && read === route+'1'.repeat(11));
      if (route === a) state.creatorConfirmed = true;
      else state.redeemerConfirmed = true;
      if (state.creatorConfirmed && state.redeemerConfirmed) state.status = 'confirmed';
      return {...state};
    },
    async cancelInvite() {state.status = 'cancelled'; return {cancelled:true};},
  };
  const phone = (routeId:string) => new Pairing(api,async (op,data) => {
    if (op === 'pack') return JSON.stringify({key,secret,digest:'digest',sealed:'sealed-'+routeId[0]});
    if (op === 'qr') {ticket = String(data.text); return 'image';}
    if (op === 'finish') finished.push(routeId);
    return 'comparison';
  },async () => ({routeId,readCapability:routeId+'1'.repeat(11),writeCapability:routeId+'2'.repeat(11)}),'high');
  const creator = phone(a);
  const peer = phone(b);
  await creator.start();
  await creator.poll();
  await peer.start(ticket);
  await creator.poll();
  await peer.poll();
  check(!state.creatorConfirmed && !state.redeemerConfirmed);
  await peer.poll('Alice');
  await peer.poll();
  check(!state.creatorConfirmed && finished.length === 0);
  await creator.poll('Bob');
  await peer.poll();
  await peer.poll();
  check(finished.join(',') === [a,b].join(','));
  creator.stop();
  peer.stop();
  check(state.status === 'confirmed');
  const next = phone(a);
  await next.start();
  next.stop();
  check(state.status === 'cancelled');
});

test('normalizes Seyru IDs and completes short-code pairing with mutual confirmation', async () => {
  check(normalizeSeyruId('sry 7k4m9 p2x8q') === 'SRY-7K4M9-P2X8Q');
  check(isShortSeyruId('7K4M9-P2X8Q') === true);
  check(isShortSeyruId('SEYRU2.abc') === false);

  const finished: string[] = [];
  let savedCodeDigest = '';
  const state = {
    inviteId,
    creatorConfirmed: false,
    redeemerConfirmed: false,
    status: 'pending',
    redeemerBundleEnc: 'sealed-b',
    redeemerRouteId: b,
  };
  const api = {
    async createInvite(_r: string, _route: string, _d: string, _b: string, codeDigest?: string) {
      savedCodeDigest = codeDigest ?? '';
      return {inviteId, expiresAtUtc: new Date(Date.now() + 300000).toISOString()};
    },
    async lookupInviteByCode(_r: string, _route: string, codeDigest: string) {
      check(codeDigest === savedCodeDigest && codeDigest.length === 64);
      return {inviteId, expiresAtUtc: new Date(Date.now() + 300000).toISOString()};
    },
    async redeemInvite() {
      state.status = 'redeemed';
      return {inviteId, creatorRouteId: a, creatorBundleEnc: 'sealed-a', status: state.status};
    },
    async checkInvite() { return {...state}; },
    async confirmInvite(_read: string, id: string, route: string) {
      check(id === inviteId);
      if (route === a) {
        state.creatorConfirmed = true;
      } else {
        state.redeemerConfirmed = true;
      }
      if (state.creatorConfirmed && state.redeemerConfirmed) {
        state.status = 'confirmed';
      }
      return {...state};
    },
    async cancelInvite() { state.status = 'cancelled'; return {cancelled: true}; },
  };
  const phone = (routeId: string) => new Pairing(api, async (op) => {
    if (op === 'newId') { return 'SRY-7K4M9-P2X8Q'; }
    if (op === 'deriveId') {
      return JSON.stringify({code: 'SRY-7K4M9-P2X8Q', key, secret, digest: 'd'.repeat(64), codeDigest: 'e'.repeat(64)});
    }
    if (op === 'pack') { return JSON.stringify({key, secret, digest: 'd'.repeat(64), sealed: 'sealed-' + routeId[0]}); }
    if (op === 'qr') { return 'image'; }
    if (op === 'finish') { finished.push(routeId); }
    return 'A1B2 C3D4 E5F6 G7H8';
  }, async () => ({routeId, readCapability: routeId + '1'.repeat(11), writeCapability: routeId + '2'.repeat(11)}), 'standard');

  const alice = phone(a);
  const bob = phone(b);
  await alice.startWithNewShortId();
  check(alice.view.step === 'waiting' && alice.view.shortCode === 'SRY-7K4M9-P2X8Q');
  await bob.redeemShortId('sry 7k4m9 p2x8q');
  await alice.poll();
  await bob.poll('Alice');
  await alice.poll('Bob');
  await bob.poll();
  check(finished.join(',') === [a, b].join(','));
});

test('supports 30-minute invites, lookalike chars, pasted messages, and 1-step autoConfirm', async () => {
  check(normalizeSeyruId('Add me on Seyru (valid 30 min): sry o1l23 p2x8q') === 'SRY-01123-P2X8Q');
  check(isShortSeyruId('o1l23-p2x8q') === true);
  check(parseTicket(['SEYRU2', inviteId, secret, key, 'standard', 1000 + 29 * 60 * 1000].join('.'), 'standard', 1000).invite === inviteId);

  const finished: string[] = [];
  const state = {
    inviteId,
    creatorConfirmed: false,
    redeemerConfirmed: false,
    status: 'pending',
    redeemerBundleEnc: 'sealed-b',
    redeemerRouteId: b,
  };
  const api = {
    async createInvite() {
      return {inviteId, expiresAtUtc: new Date(Date.now() + 30 * 60 * 1000).toISOString()};
    },
    async lookupInviteByCode() {
      return {inviteId, expiresAtUtc: new Date(Date.now() + 30 * 60 * 1000).toISOString()};
    },
    async redeemInvite() {
      state.status = 'redeemed';
      return {inviteId, creatorRouteId: a, creatorBundleEnc: 'sealed-a', status: state.status};
    },
    async checkInvite() { return {...state}; },
    async confirmInvite(_read: string, _id: string, route: string) {
      if (route === a) { state.creatorConfirmed = true; } else { state.redeemerConfirmed = true; }
      if (state.creatorConfirmed && state.redeemerConfirmed) { state.status = 'confirmed'; }
      return {...state};
    },
    async cancelInvite() { state.status = 'cancelled'; return {cancelled: true}; },
  };
  const phone = (routeId: string) => new Pairing(api, async (op) => {
    if (op === 'newId') { return 'SRY-7K4M9-P2X8Q'; }
    if (op === 'deriveId') {
      return JSON.stringify({code: 'SRY-7K4M9-P2X8Q', key, secret, digest: 'd'.repeat(64), codeDigest: 'e'.repeat(64)});
    }
    if (op === 'pack') { return JSON.stringify({key, secret, digest: 'd'.repeat(64), sealed: 'sealed-' + routeId[0]}); }
    if (op === 'qr') { return 'image'; }
    if (op === 'finish') { finished.push(routeId); }
    return 'A1B2 C3D4';
  }, async () => ({routeId, readCapability: routeId + '1'.repeat(11), writeCapability: routeId + '2'.repeat(11)}), 'standard', {autoConfirm: true});

  const alice = phone(a);
  const bob = phone(b);
  await alice.startWithNewShortId();
  await bob.redeemShortId('Add me on Seyru (valid 30 min): SRY-7K4M9-P2X8Q');
  await alice.poll(); // auto-confirms & finishes immediately on creator
  await bob.poll();   // finishes immediately on redeemer
  check(finished.join(',') === [a, b].join(','));
  check(alice.view.step === 'complete' && bob.view.step === 'complete');
});
