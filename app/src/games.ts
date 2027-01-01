// Page-side game actions on the referee (DESIGN §4–§7b): Offers (invite links, short and self-contained), Accepts,
// moves, declarations, share-move links. Each signs through the game's own protocol module and commits the new state
// with its event to the outbox in one transaction; publishing is the pool's, pushing the service worker's.
import * as RF from '../../crates/referee/js/referee.ts';
import * as db from './db';
import { send } from './bus';
import { now, nowS } from './clock';
import { exported as isExported, identity, identityPk, myTopic, myEndpoints, linkEndpoint, standaloneIos, onFcm, mailboxOnly } from './keys';
import { refFor, viewOf, withGame, withState, ownEvent, keep, knownNick, fetchedWhole, type StoredEvent } from './apply';
import { makeEntry, type OutEntry } from './outbox';
import { pushAll } from './push';
import { stillIntent, intentKey, closeNotifications, type Intent } from './intent';
import { chatText } from './chat';
import { offerTerms, acceptTerms, notePayload, readOfferTerms, gameFrom, cleanName, outcome, over, leveled, NAME_MAX, type Game, type Offer } from './model';
import { parkAll } from './timers';
import { registerMailbox } from './register';
import { BUILD_RELAYS, TC, KIND, PUSH, type RelayRef, type Tc, type Ep } from './config';
import { standardRuleset, evenLuck, buildLex, LEXICON, shaOf } from './rules';
import { relaysOf, listHash, triples, type RelayTriple } from './outbox';
import type { Lex, Acc } from './engineWorker';
import { ACCOUNTING, accountingPath, steerInput, luckInput, checkInput, type Check } from './accounting';
import { call as engine, allGames } from './engine';
import { b64, unb64, b64url, unb64url, random, hex, unhex, sameBytes, pinnedPath, offline } from './util';
import { referee, refereeFor, sign, encrypt, decrypt, linkId, linkKeys, type NostrEvent } from './referee';
import { Relay } from './relay';

/** A name as sent in an Offer's or Accept's terms: at most NAME_MAX characters (a name kept from before the cap). */
const clampName = (s: string) => [...s].slice(0, NAME_MAX).join('');

/** An Offer's lifetime (the referee takes up to 7 days). */
const OFFER_TTL = 7 * 864e5 - 60e3;

/** A head start (DESIGN §6b): points to one side, set by hand on the invite (the Offer carries half-points). */
export interface Handicap { pts: number; to: 'inviter' | 'taker' }

/** An invite as the taker reads it (ReadOffer and the Offer's app terms). */
export interface Invite {
  offer: Uint8Array; ruleset: Uint8Array; version: number;
  o: string; k: string; inviter: string;   // Offer id, inviter key, inviter identity (hex)
  n: string; l?: Ep; r: RelayTriple[]; x: number; s?: 1; t: [number, number]; m?: number; h?: Handicap; expired: boolean;
  even: boolean;              // even luck (DESIGN §6b): shown on the accept screen
}

/** The rulesets this build can read (an Offer names its own by hash): the standard one, under even luck or uniform
 *  draws. */
const rulesets = () => [standardRuleset(true) as Uint8Array<ArrayBuffer>, standardRuleset(false) as Uint8Array<ArrayBuffer>];
const status = (e: unknown) => e instanceof RF.RefereeError ? e.status : undefined;

// ---- Offers --------------------------------------------------------------------------------------------------------

/** `max`: max takers (DESIGN §5: 1 for "invite a friend"; Accepts beyond it are turned away, no loss); `even`: even luck
 *  (DESIGN §6b: on by default, the Offer's toggle). */
export async function createOffer(name: string, tc: Tc = TC, kind: Offer['kind'] = 'friend', max = 1, handicap?: Handicap, even = true, nick?: string, starter?: 1 | 2): Promise<Offer> {
  const myName = clampName(name);
  const r = await referee();
  const me = await identity();
  // The link topic (the taker's first push); the player topic travels only inside the encrypted Accept and acks.
  const link = (await myEndpoints()).length ? await linkEndpoint() : undefined;
  const relays = BUILD_RELAYS;
  // (The accounting new games name, DESIGN §6b: this build's pinned module and leave table.)
  const terms = offerTerms({ n: myName, l: link, r: await listHash(triples(relays)), m: max, s: kind === 'soak' ? 1 : undefined, am: b64url(unhex(ACCOUNTING)), lv: LEXICON.leaves ? b64url(unhex(shaOf(LEXICON.leaves))) : undefined, np: link && await mailboxOnly() ? 1 : undefined });
  const expires = Math.floor((now() + OFFER_TTL) / 1000);
  const ruleset = standardRuleset(even) as Uint8Array<ArrayBuffer>;
  // Dev builds may shorten the pace (kv dev:tc = [limit, bank] ms) for the drive tool's timeout scenarios.
  const dev = import.meta.env.DEV ? await db.kv.get<[number, number]>('dev:tc') : undefined;
  if (dev) tc = { limit: dev[0], bank: dev[1] };
  const h = handicap ? (handicap.to === 'taker' ? 2 : -2) * handicap.pts : 0;
  // Who starts: the coin (DESIGN §2); dev builds may fix it (kv dev:first: 1 inviter, 2 taker) for the drive tool.
  // `starter`: a rematch alternates (DESIGN §2: "coin or as the Offer says").
  const first = (import.meta.env.DEV ? await db.kv.get<0 | 1 | 2>('dev:first') : undefined) ?? starter ?? 0;
  const made = RF.offer(r, me, Math.round(now()), random(32), { first, handicap: h, tc, expires, terms, ruleset });
  const sum = RF.readOffer(r, Math.round(now()), made.offer, ruleset);
  const offer: Offer = {
    id: hex(sum.offerId), kind, me: hex(sum.inviterKey), version: sum.version, state: made.state, offer: made.offer, ruleset,
    myName, link, relays, tc, max, handicap, nick: nick ? cleanName(nick) : undefined, created: now(), expires: expires * 1000,
  };
  await db.put('offers', offer, undefined, true);
  send({ t: 'changed' });
  // (Its link topic bound at once: a taker's Accept may wait in that mailbox for my next read.)
  registerPush().catch(() => {});
  registerMailbox().catch(() => {});
  shorten(offer.id).catch(() => {});
  return offer;
}

/** The Offer's link: the short form once its record is on relays (DESIGN §5), else self-contained (the Offer's bytes;
 *  the taker's app ships the ruleset). */
export async function inviteLink(o: Offer): Promise<string> {
  return `${location.origin}/#j=${o.short ?? b64url(o.offer)}`;
}

const lp = (b: Uint8Array) => { const out: number[] = []; let n = b.length; do { out.push((n & 0x7f) | (n > 0x7f ? 0x80 : 0)); n >>>= 7; } while (n); return Uint8Array.from([...out, ...b]); };
function unlp(b: Uint8Array): Uint8Array {
  const end = lpLen(b);
  return b.subarray(end - lpBody(b), end);
}
/** The length-prefixed field's body length, and where it ends. */
function lpBody(b: Uint8Array): number {
  let n = 0, shift = 0;
  for (let i = 0; i < b.length; i++) { n |= (b[i] & 0x7f) << shift; shift += 7; if (!(b[i] & 0x80)) return n; }
  throw new Error('short');
}
function lpLen(b: Uint8Array): number {
  let i = 0;
  while (i < b.length && b[i] & 0x80) i++;
  const end = i + 1 + lpBody(b);
  if (end > b.length) throw new Error('short');
  return end;
}

/** Short invite links (DESIGN §5), `origin/#j=<k>`: k = LinkId(Offer); the record (LinkKeys) is NIP-44 under its key of
 *  base64 of lp(Offer) ‖ ruleset (empty in records from before it was carried: the taker's build's), signed by a throwaway key, expiring with the Offer, under
 *  the single-letter tag `o` — and at the Worker under the tag, the official build's (`shortWorker`). A fetch keeps only a
 *  candidate whose LinkId is k. Published until 2 operators (the Worker one of them) took it. */
export async function publishShort(o: Offer): Promise<{ short: string; worker: boolean } | null> {
  const r = await referee();
  const k = linkId(r, o.offer);
  const { tag, key } = linkKeys(r, k);
  // (The ruleset beside the Offer: a taker on another build plays it all the same.)
  const body = new Uint8Array([...lp(o.offer), ...o.ruleset]);
  const ev = sign(r, random(32), { created_at: nowS(), kind: KIND, tags: [['o', hex(tag)], ['expiration', String(Math.floor(o.expires / 1000))]], content: encrypt(r, key, b64(body)) });
  const ok = new Set<string>();
  // The Worker keeps the record too (DESIGN §5: "a key at the Worker"), one more operator; create-only, so once it holds
  // one, the 12-hourly republish leaves it be.
  const atWorker = PUSH.worker && !o.shortWorker;
  const ops = new Set(BUILD_RELAYS.map(x => x.op)).size + (atWorker || o.shortWorker ? 1 : 0), need = Math.min(2, ops);
  if (o.shortWorker) ok.add('worker');
  let worker = !!o.shortWorker;
  const short = await new Promise<string | null>(res => {
    let left = BUILD_RELAYS.length + (atWorker ? 1 : 0);
    const one = () => { left--; if (ok.size >= need) res(b64url(k)); else if (!left) res(null); };
    if (!left) res(null);
    for (const { url, op } of BUILD_RELAYS) {
      const relay = new Relay(url);
      relay.publish(ev).then(x => { if (x.ok) ok.add(op); }, () => {}).finally(() => { relay.close(); one(); });
    }
    // (text/plain: a CORS-simple request. 409: a record of it is there already — this invite's, the tag being
    // unguessable without the Offer. Kept with the invite whenever it answers: the link may be out already.)
    if (atWorker) fetch(`${PUSH.base}/o/${hex(tag)}`, { method: 'POST', body: JSON.stringify(ev), signal: AbortSignal.timeout(10_000) })
      .then(async x => {
        if (!x.ok && x.status !== 409) return;
        ok.add('worker'); worker = true;
        await db.update<Offer>('offers', o.id, c => c && { ...c, shortWorker: true });
      }, () => {}).finally(one);
  });
  await db.log({ ev: 'invite', msg: `short-link record on ${ok.size} of ${ops} operators` });
  return short ? { short, worker } : null;
}

/** Gives a stored Offer its short link, and publishes its record again every 12 h while it is open and not taken; then
 *  sends its rematch note if one waits for the link (noteRematch). One try at a time. */
const shortening = new Map<string, Promise<void>>();
export function shorten(offerId: string): Promise<void> {
  if (!shortening.has(offerId)) shortening.set(offerId, shortenNow(offerId).finally(() => shortening.delete(offerId)));
  return shortening.get(offerId)!;
}
const REPUBLISH = 12 * 3600e3;
async function shortenNow(offerId: string): Promise<void> {
  const o = await db.get<Offer>('offers', offerId);
  if (!o?.state || o.expires < now() || o.superseded) return;
  const due = !o.short || now() - (o.shortAt ?? 0) >= REPUBLISH;
  if (!due && !o.rematchIn) return;
  // (Taken by as many as it allows: nothing more to find it by.)
  if (o.max && (await db.all<Game>('games')).filter(g => g.offer === offerId && !g.declined).length >= o.max) return;
  if (due) {
    const p = await publishShort(o);
    if (!p) return;
    await db.update<Offer>('offers', offerId, c => c && { ...c, short: p.short, shortAt: now(), shortWorker: c.shortWorker || p.worker || undefined });
    send({ t: 'changed' });
  }
  // (A rematch invite waiting for its short link goes now.)
  await noteRematch(offerId);
}

/** The Offer behind a short link: 'offline' when no relay answered, 'gone' when none holds it, null for a damaged k. */
export async function fetchShort(s: string): Promise<Invite | null | 'unknown-list' | 'offline' | 'gone' | 'newer'> {
  let k: Uint8Array;
  try { k = unb64url(s); } catch { return null; }
  if (k.length !== 16) return null;
  const r = await referee();
  const { tag, key } = linkKeys(r, k);
  let answered = false;
  /** A candidate record's Offer and ruleset — only the link's (its LinkId is k). */
  const open = (e: NostrEvent) => {
    try {
      const body = unb64(decrypt(r, key, e.content)), offer = unlp(body).slice();
      if (sameBytes(linkId(r, offer), k)) return { offer, ruleset: body.slice(lpLen(body)) };
    } catch { /* not ours */ }
    return null;
  };
  const atRelay = BUILD_RELAYS.map(async ({ url }) => {
    const relay = new Relay(url);
    try {
      let until: number | undefined;
      for (let page = 0; page < 5; page++) {
        const { events, complete } = await relay.query([{ kinds: [KIND], '#o': [hex(tag)], limit: 100, ...(until ? { until } : {}) }], 6000);
        answered ||= complete || events.length > 0;
        for (const e of events as NostrEvent[]) { const x = open(e); if (x) return x; }
        if (events.length < 100) break;
        until = Math.min(...(events as NostrEvent[]).map(e => e.created_at)) - 1;
      }
    } finally { relay.close(); }
    throw new Error('not here');
  });
  // The Worker's copy beside the relays' (publishShort).
  const atWorker = PUSH.worker ? [(async () => {
    const res = await fetch(`${PUSH.base}/o/${hex(tag)}`, { cache: 'no-store', signal: AbortSignal.timeout(8000) });
    // (Its 404 alone says nothing: relays may hold the record the Worker never took.)
    answered ||= res.ok;
    const x = res.ok ? open(await res.json() as NostrEvent) : null;
    if (x) return x;
    throw new Error('not here');
  })()] : [];
  const found = await Promise.any([...atRelay, ...atWorker]).catch(() => null);
  if (!found) return answered ? 'gone' : 'offline';
  return readInvite(found.offer, found.ruleset);
}

/** A self-contained invite link's fragment (the Offer's bytes). */
export async function parseInvite(s: string): Promise<Invite | null | 'unknown-list' | 'offline' | 'newer'> {
  let b: Uint8Array;
  try { b = unb64url(s); } catch { return null; }
  return readInvite(b);
}

/** An invite: its Offer, and the ruleset its short-link record carried (else this build's two are tried). A damaged
 *  link (the Offer unreadable) is null; one whose ruleset this build neither carries nor ships, 'newer'. */
async function readInvite(offer: Uint8Array, carried?: Uint8Array): Promise<Invite | null | 'unknown-list' | 'offline' | 'newer'> {
  let version: number;
  try { version = RF.protocolVersion(offer); } catch { return null; }
  const r = await refereeFor(version).catch(() => null);
  if (!r) return 'newer';
  // (Read first without a ruleset: an Offer that doesn't read is damaged, not newer.)
  try { RF.readOffer(r, Math.round(now()), offer); } catch (e) { return status(e) === 5 ? 'newer' : null; }
  let sum: RF.OfferSummary | null = null, ruleset: Uint8Array | null = null;
  for (const rs of [...(carried?.length ? [Uint8Array.from(carried)] : []), ...rulesets()]) {
    try { sum = RF.readOffer(r, Math.round(now()), offer, rs); ruleset = rs; break; }
    catch (e) { if (status(e) !== 1) return status(e) === 5 ? 'newer' : null; }
  }
  if (!sum || !ruleset) return 'newer';
  const terms = readOfferTerms(sum.terms);
  if (!terms) return null;
  const relays = await relaysOf(terms.r);
  if (relays === 'offline' || relays === 'unknown-list') return relays;
  const h = sum.handicap ? { pts: Math.abs(sum.handicap) / 2, to: sum.handicap > 0 ? 'taker' : 'inviter' } as Handicap : undefined;
  return {
    offer, ruleset, version, o: hex(sum.offerId), k: hex(sum.inviterKey), inviter: hex(sum.inviter), n: cleanName(terms.n), l: terms.l,
    r: relays.slice(0, 12), x: sum.expires, s: terms.s, t: [sum.tc.limit / 1000, sum.tc.bank / 1000], m: terms.m, h, expired: sum.expired,
    even: evenLuck(ruleset),
  };
}

/** Extracts the Offer bytes from a game state blob (version ‖ me ‖ lp(Offer) in crates/referee game.rs). */
function offerFromState(state: Uint8Array): Uint8Array | null {
  try {
    const rd = new RF.R(state);
    rd.varint();
    rd.u8();
    return rd.bytes();
  } catch { return null; }
}

/** Local lookup for `#j=<s...>`: matches a short link's 16-byte `k` or a self-contained Offer against every game in
 *  IDB (both seats, existing and restored games, offline too) without hitting relays. Prefers non-declined games. */
export async function findGameByInvite(s: string): Promise<string | null> {
  let b: Uint8Array;
  try { b = unb64url(s); } catch { return null; }
  const r = await referee();
  let k: Uint8Array;
  try { k = b.length === 16 ? b : linkId(r, b); } catch { return null; }
  const matches: Game[] = [];
  for (const g of await db.all<Game>('games')) {
    if (!g.state) continue;
    const offer = offerFromState(g.state);
    if (offer && sameBytes(linkId(r, offer), k)) matches.push(g);
  }
  matches.sort((a, b) => Number(!!a.declined) - Number(!!b.declined) || Number(!!b.shown) - Number(!!a.shown) || b.updated - a.updated);
  return matches[0]?.id ?? null;
}

/** One of my own invites (from this device, or another of mine: the inviter identity is mine). */
export const ownInvite = async (i: Invite) => i.inviter === await identityPk() || !!(await db.get<Offer>('offers', i.o));

const granted = () => typeof Notification !== 'undefined' && Notification.permission === 'granted';

/** Asks the service worker to register (with its pushManager, inside waitUntil). Never awaited by an invite or Accept:
 *  the topics are derived and named whether or not this device has registered yet (DESIGN §5). */
export async function registerPush(force = false): Promise<void> {
  if (!granted()) return;
  (await navigator.serviceWorker.ready).active?.postMessage({ t: 'register', force });
}

// ---- Accepts -------------------------------------------------------------------------------------------------------

/** Accepts an invite: the taker's game, its Accept signed only now, about to be published (DESIGN §6). The same player
 *  accepting again from another browser or device adopts its earlier Accept found on relays (one per-game key). */
export async function accept(i: Invite, name: string): Promise<Game> {
  const myName = clampName(name);
  const existing = (await db.all<Game>('games')).find(g => g.offer === i.o && !g.host);
  if (existing) return existing;
  if (await ownInvite(i)) throw new Error('This is your own invite (made on this device or another of yours): send it to the person you want to play.');
  if (i.expired) throw new Error('This invite has expired.');
  // Signed only when about to publish (ops.rs Accept: an Accept no relay took is discarded, never re-signed later).
  if (navigator.onLine === false) throw new Error('You’re offline: connect to the internet to accept.');
  const r = await refereeFor(i.version);
  const me = await identity();
  const relays: RelayRef[] = i.r.map(([url, op, sw]) => ({ url, op, sw: sw || undefined }));
  // (Only for an identity that may live elsewhere too — restored, phrase shown, saved to a passkey: a fresh one never
  // exported can't have accepted anywhere, and the lookup costs the tap-to-rack a round of relay connections.)
  const exported = await isExported();
  let state: Uint8Array | undefined, event: NostrEvent | undefined, adopted = false;
  if (exported) {
    try {
      const pre = RF.join(r, me, i.offer, i.ruleset);
      const mine = hex(RF.view(r, me, Math.round(now()), pre).keys[1]);
      const prior = /^0+$/.test(mine) ? null : await ownAccept(i, mine, relays);
      if (prior) { const t = Math.round(now()); state = RF.apply(r, me, t, t, pre, prior).state; event = prior; adopted = true; }
    } catch (e) { await db.log({ ev: 'accept', msg: 'own-Accept lookup: ' + String(e).slice(0, 100) }); }
  }
  if (!state || !event) {
    const ep = await myEndpoints();
    // The user agent only for the soak (its report names the device); never to a friend.
    const terms = acceptTerms({ n: myName, ep: ep.length ? ep : undefined, ios: await standaloneIos() ? 1 : undefined, fcm: await onFcm() ? 1 : undefined, np: await mailboxOnly() ? 1 : undefined, ua: i.s ? navigator.userAgent.slice(0, 200) : undefined });
    const step = RF.accept(r, me, Math.round(now()), terms, i.offer, i.ruleset);
    state = step.state; event = step.event;
  }
  const v = RF.view(r, me, Math.round(now()), state);
  const g0 = gameFrom(v, state, { relays, myTopic: await myTopic('topic'), created: now(), myName, oppEps: i.l ? [i.l] : undefined });
  const g = { ...g0, nick: await knownNick(g0.oppIdentity) };
  await commit(g, event, 'join', adopted);
  // (My topic registered at once: the inviter's first move may come by push, or wait in that mailbox for my next read.)
  registerPush().catch(() => {});
  registerMailbox().catch(() => {});
  if (adopted) await db.log({ game: g.id, ev: 'accept', msg: 'adopted this player’s earlier Accept' });
  // Her rematch invite, taken: no longer offered on the games it came in, nor my crossing invites sent in them.
  for (const old of await db.all<Game>('games')) if (old.oppIdentity === g.oppIdentity && old.id !== g.id) {
    if (old.rematch) await db.update<Game>('games', old.id, c => c && { ...c, rematch: undefined });
    for (const o of await db.all<Offer>('offers')) if ((o.sentIn ?? o.rematchIn) === old.id && !o.superseded) await db.update<Offer>('offers', o.id, c => c && { ...c, superseded: true });
  }
  return g;
}

/** An Accept this player's per-game key already signed, on the invite's relays or the build's (settles once two relays
 *  answered with none, 2.5 s at most). */
async function ownAccept(i: Invite, myKey: string, relays: RelayRef[]): Promise<NostrEvent | null> {
  const urls = [...new Set([...relays, ...BUILD_RELAYS].map(r => r.url))];
  const found: NostrEvent[] = [];
  const open_: Relay[] = [];
  await new Promise<void>(res => {
    let answered = 0;
    const t = setTimeout(res, 2500);
    const settle = () => { if (found.length || answered >= Math.min(2, urls.length)) { clearTimeout(t); res(); } };
    for (const url of urls) {
      const relay = new Relay(url);
      open_.push(relay);
      relay.query([{ kinds: [KIND], authors: [myKey], '#p': [i.k], limit: 20 }], 2500).then(({ events, complete }) => {
        for (const e of events as NostrEvent[]) if (!found.some(f => f.id === e.id)) found.push(e);
        if (complete) answered++;
        settle();
      }, () => {});
    }
  });
  for (const r of open_) r.close();
  return found.sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1))[0] ?? null;
}

// ---- moves and declarations ------------------------------------------------------------------------------------------

/** The own event, the game and the outbox entry land together; then the pool publishes and the service worker decides
 *  the push. Timers are parked after (the backstop once the move is on relays: timers.ts wanted). */
async function commit(g: Game, e: NostrEvent, kind: OutEntry['kind'], adopted = false) {
  const entry: OutEntry = { ...makeEntry(g, e, kind), ...(adopted ? { push: { skip: 'adopted: pushed by the device that signed it' } } : {}) };
  await db.txn(['events', 'games', 'outbox', 'log'], async tx => {
    tx.put('events', ownEvent(e, g.id, kind));
    tx.put('games', keep(await tx.get<Game>('games', g.id), g));
    tx.put('outbox', entry);
    tx.put('log', { t: Date.now(), game: g.id, ev: 'queued', kind, hash: e.id, seq: g.seq });
  }, true);
  afterCommit(g.id);
}

function afterCommit(game: string) {
  send({ t: 'outbox' });
  send({ t: 'changed', game });
  // (Committed as the page hides — the even-luck wait's plain draw: the worker publishes it too; `signed`: Background
  // Sync registered now in case the app is swiped away before pagehide.)
  handOver(typeof document !== 'undefined' && document.visibilityState === 'hidden', false, true);
  parkAll().catch(() => {});
  closeNotifications(game).catch(() => {});
}

/** {flush} to the service worker: it decides pushes; `hidden`, it also publishes (this page's sockets may die). With no
 *  active worker yet (a first visit's Accept, before it activates) the page pushes itself (each push is claimed
 *  atomically: push.ts). */
export function handOver(hidden = false, reconnected = false, signed = false) {
  // Posted straight to the controller when hiding or committing: a closing page rarely lives long enough for
  // getRegistration() to answer.
  const c = hidden || signed ? navigator.serviceWorker?.controller : null;
  c?.postMessage({ t: 'flush', hidden, reconnected });
  (navigator.serviceWorker?.getRegistration('/') ?? Promise.resolve(undefined)).then(r => {
    // (No network, or none that works: Chrome wakes the worker once there is one, and again some minutes later while anything
    // is left, this app closed or not — sw.ts `sync`. Background Sync is Chromium's; elsewhere the next open sends it.)
    if (hidden || signed || offline()) (r as { sync?: { register(tag: string): Promise<void> } } | undefined)?.sync?.register('outbox').catch(() => {});
    return c ? undefined : r?.active ? r.active.postMessage({ t: 'flush', hidden, reconnected }) : pushAll(reconnected);
  }).catch(() => {});
}

/** A friend game's accounting (DESIGN §6b): the module and leave table its Offer names, with its ruleset and graph —
 *  for steering, a game naming none steers through this build's. */
function accOf(g: Game, v: RF.View): Acc {
  const named = g.acc ?? { module: ACCOUNTING, leaves: shaOf(LEXICON.leaves) };
  return { ...named, graph: g.lexicon === shaOf(LEXICON.graph) ? LEXICON.graph : g.lexicon, leaves: named.leaves === shaOf(LEXICON.leaves) ? LEXICON.leaves : named.leaves, ruleset: v.ruleset };
}

/** What steerChoice runs on, LOADed ahead: a word drafted on her turn is confirmed within a second of her move. */
export async function loadSteering(gameId: string): Promise<void> {
  const g = await db.get<Game>('games', gameId);
  if (!g?.state) return;
  const v = await viewOf(g);
  if (evenLuck(v.ruleset) && v.bag >= 2) await engine({ op: 'accLoad', acc: accOf(g, v) });
}

/** Even luck's choice bit for my move (DESIGN §6b; unverified): the referee's Steer gives the two blocks, the game so
 *  far and the luck key, which go straight to the engine worker's accounting module — the opponent's rack is in them,
 *  so they never become UI state. STEER even without a choice (a pass, one block: 0), which settles its balance ahead
 *  of the next. A move the referee refuses throws its RefereeError (no steering failure: the move fails as it is). */
export async function steerChoice(gameId: string, m: RF.Move): Promise<0 | 1> {
  const g = await db.get<Game>('games', gameId);
  if (!g?.state) throw new Error('no such game');
  const r = await refFor(g, true);
  const v = await viewOf(g, r);
  if (!evenLuck(v.ruleset)) return 0;
  const me = await identity();
  RF.move(r, me, Math.round(now()), g.state, m, true, 0);
  const s = RF.steer(r, me, g.state, m);
  const exchanged = 'exchange' in m ? Uint8Array.from(m.exchange) : new Uint8Array();
  return await engine<0 | 1>({ op: 'accSteer', acc: accOf(g, v), input: steerInput(RF.encodeMove(m), exchanged, s.blocks, s.transcript, s.key) });
}

/** Each side's draw luck in a finished game, points, mine and hers (DESIGN §6b): the referee's Deal valued by the
 *  accounting module the Offer named, computed once and kept with the game — then its even-luck choices re-checked
 *  (CHECK, in the background: kept as Game.check, logged; DESIGN §6: no cheat note in the beta — a choice of 1 the
 *  steering doesn't make offers Report a problem). Null while it can't be (not over, a
 *  play awaiting Check without the word list here, too few moves) or when the game names no accounting. */
const lucks = new Map<string, Promise<{ me: number; opp: number } | null>>();
export function luckOf(gameId: string): Promise<{ me: number; opp: number } | null> {
  // (One computation at a time per game: the rematch card asks for the head start and the head-to-head at once.)
  let p = lucks.get(gameId);
  if (!p) { p = gameLuck(gameId).finally(() => lucks.delete(gameId)); lucks.set(gameId, p); }
  return p;
}
async function gameLuck(gameId: string): Promise<{ me: number; opp: number } | null> {
  const g = await db.get<Game>('games', gameId);
  if (!g?.state || !g.terminal || g.terminal.provisional || g.declined || !g.acc) return null;
  // (Kept, with its re-check done — or under way: CHECK takes longer, and a page may close before it ends.)
  if (g.luck && (g.check || !g.even || rechecking.has(gameId))) return g.luck;
  await checkGame(gameId);
  const x = await db.get<Game>('games', gameId);
  if (!x) return null;
  const r = await refFor(x, true);
  const v = await viewOf(x, r);
  if (v.moves.length < 2) return null;
  const d = RF.deal(r, await identity(), x.state);
  const acc = accOf(x, v);
  let l = x.luck;
  if (!l) {
    const sums = await engine<number[]>({ op: 'accLuck', acc, input: luckInput(d.transcript, d.luck) });
    // The module counts seats in turn order (the starter first).
    const bySeat = d.starter === 0 ? sums : [sums[1], sums[0]];
    const kept = { me: bySeat[v.me], opp: bySeat[1 - v.me] };
    await db.update<Game>('games', gameId, c => c && { ...c, luck: kept });
    l = kept;
  }
  if (evenLuck(v.ruleset) && !x.check && !rechecking.has(gameId)) {
    rechecking.add(gameId);
    recheck(gameId, acc, d, 1 - v.me).catch(e => db.log({ game: gameId, ev: 'check', msg: String((e as Error)?.message ?? e).slice(0, 100) })).finally(() => rechecking.delete(gameId));
  }
  return l;
}
const rechecking = new Set<string>();
async function recheck(gameId: string, acc: Acc, d: RF.Deal, her: number) {
  const c = await engine<Check>({ op: 'accCheck', acc, input: checkInput(d.transcript, d.luck, d.choices) });
  // Turn i is the starter's when i is even (the transcript's turn order).
  const hers = c.differ.filter(x => (x.turn % 2 === 0 ? d.starter : 1 - d.starter) === her);
  const check = { checked: c.checked, ones: hers.filter(x => d.choices[x.turn]?.choice === 1).length, zeroGain: hers.filter(x => d.choices[x.turn]?.choice === 0).reduce((s, x) => s + x.gain, 0) };
  await db.update<Game>('games', gameId, x => x && { ...x, check });
  if (c.differ.length) await db.log({ game: gameId, ev: 'check', msg: `${c.differ.length} of ${c.checked} choices differ`, ones: check.ones, zeroGain: check.zeroGain });
}

/** The most head start a suggestion gives (DESIGN §6b "capped"), points. */
const HEAD_CAP = 150;

/** DESIGN §6b: the head start to suggest in a new game against this opponent (their identity, whichever seat they had):
 *  from the last 8 games with them decided by the board (a resignation or timeout says little of skill), each margin
 *  with its head start added back and its luck taken out (above the level gate) — the engine's suggested_handicap, shrunk toward 0 by
 *  n/(n + 3) and capped. Points to the friend (negative: to me), and how many games it rests on. */
export async function suggestHeadStart(oppIdentity: string): Promise<{ pts: number; n: number }> {
  const margins: number[] = [], handicaps: number[] = [], luck: number[] = [];
  const decided = (await db.all<Game>('games')).filter(g => g.kind === 'friend' && g.oppIdentity === oppIdentity && g.terminal && !g.terminal.provisional && !g.declined && [0, 6, 7, 8].includes(g.terminal.end))
    .sort((a, b) => (b.headAt ?? 0) - (a.headAt ?? 0));
  for (const g of decided) {
    if (margins.length === 8) break;
    // (A game of a few passes says nothing of skill: at least four plays.)
    const v = await viewOf(g).catch(() => null);
    if (!v || v.moves.filter(m => m.word).length < 4) continue;
    // Below the level gate the raw margin (DESIGN §6b: luck-adjusting weak play adds noise), else net of luck.
    const gate = leveled(g.terminal!.scores);
    const l = gate ? await luckOf(g.id).catch(() => null) : null;
    if (gate && !l) continue;
    // From my side as the next game's inviter (A): my margin, the head start the friend had, my luck less theirs.
    const sign = g.host ? 1 : -1;
    margins.push(sign * g.terminal!.margin);
    handicaps.push(sign * (g.handicap ?? 0));
    luck.push(l ? (l.me - l.opp) * 1000 : 0);
  }
  if (!margins.length) return { pts: 0, n: 0 };
  const halves = await engine<number>({ op: 'handicap', margins, handicaps, luck, cap: 2 * HEAD_CAP });
  return { pts: Math.trunc(halves / 2), n: margins.length };
}

/** DESIGN §6b: the head-to-head with this opponent (their identity, whichever seat they had): wins, losses, ties, and
 *  the luck-adjusted record — a game decided on the board counted by its margin after each side's luck, net of the head
 *  start (far less variance than W–L); one decided off it (a resignation, a timeout, a decline: walking away is a loss)
 *  with too few plays or below the level gate, as it ended. Null before any. */
export async function headToHead(oppIdentity: string): Promise<{ w: number; l: number; t: number; aw: number; al: number; at: number; adj: number } | null> {
  // (`adj`: how many games luck adjusted — the record says "luck-adjusted" only then.)
  const r = { w: 0, l: 0, t: 0, aw: 0, al: 0, at: 0, adj: 0 };
  for (const g of await db.all<Game>('games')) {
    const o = g.kind === 'friend' && g.oppIdentity === oppIdentity && !g.declined ? outcome(g) : undefined;
    if (!o || o === 'none') continue;
    r[o === 'won' ? 'w' : o === 'lost' ? 'l' : 't']++;
    let by = o;
    // (A game of a few passes says nothing of skill — at least four plays, as for the head start — nor its rack luck;
    // below the level gate, DESIGN §6b, it counts as it ended.)
    const l = [0, 6, 7, 8].includes(g.terminal!.end) && leveled(g.terminal!.scores) && ((await viewOf(g).catch(() => null))?.moves.filter(m => m.word).length ?? 0) >= 4 ? await luckOf(g.id).catch(() => null) : null;
    if (l) { r.adj++; const s = (g.host ? 1 : -1) * (g.terminal!.margin + (g.handicap ?? 0)) / 2 - (l.me - l.opp); by = s > 0 ? 'won' : s < 0 ? 'lost' : 'tie'; }
    r[by === 'won' ? 'aw' : by === 'lost' ? 'al' : 'at']++;
  }
  return r.w + r.l + r.t ? r : null;
}

/** Paths under the origin (`e/…`, `d/…`) of the accounting modules and leave tables unfinished games name that aren't
 *  this build's (DESIGN §6b: a game runs on its own for life — precached so a game goes on offline after a deploy). */
export async function ownTables(): Promise<string[]> {
  const named = [...(await db.all<Game>('games')).filter(g => !over(g) && !g.declined).map(g => g.acc),
    ...(await allGames()).filter(g => !g.over).map(g => g.acc)];
  const out = new Set<string>();
  for (const a of named) {
    if (!a) continue;
    if (a.module !== ACCOUNTING) out.add('e/' + accountingPath(a.module));
    if (a.leaves !== shaOf(LEXICON.leaves)) out.add('d/' + await pinnedPath(a.leaves).catch(() => ''));
  }
  return [...out].filter(p => !p.endsWith('/'));
}

/** A friend game's tables for the engine's review: its word graph by hash, the leave table its Offer named (else this
 *  build's), and the bots' vocabulary when the graph is this build's. */
export const friendLex = (g: Pick<Game, 'lexicon' | 'acc'>): Lex => {
  const leaves = !g.acc || g.acc.leaves === shaOf(LEXICON.leaves) ? LEXICON.leaves : g.acc.leaves;
  return g.lexicon === shaOf(LEXICON.graph) ? buildLex(leaves) : { graph: g.lexicon, bots: '', leaves };
};

/** Plays a move (the confirm step done): checked, signed and committed. `choice`: even luck's block (0 under uniform
 *  draws); `it`: the confirmed intent it completes (deleted in the commit) — undefined, nothing signed, when the service
 *  worker took it first. Throws the referee's status (9: illegal or not a word; 11: the word list or an opponent play's
 *  check; 8: not my turn, over, or late under a claim). */
export async function play(gameId: string, m: RF.Move, choice: 0 | 1 = 0, it?: Intent): Promise<NostrEvent | undefined> {
  return withGame<NostrEvent>(gameId, async g => {
    // The confirmed intent (intent.ts) gone: the service worker signed it (drawn plainly) — nothing more to sign here.
    if (it && !(await stillIntent(it))) return null;
    const r = await refFor(g, true);
    // Her plays applied unchecked (no word list then) are checked first: the move builds on a checked chain.
    const checked = g.flags & RF.Flag.unchecked ? RF.check(r, await identity(), g.state).state : g.state;
    const res = RF.move(r, await identity(), Math.round(now()), checked, m, false, choice);
    const step = res.step!;
    const next = await withState({ ...g, rolledBack: undefined, unsent: undefined }, step.state, r, 'me');
    return { g: next, out: [makeEntry(next, step.event, 'move', { seq: g.seq })], own: [ownEvent(step.event, g.id, 'move')], kvDel: it ? [intentKey(gameId)] : undefined, log: { ev: 'queued', kind: 'move', hash: step.event.id, seq: g.seq }, value: step.event };
  }, true).then(e => { if (e) afterCommit(gameId); return e; });
}

/** The move's checks only (the confirm step's): the game they passed on (its head and seq: what a confirmed intent
 *  answers, intent.ts), or the referee's status thrown. */
export async function dryRun(gameId: string, m: RF.Move): Promise<Game> {
  await checkGame(gameId);
  const g = await db.get<Game>('games', gameId);
  if (!g) throw new Error('no such game');
  RF.move(await refFor(g, true), await identity(), Math.round(now()), g.state, m, true);
  return g;
}

/** Declarations (DESIGN §6–§7): resign, abort (decline / withdraw before the inviter's first move), claim, concede,
 *  end now (both seats' at one position), END after the scoreless turns. Before anything but a claim the game's events
 *  are fetched and applied (Declare's host rule: a resignation or decline is final at its position, so a stale device
 *  mustn't sign over what was played): `sync` must answer that a relay gave the whole game, else nothing is signed. */
export async function declare(gameId: string, what: number, check?: () => Promise<void>): Promise<void> {
  // (ops.rs Declare: the game fetched first — a move of my other device's may already have decided it — from relays of
  // 2 operators, as max takers; `check` then looks at what it brought.)
  const g0 = await db.get<Game>('games', gameId), must = await isExported() || what === RF.Declare.surplus || what === RF.Declare.switched;
  if (what !== RF.Declare.claim && !(g0 && await Promise.race([fetchedWhole(g0).catch(() => false), new Promise<boolean>(r => setTimeout(() => r(false), must ? 10_000 : 3000))])) && must)
    throw new Error(offline() ? 'This can’t be sent safely right now: try again when you’re online.' : 'This can’t be sent safely from here: this connection doesn’t reach your games’ relays. Try again on another one.');
  await check?.();
  const once = what === RF.Declare.concede || what === RF.Declare.surplus || what === RF.Declare.switched;
  const e = await withGame<NostrEvent>(gameId, async g => {
    const r = await refFor(g, what === RF.Declare.claimEnd);
    const step = RF.declare(r, await identity(), Math.round(now()), g.state, what);
    const next = await withState(g, step.state, r, 'me');
    return { g: next, out: [{ ...makeEntry(next, step.event, 'declare', { seq: what === RF.Declare.claimEnd ? g.seq : undefined }), once: once || undefined }], own: [ownEvent(step.event, g.id, 'declare')], log: { ev: 'queued', kind: 'declare', what, hash: step.event.id }, value: step.event };
  }, what === RF.Declare.claimEnd);
  if (e) afterCommit(gameId);
}

/** DESIGN §7 "giving time": no claim offered or made before `now + ms`, and she is told (a note, pushed: a promise
 *  her app shows, never a rule). */
export async function giveTime(gameId: string, ms: number): Promise<void> {
  const until = Math.round(now() + ms);
  const ok = await withGame<boolean>(gameId, async g => {
    const r = await refFor(g);
    const ev = RF.note(r, await identity(), Math.round(now()), g.state, notePayload({ give: until }));
    return { g: { ...g, snoozed: Math.max(g.snoozed ?? 0, until) }, out: [{ ...makeEntry(g, ev, 'note'), once: true }], log: { ev: 'queued', kind: 'note', hash: ev.id, why: 'time given' }, value: true };
  });
  if (ok) afterCommit(gameId);
}

/** A chat line (DESIGN §7c, chat.ts) as a note: not pushed (it comes live, or with her next catch-up), kept with the game
 *  here at once. */
export async function sendChat(gameId: string, text: string): Promise<void> {
  const c = chatText(text);
  if (!c) return;
  // (The line and its `noted` mark land with the note: a copy of it coming back from a relay is taken as seen.)
  await withGame<NostrEvent>(gameId, async g => {
    const r = await refFor(g);
    const ev = RF.note(r, await identity(), Math.round(now()), g.state, notePayload({ c }));
    return { g, out: [{ ...makeEntry(g, ev, 'note'), once: true, push: { skip: 'chat' } }], noted: 'noted:' + ev.id, chat: { line: { id: ev.id, mine: true, text: c, at: ev.created_at * 1000 }, muted: false, here: true }, log: { ev: 'queued', kind: 'note', hash: ev.id, why: 'chat' }, value: ev };
  });
}

/** A rematch invite, sent in the finished game as a pushed note (her game screen offers it: DESIGN §6b's rematch, one
 *  tap for her) — by its short link (a self-contained one outgrows a note's 512 bytes): now if its record is up, else
 *  by the try that puts it up (shortenNow: an open, the network's return). */
export async function sendRematch(gameId: string, offerId: string): Promise<void> {
  await db.update<Offer>('offers', offerId, c => c && !c.sentIn ? { ...c, rematchIn: gameId } : undefined);
  send({ t: 'changed' });
  await shorten(offerId);
  // (A try already under way may have looked before this one was set.)
  await noteRematch(offerId);
}

/** An Offer's rematch note, once its short link is up — once (its lock: a page's send and a later try's never both). */
async function noteRematch(offerId: string): Promise<void> {
  if (!(await db.get<Offer>('offers', offerId))?.rematchIn) return;
  await navigator.locks.request('rematch:' + offerId, async () => {
    const o = await db.get<Offer>('offers', offerId);
    const gameId = o?.rematchIn;
    if (!o?.short || !gameId || o.sentIn || o.superseded || o.expires < now()) return;
    // (Taken already — by its link sent another way: the note would offer what's gone.)
    if ((await db.all<Game>('games')).some(g => g.offer === offerId && !g.declined)) {
      await db.update<Offer>('offers', offerId, c => c && { ...c, rematchIn: undefined });
      return;
    }
    const ok = await withGame<boolean>(gameId, async g => {
      const r = await refFor(g);
      const ev = RF.note(r, await identity(), Math.round(now()), g.state, notePayload({ rm: '#j=' + o.short }));
      return { g, out: [{ ...makeEntry(g, ev, 'note'), once: true }], log: { ev: 'queued', kind: 'note', hash: ev.id, why: 'rematch invite' }, value: true };
    });
    if (ok) { await db.update<Offer>('offers', offerId, c => c && { ...c, sentIn: gameId, rematchIn: undefined }); afterCommit(gameId); }
  });
}

/** A page opening a game with its word list: plays applied unchecked are checked now (Check), refused ones shown. */
export async function checkGame(gameId: string): Promise<void> {
  const g0 = await db.get<Game>('games', gameId);
  if (!g0?.state || !(g0.flags & RF.Flag.unchecked)) return;
  await withGame(gameId, async g => {
    if (!g.state || !(g.flags & RF.Flag.unchecked)) return null;
    const r = await refFor(g, true);
    const res = RF.check(r, await identity(), g.state);
    const next = await withState(g, res.state, r, 'me');
    // Refused for good (a non-word): counted once, and later copies skipped (apply.ts).
    const fresh = res.refused.map(x => hex(x.id)).filter(id => !g.refusedIds?.includes(id));
    return { g: { ...next, refused: (g.refused ?? 0) + fresh.length, refusedIds: [...(g.refusedIds ?? []), ...fresh].slice(-20) }, log: fresh.length ? { ev: 'refused', n: fresh.length, why: 'check' } : undefined };
  }, true);
}

// ---- share-move links (DESIGN §5) ------------------------------------------------------------------------------------

/** My chain events since her last move, in a link (the no-push fallback; any device's, from the view): the referee's
 *  Share — a taker's Accept with its opening move while she hasn't moved. */
export async function shareLink(gameId: string): Promise<string | null> {
  const g = await db.get<Game>('games', gameId);
  if (!g?.state) return null;
  const r = await refFor(g);
  const v = await viewOf(g, r);
  const last = v.moves.map(m => m.seat).lastIndexOf(1 - v.me);
  const ids = v.moves.slice(last + 1).filter(m => m.seat === v.me && hex(m.id) !== g.withheld?.id).map(m => m.id);
  if (last < 0 && v.me === 1) {
    const accept = v.accept ? v.accept.id : (await db.all<StoredEvent>('events', 'game', gameId)).find(e => e.kind === 'join')?.id;
    if (accept) ids.unshift(typeof accept === 'string' ? unhex(accept) : accept);
  }
  if (!ids.length) return null;
  return `${location.origin}/#m=${b64url(RF.share(r, await identity(), g.state, ids))}`;
}
