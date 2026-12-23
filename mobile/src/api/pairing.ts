import type { ProtectionMode } from '../native/types';
import type { RouteBootstrapResponse, SeyruGatewayClient } from './gatewayClient';

type Local = Pick<RouteBootstrapResponse,'routeId'|'readCapability'|'writeCapability'>;
type Transport = Pick<SeyruGatewayClient, 'createInvite'|'redeemInvite'|'checkInvite'|'confirmInvite'|'cancelInvite'>;
type Native = (op: string, data: Record<string,unknown>) => Promise<string>;
type Packed = { sealed: string; secret: string; key: string; digest: string };
export type PairView =
  | { step: 'start' }
  | { step: 'waiting'; qr: string; until: number }
  | { step: 'compare'; code: string; until: number }
  | { step: 'approved'; until: number }
  | { step: 'complete'; route: string };
const id = /^[a-f0-9]{32}$/;
const token = /^[A-Za-z0-9_-]{43}$/;
const ttl = 300000;

export function parseTicket(text: string, mode: ProtectionMode, now = Date.now()) {
  const parts = text.trim().split('.');
  const [prefix, invite, secret, key, policy, time] = parts;
  const until = Number(time);
  if (parts.length !== 6 || prefix !== 'SEYRU2' || !invite || !id.test(invite) ||
      !secret || !token.test(secret) || !key || !token.test(key) || key === secret ||
      !Number.isSafeInteger(until) || until <= now || until > now + ttl + 30000) {
    throw Error('Invalid or expired code. Ask for a new one.');
  }
  if (policy !== mode) throw Error('Choose the same privacy mode on both phones first.');
  return { invite, secret, key, until };
}

// A route issuer is supplied by the host. Never retry an attested request without proof.
export class Pairing {
  private local: Local | undefined;
  private packed: Packed | undefined;
  private invite = '';
  private role: 'creator'|'redeemer' = 'creator';
  private peer = '';
  private sealed = '';
  private alias = '';
  private until = Date.now() + ttl;
  private stopped = false;
  private running = false;
  private api: Transport;
  private native: Native;
  private issue: () => Promise<Local>;
  private mode: ProtectionMode;
  view: PairView = {step:'start'};

  constructor(api: Transport, native: Native, issue: () => Promise<Local>, mode: ProtectionMode) {
    this.api = api;
    this.native = native;
    this.issue = issue;
    this.mode = mode;
  }
  private check() {
    if (this.stopped || Date.now() >= this.until) throw Error('Invitation expired. Start again.');
  }
  private async exclusive(action: () => Promise<void>) {
    if (this.running) return;
    this.check();
    this.running = true;
    try { await action(); } finally { this.running = false; }
  }
  private async prepare(key: string) {
    const route = await this.issue();
    this.check();
    if (!id.test(route.routeId) || !token.test(route.readCapability) || !token.test(route.writeCapability) ||
        route.readCapability === route.writeCapability) throw Error('Invalid private route.');
    this.local = route;
    this.packed = JSON.parse(await this.native('pack', {route:route.routeId, write:route.writeCapability,
      mode:this.mode, role:this.role, key}));
    this.check();
    return route;
  }
  async start(ticket?: string) {
    await this.exclusive(async () => {
      if (this.local) throw Error('Start again.');
      const scan = ticket === undefined ? null : parseTicket(ticket, this.mode);
      this.role = scan ? 'redeemer' : 'creator';
      if (scan) this.until = scan.until;
      const route = await this.prepare(scan?.key ?? '');
      const pack = this.packed!;
      if (scan) {
        const reply = await this.api.redeemInvite(route.readCapability, scan.invite, scan.secret, route.routeId, pack.sealed);
        this.invite = scan.invite;
        this.check();
        if (reply.inviteId !== this.invite || reply.status !== 'redeemed') throw Error('Invalid reply.');
        await this.compare(reply.creatorRouteId,reply.creatorBundleEnc);
      } else {
        const reply = await this.api.createInvite(route.readCapability, route.routeId, pack.digest, pack.sealed);
        if (!id.test(reply.inviteId) || !Number.isFinite(Date.parse(reply.expiresAtUtc))) throw Error('Invalid invitation.');
        this.invite = reply.inviteId;
        this.until = Math.min(this.until, Date.parse(reply.expiresAtUtc));
        this.check();
        const ticketText = ['SEYRU2',this.invite,pack.secret,pack.key,this.mode,this.until].join('.');
        const qr = await this.native('qr',{text:ticketText});
        this.check();
        this.view = {step:'waiting',qr,until:this.until};
      }
    });
  }
  private args() {
    return {route:this.local!.routeId, mode:this.mode, role:this.role, key:this.packed!.key,
      mine:this.packed!.sealed, peer:this.peer, sealed:this.sealed, invite:this.invite, until:this.until};
  }
  private async compare(route: string, sealed: string) {
    if (!id.test(route) || route === this.local!.routeId || !sealed || sealed.length > 12000) throw Error('Invalid peer.');
    this.peer = route;
    this.sealed = sealed;
    const code = await this.native('inspect', this.args());
    this.check();
    if (!code) throw Error('Invalid code.');
    this.view = {step:'compare', code, until:this.until};
  }
  async poll(alias?: string) {
    await this.exclusive(async () => {
      const local = this.local;
      if (!local || !this.invite || this.view.step === 'complete') return;
      const args = [local.readCapability,this.invite,local.routeId] as const;
      if (alias !== undefined) {
        if (this.view.step !== 'compare' || !alias.trim() || alias.length > 48) throw Error('Enter a name.');
        this.alias = alias.trim();
      } else if (this.view.step === 'compare') return;
      const response = alias === undefined ? await this.api.checkInvite(...args) : await this.api.confirmInvite(...args);
      this.check();
      if (response.inviteId !== this.invite) throw Error('Invitation mismatch.');
      if (response.status === 'pending' && this.view.step === 'waiting') return;
      if (response.status !== 'redeemed' && response.status !== 'confirmed') throw Error('Invitation unavailable.');
      if (this.view.step === 'waiting') {
        await this.compare(response.redeemerRouteId,response.redeemerBundleEnc);
        return;
      }
      const creator = this.role === 'creator';
      if (response.redeemerRouteId !== (creator ? this.peer : local.routeId) ||
          response.redeemerBundleEnc !== (creator ? this.sealed : this.packed!.sealed)) throw Error('Invitation changed.');
      if (alias !== undefined && (creator ? response.creatorConfirmed : response.redeemerConfirmed) === true) {
        this.view = {step:'approved',until:this.until};
      }
      if (this.view.step !== 'approved' || response.status !== 'confirmed' ||
          response.creatorConfirmed !== true || response.redeemerConfirmed !== true || !this.alias) return;
      await this.native('finish',{...this.args(), alias:this.alias, read:local.readCapability, write:local.writeCapability});
      this.check();
      this.view = {step:'complete',route:local.routeId};
      this.packed = undefined;
      this.local = undefined;
    });
  }
  stop() {
    this.stopped = true;
    if (this.invite && this.local && this.view.step !== 'complete') {
      void this.api.cancelInvite(this.local.readCapability,this.invite,this.local.routeId).catch(() => undefined);
    }
    this.local = undefined;
    this.packed = undefined;
    this.sealed = '';
    this.alias = '';
  }
}
