import {Pairing,parseTicket} from '../src/api/pairing';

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
