import type { ProtectionMode } from '../native/types';
import type { RouteBootstrapResponse, SeyruGatewayClient } from './gatewayClient';

type Local = Pick<RouteBootstrapResponse, 'routeId' | 'readCapability' | 'writeCapability'>;
type Transport = Pick<
  SeyruGatewayClient,
  'createInvite' | 'redeemInvite' | 'checkInvite' | 'confirmInvite' | 'cancelInvite'
> &
  Partial<Pick<SeyruGatewayClient, 'lookupInviteByCode'>>;
type Native = (op: string, data: Record<string, unknown>) => Promise<string>;
type Packed = { sealed: string; secret: string; key: string; digest: string };
type DerivedId = { code: string; key: string; secret: string; digest: string; codeDigest: string };

export type PairView =
  | { step: 'start' }
  | { step: 'waiting'; qr: string; ticket: string; shortCode?: string; until: number }
  | { step: 'compare'; code: string; until: number }
  | { step: 'approved'; until: number }
  | { step: 'complete'; route: string };

const id = /^[a-f0-9]{32}$/;
const token = /^[A-Za-z0-9_-]{43}$/;
export const INVITE_TTL_MS = 30 * 60 * 1000;
const ttl = INVITE_TTL_MS;
const CROCKFORD = /^[0-9A-HJKMNP-TV-Z]{10}$/;

function sanitizeCodeChars(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1')
    .replace(/[^0-9A-Z]/g, '');
}

/**
 * Extracts a Seyru invite link (SEYRU2....) or short ID (SRY-XXXXX-XXXXX) from
 * arbitrary pasted text (e.g. a full shared WhatsApp/SMS message).
 */
export function extractInviteInput(input: string): string {
  const trimmed = input.trim();
  const ticketMatch = trimmed.match(/SEYRU2\.[A-Za-z0-9._-]+/);
  if (ticketMatch) {
    return ticketMatch[0];
  }
  const idMatch = trimmed.match(/SRY[\s-]?[0-9A-Za-z]{5}[\s-]?[0-9A-Za-z]{5}/i);
  if (idMatch) {
    return idMatch[0];
  }
  return trimmed;
}

/**
 * Normalizes a human-friendly Seyru ID (e.g., "sry o1l23 p2x8q" -> "SRY-01123-P2X8Q").
 * Uses Crockford Base32 and tolerates common lookalikes (O->0, I/L->1).
 */
export function normalizeSeyruId(input: string): string {
  const extracted = extractInviteInput(input);
  const cleaned = sanitizeCodeChars(extracted);
  const core = cleaned.startsWith('SRY') && cleaned.length === 13 ? cleaned.slice(3) : cleaned;
  if (!CROCKFORD.test(core)) {
    throw Error('Enter a valid Seyru ID (e.g., SRY-7K4M9-P2X8Q) or a full SEYRU2 invite link.');
  }
  return `SRY-${core.slice(0, 5)}-${core.slice(5, 10)}`;
}

export function isShortSeyruId(input: string): boolean {
  const extracted = extractInviteInput(input);
  if (extracted.startsWith('SEYRU2.')) {
    return false;
  }
  const cleaned = sanitizeCodeChars(extracted);
  const core = cleaned.startsWith('SRY') && cleaned.length === 13 ? cleaned.slice(3) : cleaned;
  return CROCKFORD.test(core);
}

export function parseTicket(text: string, mode: ProtectionMode, now = Date.now()) {
  const parts = text.trim().split('.');
  const [prefix, invite, secret, key, policy, time] = parts;
  const until = Number(time);
  if (
    parts.length !== 6 ||
    prefix !== 'SEYRU2' ||
    !invite ||
    !id.test(invite) ||
    !secret ||
    !token.test(secret) ||
    !key ||
    !token.test(key) ||
    key === secret ||
    !Number.isSafeInteger(until) ||
    until <= now ||
    until > now + ttl + 30000
  ) {
    throw Error('Invalid or expired code. Ask for a new one.');
  }
  if (policy !== mode) {
    throw Error('Choose the same privacy mode on both phones first.');
  }
  return { invite, secret, key, until };
}

// A route issuer is supplied by the host. Never retry an attested request without proof.
export class Pairing {
  private local: Local | undefined;
  private packed: Packed | undefined;
  private invite = '';
  private role: 'creator' | 'redeemer' = 'creator';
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
  private autoConfirm: boolean;
  private defaultAlias: string;
  view: PairView = { step: 'start' };

  constructor(
    api: Transport,
    native: Native,
    issue: () => Promise<Local>,
    mode: ProtectionMode,
    options?: { autoConfirm?: boolean; defaultAlias?: string },
  ) {
    this.api = api;
    this.native = native;
    this.issue = issue;
    this.mode = mode;
    this.autoConfirm = options?.autoConfirm === true;
    this.defaultAlias = options?.defaultAlias?.trim() || 'New contact';
  }

  private check() {
    if (this.stopped || Date.now() >= this.until) {
      throw Error('Invitation expired. Start again.');
    }
  }

  private async exclusive(action: () => Promise<void>) {
    if (this.running) {
      return;
    }
    this.check();
    this.running = true;
    try {
      await action();
    } finally {
      this.running = false;
    }
  }

  private async prepare(key: string, fixedSecret?: string, fixedDigest?: string) {
    const route = await this.issue();
    this.check();
    if (
      !id.test(route.routeId) ||
      !token.test(route.readCapability) ||
      !token.test(route.writeCapability) ||
      route.readCapability === route.writeCapability
    ) {
      throw Error('Invalid private route.');
    }
    this.local = route;
    const rawPack: Packed = JSON.parse(
      await this.native('pack', {
        route: route.routeId,
        write: route.writeCapability,
        mode: this.mode,
        role: this.role,
        key,
      }),
    );
    this.packed =
      fixedSecret && fixedDigest
        ? { ...rawPack, secret: fixedSecret, digest: fixedDigest, key }
        : rawPack;
    this.check();
    return route;
  }

  /** Creates a single-use 30-minute Seyru ID invite (SRY-XXXXX-XXXXX) with zero-knowledge server digest. */
  async startWithNewShortId() {
    await this.exclusive(async () => {
      if (this.local) {
        throw Error('Start again.');
      }
      const generated = await this.native('newId', {});
      const derived: DerivedId = JSON.parse(await this.native('deriveId', { code: generated }));
      this.role = 'creator';
      const route = await this.prepare(derived.key, derived.secret, derived.digest);
      const pack = this.packed!;
      const reply = await this.api.createInvite(
        route.readCapability,
        route.routeId,
        pack.digest,
        pack.sealed,
        derived.codeDigest,
      );
      if (!id.test(reply.inviteId) || !Number.isFinite(Date.parse(reply.expiresAtUtc))) {
        throw Error('Invalid invitation.');
      }
      this.invite = reply.inviteId;
      this.until = Math.min(this.until, Date.parse(reply.expiresAtUtc));
      this.check();
      const ticketText = ['SEYRU2', this.invite, pack.secret, pack.key, this.mode, this.until].join('.');
      const qr = await this.native('qr', { text: ticketText });
      this.check();
      this.view = {
        step: 'waiting',
        qr,
        ticket: ticketText,
        shortCode: derived.code,
        until: this.until,
      };
    });
  }

  /** Redeems a short Seyru ID (SRY-XXXXX-XXXXX) via rate-limited digest lookup + mutual safety code check. */
  async redeemShortId(rawCode: string) {
    await this.exclusive(async () => {
      if (this.local) {
        throw Error('Start again.');
      }
      if (!this.api.lookupInviteByCode) {
        throw Error('Seyru ID lookup is unavailable in this build.');
      }
      const normalized = normalizeSeyruId(rawCode);
      const derived: DerivedId = JSON.parse(await this.native('deriveId', { code: normalized }));
      this.role = 'redeemer';
      const route = await this.prepare(derived.key, derived.secret, derived.digest);
      const pack = this.packed!;
      const found = await this.api.lookupInviteByCode(
        route.readCapability,
        route.routeId,
        derived.codeDigest,
      );
      this.check();
      if (!id.test(found.inviteId) || !Number.isFinite(Date.parse(found.expiresAtUtc))) {
        throw Error('Invalid or expired Seyru ID.');
      }
      this.until = Math.min(this.until, Date.parse(found.expiresAtUtc));
      const reply = await this.api.redeemInvite(
        route.readCapability,
        found.inviteId,
        pack.secret,
        route.routeId,
        pack.sealed,
      );
      this.invite = found.inviteId;
      this.check();
      if (reply.inviteId !== this.invite || reply.status !== 'redeemed') {
        throw Error('Invalid reply.');
      }
      await this.compare(reply.creatorRouteId, reply.creatorBundleEnc);
    });
  }

  async start(ticket?: string) {
    await this.exclusive(async () => {
      if (this.local) {
        throw Error('Start again.');
      }
      const scan = ticket === undefined ? null : parseTicket(extractInviteInput(ticket), this.mode);
      this.role = scan ? 'redeemer' : 'creator';
      if (scan) {
        this.until = scan.until;
      }
      const route = await this.prepare(scan?.key ?? '');
      const pack = this.packed!;
      if (scan) {
        const reply = await this.api.redeemInvite(
          route.readCapability,
          scan.invite,
          scan.secret,
          route.routeId,
          pack.sealed,
        );
        this.invite = scan.invite;
        this.check();
        if (reply.inviteId !== this.invite || reply.status !== 'redeemed') {
          throw Error('Invalid reply.');
        }
        await this.compare(reply.creatorRouteId, reply.creatorBundleEnc);
      } else {
        const reply = await this.api.createInvite(
          route.readCapability,
          route.routeId,
          pack.digest,
          pack.sealed,
        );
        if (!id.test(reply.inviteId) || !Number.isFinite(Date.parse(reply.expiresAtUtc))) {
          throw Error('Invalid invitation.');
        }
        this.invite = reply.inviteId;
        this.until = Math.min(this.until, Date.parse(reply.expiresAtUtc));
        this.check();
        const ticketText = ['SEYRU2', this.invite, pack.secret, pack.key, this.mode, this.until].join('.');
        const qr = await this.native('qr', { text: ticketText });
        this.check();
        this.view = { step: 'waiting', qr, ticket: ticketText, until: this.until };
      }
    });
  }

  private args() {
    return {
      route: this.local!.routeId,
      mode: this.mode,
      role: this.role,
      key: this.packed!.key,
      mine: this.packed!.sealed,
      peer: this.peer,
      sealed: this.sealed,
      invite: this.invite,
      until: this.until,
    };
  }

  private async compare(route: string, sealed: string) {
    if (!id.test(route) || route === this.local!.routeId || !sealed || sealed.length > 12000) {
      throw Error('Invalid peer.');
    }
    this.peer = route;
    this.sealed = sealed;
    const code = await this.native('inspect', this.args());
    this.check();
    if (!code) {
      throw Error('Invalid code.');
    }
    if (this.autoConfirm) {
      this.alias = this.defaultAlias;
      const conf = await this.api.confirmInvite(this.local!.readCapability, this.invite, this.local!.routeId);
      this.check();
      this.view = { step: 'approved', until: this.until };
      if (conf.status === 'confirmed' && conf.creatorConfirmed === true && conf.redeemerConfirmed === true) {
        await this.native('finish', {
          ...this.args(),
          alias: this.alias,
          read: this.local!.readCapability,
          write: this.local!.writeCapability,
        });
        this.check();
        this.view = { step: 'complete', route: this.local!.routeId };
        this.packed = undefined;
        this.local = undefined;
      }
      return;
    }
    this.view = { step: 'compare', code, until: this.until };
  }

  async poll(alias?: string) {
    await this.exclusive(async () => {
      const local = this.local;
      if (!local || !this.invite || this.view.step === 'complete') {
        return;
      }
      const args = [local.readCapability, this.invite, local.routeId] as const;
      if (alias !== undefined) {
        if (this.view.step !== 'compare' || !alias.trim() || alias.length > 48) {
          throw Error('Enter a name.');
        }
        this.alias = alias.trim();
      } else if (this.view.step === 'compare') {
        return;
      }
      const response =
        alias === undefined
          ? await this.api.checkInvite(...args)
          : await this.api.confirmInvite(...args);
      this.check();
      if (response.inviteId !== this.invite) {
        throw Error('Invitation mismatch.');
      }
      if (response.status === 'pending' && this.view.step === 'waiting') {
        return;
      }
      if (response.status !== 'redeemed' && response.status !== 'confirmed') {
        throw Error('Invitation unavailable.');
      }
      if (this.view.step === 'waiting') {
        await this.compare(response.redeemerRouteId, response.redeemerBundleEnc);
        return;
      }
      const creator = this.role === 'creator';
      if (
        response.redeemerRouteId !== (creator ? this.peer : local.routeId) ||
        response.redeemerBundleEnc !== (creator ? this.sealed : this.packed!.sealed)
      ) {
        throw Error('Invitation changed.');
      }
      if (alias !== undefined && (creator ? response.creatorConfirmed : response.redeemerConfirmed) === true) {
        this.view = { step: 'approved', until: this.until };
      }
      if (
        this.view.step !== 'approved' ||
        response.status !== 'confirmed' ||
        response.creatorConfirmed !== true ||
        response.redeemerConfirmed !== true ||
        !this.alias
      ) {
        return;
      }
      await this.native('finish', {
        ...this.args(),
        alias: this.alias,
        read: local.readCapability,
        write: local.writeCapability,
      });
      this.check();
      this.view = { step: 'complete', route: local.routeId };
      this.packed = undefined;
      this.local = undefined;
    });
  }

  stop() {
    this.stopped = true;
    if (this.invite && this.local && this.view.step !== 'complete') {
      void this.api.cancelInvite(this.local.readCapability, this.invite, this.local.routeId).catch(() => undefined);
    }
    this.local = undefined;
    this.packed = undefined;
    this.sealed = '';
    this.alias = '';
  }
}
