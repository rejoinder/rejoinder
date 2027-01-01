// The self-index (DESIGN §7b): one addressable record per game — the referee's Record of its state, encrypted to self
// (SelfKey) and signed by the store key under an opaque `d` tag (SelfTag "game") — so this player's other devices and a
// restore find every game. Reads (indexSync: the page's) keep a cursor per relay; a copy of a game held here merges in
// with Rebuild, one this device lacks is imported; writes (writePass; the service worker's too: a game's first and end
// records, no page open) merge every copy first and publish only to relays whose copy differs. A record's first byte is
// its protocol version (< 0x80); bytes ≥ 0x80 are left for app record types (bot games, friends — not yet), skipped by
// this build.
import * as RF from '../../crates/referee/js/referee.ts';
import * as db from './db';
import { send } from './bus';
import { now, nowS, sampleClock, clockOffset } from './clock';
import { identity, myTopic, topicFor, exported, mailKey, onIdentityReset } from './keys';
import { referee, refereeFor, encrypt, decrypt, sign, verify, type NostrEvent } from './referee';
import { BUILD, BUILD_RELAYS, PAST_LISTS, KIND, SELF_KIND, PUSH, type RelayRef } from './config';
import { WORKER_TOPICS, WORKER_TAKEN, WORKER_FORGOT, underWay, registerNow } from './register';
import { parkAll } from './timers';
import { gameFrom, readAck, readNote, readOfferTerms, readAcceptTerms, cleanName, over, type Game, type Offer } from './model';
import { refFor, viewOf, withGame, withState, knownNick, leftChain, settleOwn, answered, rebuildGame } from './apply';
import { Relay, type Filter } from './relay';
import { wholeGame, readMailbox } from './sync';
import { targets, relaysOf, FUTURE, type OutEntry } from './outbox';
import { allow, spent } from './caps';
import { b64, unb64, hex, unhex, sameBytes, quorum } from './util';

const sha = async (b: Uint8Array) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', b as BufferSource)));
/** Whether a state holds more than a record's (their records differ). */
const fresher = (r: RF.Referee, st: Uint8Array, rec: Uint8Array) => { try { return !sameBytes(RF.record(r, st), RF.record(r, rec)); } catch { return false; } };

interface Keys { me: Uint8Array; sk: Uint8Array; pk: string; conv: Uint8Array }
async function keysOf(me: Uint8Array): Promise<Keys> {
  const r = await referee();
  const { sk, pk } = RF.storeKey(r, me);
  return { me, sk, pk: hex(pk), conv: RF.selfKey(r, me) };
}
const tagOf = async (k: Keys, gameId: string, label: 'game' | 'offer' = 'game') => hex(RF.selfTag(await referee(), k.me, label, unhex(gameId)));

/** App record type 0x80: one of my open invites (the Offer's bytes, its ruleset and this device's fields for it), so my
 *  other devices hold it too — its Accepts reach them, and they take part in max takers (DESIGN §6). */
const OFFER_TYPE = 0x80;
function offerRecord(o: Offer): Uint8Array {
  const j = new TextEncoder().encode(JSON.stringify({ o: b64(o.offer), rs: b64(o.ruleset), v: o.version, kind: o.kind, myName: o.myName, link: o.link, relays: o.relays, tc: o.tc, max: o.max, handicap: o.handicap, nick: o.nick, sentIn: o.sentIn, rematchIn: o.rematchIn, created: o.created, expires: o.expires }));
  const b = new Uint8Array(1 + j.length); b[0] = OFFER_TYPE; b.set(j, 1); return b;
}
/** An invite from my other device, held here too (its state rebuilt with Join: the inviter's seat, nothing signed) — or
 *  withdrawn there (`cancelOffer`: no expiry), and so let go here. */
async function importOffer(k: Keys, c: Copy): Promise<boolean> {
  let j: { o: string; rs: string; v: number; kind: 'friend' | 'soak'; myName: string; link?: Offer['link']; relays: RelayRef[]; tc: Offer['tc']; max?: number; handicap?: Offer['handicap']; nick?: string; sentIn?: string; rematchIn?: string; created: number; expires: number };
  try { j = JSON.parse(new TextDecoder().decode(c.record.subarray(1))); } catch { return false; }
  if (j.expires && !(j.expires > now())) return false;
  const offer = unb64(j.o), ruleset = unb64(j.rs);
  const r = await refereeFor(j.v);
  const sum = RF.readOffer(r, Math.round(now()), offer, ruleset as Uint8Array<ArrayBuffer>);
  const id = hex(sum.offerId);
  if ((await db.kv.get<Withdrawn>(withdrawnKey(k.pk)))?.[id]) return false;
  if (!j.expires) {
    if (await db.get('offers', id)) { await db.del('offers', id); send({ t: 'changed' }); }
    await noteWithdrawn(k.pk, id, { record: c.record, until: sum.expires * 1000, sent: true });
    return false;
  }
  const state = RF.join(r, k.me, offer, ruleset);
  const o: Offer = { id, kind: j.kind, me: hex(sum.inviterKey), version: j.v, state, offer, ruleset, myName: j.myName, link: j.link, relays: j.relays, tc: j.tc, max: j.max, handicap: j.handicap, nick: j.nick, sentIn: j.sentIn, rematchIn: j.rematchIn, created: j.created, expires: j.expires, ixAt: now(), imported: true };
  const r2 = await db.txn(['kv', 'offers'], async tx => {
    if (await tx.get<string>('kv', 'identity') !== hex(k.me)) return 'switched';
    if (await tx.get('offers', id)) return 'held';
    tx.put('offers', o);
    return 'stored';
  }, true);
  if (r2 === 'switched') throw new SwitchedAway();
  if (r2 !== 'stored') return false;
  await db.log({ ev: 'index', msg: 'an invite from my other device' });
  send({ t: 'changed' });
  return true;
}

/** One record event as read: which relay, its `d`, the decrypted record and its hash. */
interface Copy { relay: string; ev: NostrEvent; d: string; record: Uint8Array; hash: string }
async function open(k: Keys, raw: unknown, relay: string): Promise<Copy | null> {
  const e = raw as NostrEvent;
  if (!e || e.kind !== SELF_KIND || e.pubkey !== k.pk || !Array.isArray(e.tags)) return null;
  const r = await referee();
  if (!verify(r, e)) return null;
  const d = e.tags.find(t => t[0] === 'd')?.[1];
  if (typeof d !== 'string') return null;
  const exp = Number(e.tags.find(t => t[0] === 'expiration')?.[1]);
  if (exp && exp < nowS()) return null;
  try { const record = unb64(decrypt(r, k.conv, e.content)); return { relay, ev: e, d, record, hash: await sha(record) }; } catch { return null; }
}

/** Every record event a filter matches on one relay (pages of 20: up to ~55 KB each), and whether it answered fully. */
async function fetchAll(k: Keys, r: Relay, f: Filter, alive = () => true): Promise<{ copies: Copy[]; complete: boolean; newest: number }> {
  const copies: Copy[] = [];
  let until: number | undefined, complete = true, newest = 0;
  for (let page = 0; page < 50 && alive(); page++) {
    const res = await r.query([{ ...f, limit: 20, ...(until ? { until } : {}) }], 15_000).catch(() => ({ events: [], complete: false }));
    complete &&= res.complete;
    const evs = res.events as NostrEvent[];
    for (const e of evs) { const c = await open(k, e, r.url); if (c) { copies.push(c); newest = Math.max(newest, e.created_at); } }
    if (evs.length < 20) break;
    const oldest = Math.min(...evs.map(e => e.created_at));
    if (until !== undefined && oldest >= until) break;
    until = oldest;
  }
  return { copies, complete, newest };
}

async function withRelays<T>(fn: (rs: Relay[]) => Promise<T>, past = false): Promise<T> {
  const lists = past ? await Promise.all(PAST_LISTS.map(h => relaysOf(h).catch(() => 'offline' as const))) : [];
  const rs = [...new Set([...BUILD_RELAYS.map(x => x.url), ...lists.flatMap(l => typeof l === 'string' ? [] : l.map(x => x[0]))])].map(u => new Relay(u));
  try { return await fn(rs); } finally { for (const r of rs) r.close(); }
}

/** One read per relay, settled once relays of 2 operators (or every operator, if fewer) answered fully and a short grace
 *  passed — a silent relay mustn't hold a restore for its whole timeout; the late ones' answers are left out (their
 *  cursors don't move). `patient`: keep waiting while nothing has been found yet (a restore from an earlier relay list). */
async function readAll(k: Keys, rs: Relay[], f: (r: Relay) => Filter, pre: string[] = [], patient = false): Promise<({ copies: Copy[]; complete: boolean; newest: number } | null)[]> {
  const out: ({ copies: Copy[]; complete: boolean; newest: number } | null)[] = rs.map(() => null);
  const need = Math.min(2, new Set(BUILD_RELAYS.map(x => x.op)).size);
  const ops = new Set<string>(pre);
  let settled = false;
  await new Promise<void>(done => {
    let left = rs.length, grace: ReturnType<typeof setTimeout> | undefined;
    const end = () => { settled = true; clearTimeout(grace); done(); };
    if (!left) end();
    // (A page the read settled without isn't asked: its socket is about to close.)
    rs.forEach((r, i) => fetchAll(k, r, f(r), () => !settled).catch(() => null).then(x => {
      out[i] = x;
      if (x?.complete) ops.add(BUILD_RELAYS.find(b => b.url === r.url)?.op ?? r.url);
      if (ops.size >= need && !grace && (!patient || out.some(y => y?.copies.length))) grace = setTimeout(end, 1500);
      if (!--left) end();
    }));
  });
  return [...out];
}

/** A relay's operator, as `list` names it, else the build's list, else the relay itself. */
const opIn = (list: RelayRef[]) => (u: string) => list.find(x => x.url === u)?.op ?? BUILD_RELAYS.find(x => x.url === u)?.op ?? u;

/** Folds copies into a state with Rebuild, one at a time (Rebuild refuses the whole call for one bad blob: another
 *  game's, malformed); with the last Rebuild's own forks (apply.ts settleOwn). */
function fold(r: RF.Referee, me: Uint8Array, state: Uint8Array | null, copies: Copy[], forks: RF.Fork[] = []): { state: Uint8Array; forks: RF.Fork[] } | null {
  const t = Math.round(now());
  for (const c of copies) {
    try { ({ state, forks } = RF.rebuild(r, me, t, state ? [state, c.record] : [c.record], [])); }
    catch (e) { db.log({ ev: 'index', msg: `a copy refused (${String(e).slice(0, 60)})` }); }
  }
  return state && { state, forks };
}

/** The game's referee with its word list (a Rebuild without it keeps HELD while a flood waits for it), else without
 *  (not here: offline, not served). */
const refWords = (g: { version: number; lexicon: string }) => refFor(g, true).catch(() => refFor(g));

/** Records this build can't read (a newer protocol version, an app type it doesn't know): kept to read again once it can. */
const readable = (v: number) => v === OFFER_TYPE ? Promise.resolve(true) : v < 0x80 && refereeFor(v).then(() => true, () => false);

// ---- reads ---------------------------------------------------------------------------------------------------------

const syncing = new Map<string, { p: Promise<number>; again?: Promise<number> }>();
/** A preview's read, handed to the switch that follows it (no second download). */
export interface Read { pk: string; copies: Copy[]; cursors: Record<string, number> }

/** Reads this player's records written since each relay's cursor (only a player whose identity can be on another
 *  device: exported): merges copies of games held here, imports the rest. One read per identity at a time; every
 *  store checks the identity is still this device's (a switch may come mid-read). Resolves with the games imported. */
export function indexSync(pre?: Read): Promise<number> {
  return (async () => {
    if (!(await db.kv.get('identity')) || !(await exported())) return 0;
    const k = await keysOf(await identity()), running = syncing.get(k.pk);
    // (Asked for while one runs: once more after it — what was written since that one asked is in no other answer.)
    if (running) return running.again ??= running.p.then(() => indexSync(), () => indexSync());
    const p = readIndex(k, pre?.pk === k.pk ? pre : undefined).finally(() => syncing.delete(k.pk));
    syncing.set(k.pk, { p });
    return p;
  })();
}

async function readIndex(k: Keys, pre?: Read): Promise<number> {
  // A build that reads a version an earlier one skipped starts its cursors over — and so, once, does a device holding a
  // game whose state its module can't decode (status 1: a dogfood state from before a format change, DESIGN §4): its
  // record is imported over it (take), and until then it stays as it is.
  const skipped = (await db.kv.get<number[]>('ixSkipped:' + k.pk)) ?? [];
  const broken = await undecodable();
  if (!broken.size) await db.del('kv', 'ixBroken:' + k.pk);
  if ((broken.size && !(await db.kv.get('ixBroken:' + k.pk))) || (skipped.length && (await Promise.all(skipped.map(readable))).some(Boolean))) {
    if (broken.size) await db.kv.set('ixBroken:' + k.pk, true);
    for (const x of BUILD_RELAYS) await db.del('kv', `ix:${k.pk}:${x.url}`);
    await db.del('kv', 'ixSkipped:' + k.pk);
  }
  const all: Copy[] = [...(pre?.copies ?? [])];
  const moved = new Map<string, number>();
  const first = !(await Promise.all(BUILD_RELAYS.map(x => db.kv.get<number>(`ix:${k.pk}:${x.url}`)))).some(n => n);
  return withRelays(async rs => {
    const cursor = new Map<string, number>();
    for (const r of rs) cursor.set(r.url, (await db.kv.get<number>(`ix:${k.pk}:${r.url}`)) ?? 0);
    const ask = rs.filter(r => pre?.cursors[r.url] === undefined);
    for (const r of rs) if (pre?.cursors[r.url] !== undefined) moved.set(r.url, pre.cursors[r.url]);
    // (The preview's complete relays count toward the 2 operators: met already, nothing more is asked.)
    const preOps = BUILD_RELAYS.filter(x => pre?.cursors[x.url] !== undefined).map(x => x.op);
    const need = Math.min(2, new Set(BUILD_RELAYS.map(x => x.op)).size);
    const got = new Set(preOps).size >= need ? [] : await readAll(k, ask, r => ({ kinds: [SELF_KIND], authors: [k.pk], since: Math.max(0, cursor.get(r.url)! - 3600) }), preOps, first);
    ask.forEach((r, i) => { const x = got[i]; if (x) { all.push(...x.copies); if (x.complete) moved.set(r.url, Math.max(cursor.get(r.url)!, x.newest)); } });
    let res: { imported: number; failedAt?: number };
    try { res = await take(k, all, rs, broken); }
    catch (e) { if (e instanceof SwitchedAway) return 0; throw e; }
    // (A game begun on my other device: the Worker's mailbox read again from the start — an earlier read may have passed
    // its events by, then of no game here.)
    if (res.imported) readMailbox('catchup', true).catch(() => {});
    // Cursors move only past what was taken: a copy that couldn't be (the page died, a list unresolved) is read again —
    // and only while the identity is still this read's.
    await db.txn(['kv'], async tx => {
      if (await tx.get<string>('kv', 'identity') !== hex(k.me)) return;
      for (const [url, n] of moved) if (BUILD_RELAYS.some(b => b.url === url)) tx.put('kv', res.failedAt === undefined ? n : Math.min(n, res.failedAt - 1), `ix:${k.pk}:${url}`);
    });
    return res.imported;
  }, first);
}

/** Ids of games whose state their module can't decode — looked for once a session (only a new build makes one). */
let decodes: Promise<Set<string>> | null = null;
function undecodable(): Promise<Set<string>> {
  return decodes ??= findUndecodable().catch(e => { decodes = null; throw e; });
}
async function findUndecodable(): Promise<Set<string>> {
  const me = await identity(), t = Math.round(now()), out = new Set<string>();
  for (const g of await db.all<Game>('games')) {
    if (!g.state) continue;
    try { RF.view(await refFor(g), me, t, g.state); } catch (e) { if (e instanceof RF.RefereeError && e.status === 1) out.add(g.id); }
  }
  return out;
}

/** The identity changed mid-read (a switch): the read ends, writing nothing more. */
class SwitchedAway extends Error {}
const stillMe = async (k: Keys) => { if (await db.kv.get<string>('identity') !== hex(k.me)) throw new SwitchedAway(); };

/** Copies grouped by game: merged into the game held here, else imported; the oldest copy that couldn't be taken. */
async function take(k: Keys, all: Copy[], rs: Relay[], broken = new Set<string>()): Promise<{ imported: number; failedAt?: number }> {
  const held = new Map<string, string>();
  // (A game whose state no longer decodes counts as not held: its record is imported over it.)
  for (const g of await db.all<Game>('games')) if (g.state && !broken.has(g.id)) held.set(await tagOf(k, g.id), g.id);
  const byD = new Map<string, Copy[]>();
  for (const c of all) {
    // A game held here whose copy was seen already (an echo of my own write, or read before): nothing to do.
    if (held.has(c.d) && (await db.kv.get<string>('ixh:' + c.d)) === c.hash) continue;
    const l = byD.get(c.d) ?? [];
    if (!l.some(x => x.hash === c.hash)) l.push(c);
    byD.set(c.d, l);
  }
  let imported = 0, failedAt: number | undefined;
  const sockets = new Map(rs.map(r => [r.url, r]));
  for (const [d, copies] of byD) {
    // (The newest last: it says whether an invite was withdrawn.)
    copies.sort((a, b) => a.ev.created_at - b.ev.created_at);
    const v = copies[0].record[0];
    if (!(await readable(v))) {
      await db.kv.update<number[]>('ixSkipped:' + k.pk, l => [...new Set([...(l ?? []), v])]);
      continue;
    }
    const id = held.get(d);
    try {
      // (An invite of my other device's counts: an Accept may wait for it in its link topic's mailbox.)
      if (v === OFFER_TYPE) { if (await importOffer(k, copies.at(-1)!)) imported++; }
      else if (id) await merge(k, id, copies);
      else if (await importGame(k, copies, sockets, broken)) { imported++; send({ t: 'changed' }); }
    } catch (e) {
      if (e instanceof SwitchedAway) throw e;
      await db.log({ ev: 'index', msg: 'not yet: ' + String((e as Error)?.message ?? e).slice(0, 100) });
      failedAt = Math.min(failedAt ?? Infinity, ...copies.map(c => c.ev.created_at));
      continue;
    }
    await stillMe(k);
    await db.kv.set('ixh:' + d, copies.at(-1)!.hash);
    // (Imports re-sign and verify every event on this thread: one game at a time, the page kept responsive.)
    await new Promise(r => setTimeout(r, 0));
  }
  return { imported, failedAt };
}

/** Copies of a game held here, merged on its current state under its lock; stored when they bring anything. */
async function merge(k: Keys, id: string, copies: Copy[]): Promise<void> {
  const g0 = await db.get<Game>('games', id);
  if (!g0?.state) return;
  // Resolved outside the lock (the game's version and word list never change).
  const r = await refWords(g0);
  await withGame(id, async g => {
    const t = Math.round(now());
    const base = RF.rebuild(r, k.me, t, [g.state], []);
    const merged = fold(r, k.me, base.state, copies, base.forks)!;
    let changed: boolean;
    try { changed = !sameBytes(RF.record(r, merged.state), RF.record(r, base.state)); } catch { changed = false; }
    r.reset();
    return changed ? { ...await settled(g, merged, r), log: { ev: 'index', msg: 'merged my other device’s record' } } : null;
  });
}

/** A state a Rebuild brought (a merge): the game refreshed, with what an arrival would also settle (apply.ts
 *  settleOwn, answered). */
async function settled(g: Game, m: { state: Uint8Array; forks: RF.Fork[] }, r: RF.Referee) {
  const left = await leftChain(r, g.state, m.state);
  const own = await settleOwn(await withState(g, m.state, r), r, left, m.forks);
  return { g: own.g, drop: own.drop, known: await answered(await viewOf(own.g, r), g.id) };
}

/** A game this device doesn't hold, from its record(s): with every event of the game when it isn't over (own events
 *  with this fetch's time, hers with 0 — DESIGN §4: an ack states a receipt, never a guess), her endpoints from her
 *  newest ack (else the seat's starting one), time given either way from the notes, my push topic's counter from my
 *  newest ack. */
async function importGame(k: Keys, copies: Copy[], sockets: Map<string, Relay>, broken = new Set<string>()): Promise<boolean> {
  const r = await refereeFor(copies[0].record[0]);
  const f = fold(r, k.me, null, copies);
  if (!f) return false;
  let st = f.state;
  const t = Math.round(now());
  let v = RF.view(r, k.me, t, st);
  const id = hex(v.gameId);
  await stillMe(k);
  if (!broken.has(id) && await db.get('games', id)) { await merge(k, id, copies); return false; }
  const terms = readOfferTerms(v.terms[0]);
  const list = terms ? await relaysOf(terms.r) : 'unknown-list';
  // (A list this device can't resolve now — offline, or not served — is tried again on the next read.)
  if (typeof list === 'string') throw new Error('its relay list: ' + list);
  const relays: RelayRef[] = list.map(([url, op, sw]) => ({ url, op, sw: sw || undefined }));
  const mine = hex(v.keys[v.me]), hers = hex(v.keys[1 - v.me]);
  let evs: NostrEvent[] = [];
  const folded = st;
  if (!(v.terminal && !v.terminal.provisional)) {
    const fetchedAt = Math.round(now());
    const probe = { me: mine, opp: hers } as Game;
    const urls = targets(relays).map(x => x.url);
    // (The read's sockets; a relay only this game lists gets its own. Settled as reads are: 2 operators + a grace.)
    const got = await quorum(urls, opIn(relays), async u => {
      const own = !sockets.has(u), rl = sockets.get(u) ?? new Relay(u);
      try { return await wholeGame(rl, probe, Math.max(0, v.created - 3600)); } catch { return null; } finally { if (own) rl.close(); }
    });
    const union = new Map<string, NostrEvent>();
    for (const e of got.flatMap(x => x?.events ?? [])) if (e && typeof e.id === 'string' && [mine, hers].includes(e.pubkey)) union.set(e.id, e);
    evs = [...union.values()].sort((a, b) => a.created_at - b.created_at);
    const rw = await refWords({ version: v.version, lexicon: hex(v.lexicon) });
    try { st = RF.rebuild(rw, k.me, t, [st], evs.map(event => ({ event, received: event.pubkey === mine ? fetchedAt : 0 }))).state; }
    catch (e) { await db.log({ game: id, ev: 'index', msg: 'import: events refused, the record alone (' + String(e).slice(0, 60) + ')' }); }
    rw.reset();
    r.reset();
    v = RF.view(r, k.me, t, st);
  }
  // What the referee doesn't keep in a state (notes) or keeps only in acks (endpoints): read by applying the fetched
  // events once more to a scratch copy (nothing applied here is stored).
  let eps: { ep?: [string, string][]; ios?: boolean; fcm?: boolean; np?: boolean; at: number } | undefined, given = 0, snoozed = 0, myAckTopic = '';
  for (const e of [...evs].reverse()) {
    let a: RF.Applied;
    try { a = RF.apply(r, k.me, t, 0, st, e); } catch { continue; }
    if (a.type === RF.Type.ack) {
      const p = readAck(a.app);
      if (e.pubkey === hers && p?.ep && !eps) eps = { ep: p.ep, ios: !!p.ios, fcm: !!p.fcm, np: !!p.np, at: e.created_at };
      if (e.pubkey === mine && p?.ep && !myAckTopic) myAckTopic = p.ep[0]?.[1] ?? '';
    } else if (a.type === RF.Type.note) {
      const n = readNote(a.app);
      if (n?.give && e.pubkey === hers && n.give < t + 31 * 864e5) given = Math.max(given, n.give);
      if (n?.give && e.pubkey === mine) snoozed = Math.max(snoozed, n.give);
    }
  }
  const taker = readAcceptTerms(v.terms[1]);
  const start = v.me === 1 ? (terms?.l ? [terms.l] : undefined) : taker?.ep;
  const isOver = !!v.terminal && !v.terminal.provisional;
  const g: Game = {
    ...gameFrom(v, st, { relays, myTopic: await myTopic('topic'), created: v.created * 1000, oppEps: eps?.ep ?? start, oppEpsAt: eps?.at ?? 0, oppIos: eps ? eps.ios : v.me === 0 && !!taker?.ios, oppFcm: eps ? eps.fcm : v.me === 0 && !!taker?.fcm, oppNoPush: eps ? eps.np : v.me === 0 ? !!taker?.np : undefined }),
    oppHeard: !!eps, given: given || undefined, snoozed: snoozed || undefined, nick: await knownNick(hex(v.identities[1 - v.me])),
    // A finished game counts from its end (catch-up leaves it alone a week after: sync.ts sources; its chat closes a week
    // after: Chat.tsx).
    updated: isOver ? v.headTime * 1000 : now(), endedAt: isOver ? v.headTime * 1000 : undefined,
    // Already in the index as it is (on this build's relays) — unless this device now holds more than the record (it
    // ended since, say): then it's written again soon.
    ...(fresher(r, st, folded) ? {} : { ixAt: now(), ixOver: isOver, ixHad: isOver && !!(v.flags & RF.Flag.had), ixList: listKey() }),
  };
  // Stored only while the identity is still this read's (a switch mid-read leaves the game out) and the game new here.
  const stored = await navigator.locks.request('game:' + id, { signal: AbortSignal.timeout(8000) }, () => db.txn(['kv', 'games'], async tx => {
    if (await tx.get<string>('kv', 'identity') !== hex(k.me)) return 'switched';
    if (!broken.has(id) && await tx.get('games', id)) return 'held';
    tx.put('games', g);
    return 'stored';
  }, true));
  // (Replaced: it decodes now.)
  broken.delete(id);
  if (stored === 'switched') throw new SwitchedAway();
  if (stored === 'held') { await merge(k, id, copies); return false; }
  // My player topic may have rotated on another device (a counter in local storage): the one my acks name.
  for (let n = 0; myAckTopic && n < 16; n++) {
    if (await topicFor('topic', n) !== myAckTopic) continue;
    await db.txn(['kv'], async tx => { if (await tx.get<string>('kv', 'identity') === hex(k.me)) tx.put('kv', Math.max((await tx.get<number>('kv', 'topicN')) ?? 0, n), 'topicN'); });
    break;
  }
  // (This game was stored with the topic before the raise.)
  const topic = await myTopic('topic');
  if (topic !== g.myTopic) await db.update<Game>('games', id, c => c && { ...c, myTopic: topic });

  await db.log({ game: id, ev: 'index', msg: `imported (${evs.length} events)` });
  return true;
}

/** A record that came on the pool's live subscription (another device's write, or my own echo): taken as a read's
 *  copy would be — an echo of a game held here costs nothing. */
const liveSeen = new Set<string>();
onIdentityReset(() => { liveSeen.clear(); decodes = null; });
let liveChain: Promise<void> = Promise.resolve();
export function liveRecord(raw: unknown, relay: string): Promise<void> {
  // (Every relay brings the same event: taken once, one at a time.)
  const id = (raw as { id?: unknown })?.id;
  if (typeof id !== 'string' || liveSeen.has(id)) return Promise.resolve();
  liveSeen.add(id);
  if (liveSeen.size > 500) liveSeen.clear();
  return liveChain = liveChain.then(() => takeLive(raw, relay)).catch(() => {});
}
async function takeLive(raw: unknown, relay: string): Promise<void> {
  if (!(await db.kv.get('identity')) || !(await exported())) return;
  const k = await keysOf(await identity());
  const c = await open(k, raw, relay);
  if (!c) return;
  if ((await db.kv.get<string>('ixh:' + c.d)) === c.hash) return;
  const res = await take(k, [c], []).catch(() => null);
  if (res?.imported) readMailbox('catchup', true).catch(() => {});
}

/** Invites withdrawn, here or on my other device, by id until they'd have expired: the record that says so (`sent` once 2
 *  operators have it) — a relay still holding the invite's own must not bring it back. */
type Withdrawn = Record<string, { record: Uint8Array; until: number; sent?: true }>;
const withdrawnKey = (pk: string) => 'ixWithdrawn:' + pk;
const noteWithdrawn = (pk: string, id: string, w: Withdrawn[string]) =>
  db.kv.update<Withdrawn>(withdrawnKey(pk), v => ({ ...Object.fromEntries(Object.entries(v ?? {}).filter(([, x]) => x.until > now())), [id]: w }), true);

/** An unanswered invite withdrawn here (it would keep this device from switching player for its life and a week): gone
 *  from this device, and its self-index record replaced by one that says so (no expiry of its own; `writePass`, now or once
 *  online), so my other devices let it go too and a restore doesn't bring it back — never by a deletion request: one from
 *  the store key is "Forget me" (`deletedOn`). Accepts that come anyway reach no game here — the friend's app waits as for
 *  an inviter who never moves; its short link's record (a throwaway key's) expires with it. False, nothing withdrawn: it
 *  was accepted, a game here. */
export async function cancelOffer(id: string): Promise<boolean> {
  if ((await db.all<Game>('games')).some(g => g.offer === id)) return false;
  const o = await db.get<Offer>('offers', id);
  if (o && await db.kv.get('identity') && await exported())
    await noteWithdrawn((await keysOf(await identity())).pk, id, { record: offerRecord({ ...o, expires: 0 }), until: o.expires });
  await db.del('offers', id);
  send({ t: 'changed' });
  writePass().catch(() => {});
  return true;
}

// ---- forget me (DESIGN §1) -------------------------------------------------------------------------------------------

/** Set once this identity's records were deleted ("Forget me", here or — seen in a write pass — on another device):
 *  no record is written again. (`true`; a time is a mark of the builds before 2026-12-28: `oldMark`.) */
const forgottenKey = (pk: string) => 'ixForgotten:' + pk;

/** Those builds took a withdrawn invite's deletion for "Forget me" too, so a mark of theirs stands only where the button
 *  was pressed, as this device's log says — and is then sent again as `deletedOn` knows it. (Deleted once no device runs
 *  one.) */
async function oldMark(k: Keys): Promise<void> {
  if (typeof await db.kv.get(forgottenKey(k.pk)) !== 'number') return;
  // (By this player: the log, on the device's own clock, holds what an earlier one pressed here too.)
  const came = ((await db.kv.get<number>('restored')) ?? 0) - clockOffset();
  if (!(await db.all<{ t: number; msg?: string }>('log')).some(r => r.t > came && r.msg?.startsWith('forget me at the Worker'))) return db.kv.del(forgottenKey(k.pk));
  await db.kv.set(forgottenKey(k.pk), true);
  if (await exported()) await deleteAll(k).catch(() => null);
}

/** The `d` tags of the records this device knows of (its games and invites), with no copies seen. */
async function knownTags(k: Keys): Promise<Map<string, Set<string>>> {
  const ids = new Map<string, Set<string>>();
  for (const g of await db.all<Game>('games')) ids.set(await tagOf(k, g.id), new Set());
  for (const o of await db.all<Offer>('offers')) ids.set(await tagOf(k, o.id, 'offer'), new Set());
  return ids;
}

/** NIP-09 deletions of records — each `d` tag (every version up to the request's time) and the ids of the copies seen
 *  (not every relay deletes by `a`) — signed by the store key, sent to each relay within its publish cap; the relays
 *  that took them all. */
async function deleteRecords(k: Keys, rs: Relay[], ids: Map<string, Set<string>>): Promise<string[]> {
  const r0 = await referee();
  // (Nothing to name, no game yet: sent all the same, or my other devices never hear of it.)
  const all: [string, Set<string>][] = ids.size ? [...ids] : [['', new Set()]], evs: NostrEvent[] = [];
  // (100 records a request: relays cap an event's size.)
  for (let i = 0; i < all.length; i += 100)
    evs.push(sign(r0, k.sk, { created_at: nowS(), kind: 5, content: 'Forget me', tags: [...all.slice(i, i + 100).flatMap(([d, es]) => [['a', `${SELF_KIND}:${k.pk}:${d}`], ...[...es].map(e => ['e', e])]), ['k', String(SELF_KIND)]] }));
  return sendAll(rs, evs);
}

/** Deletion requests sent to each relay within its publish cap; the relays that took them all. */
async function sendAll(rs: Relay[], evs: NostrEvent[], refused = 'ixDelRefused'): Promise<string[]> {
  const oks = await Promise.all(rs.map(async r => {
    // (A relay that refused for good isn't asked again — per kind of request: repeated refusals get an IP banned.)
    if (await db.kv.get(`${refused}:${r.url}`) === BUILD.version) return false;
    for (const e of evs) {
      if (!(await allow('relay', r.url))) return false;
      const res = await r.publish(e).catch(() => ({ ok: false, msg: 'error: ' }));
      if (!/^error:/.test(res.msg)) await spent('relay', r.url);
      if (FUTURE.test(res.msg)) sampleClock().catch(() => {});
      else if (!res.ok && !/^(error|rate-limited):/.test(res.msg)) await db.kv.set(`${refused}:${r.url}`, BUILD.version);
      if (!res.ok) return false;
    }
    return true;
  }));
  return rs.filter((_, i) => oks[i]).map(r => r.url);
}
/** Whether deletions are done on these relays: taken by relays of 2 operators (or all there are), or every relay took or
 *  refused them for good. */
async function enough(rs: { url: string; op?: string }[], took: string[], refused: string): Promise<boolean> {
  const opOf = (u: string) => rs.find(x => x.url === u)?.op ?? new URL(u).host;
  if (new Set(took.map(opOf)).size >= Math.min(2, new Set(rs.map(x => opOf(x.url))).size)) return true;
  for (const r of rs) if (!took.includes(r.url) && await db.kv.get(`${refused}:${r.url}`) !== BUILD.version) return false;
  return true;
}

/** Forget me's game events (DESIGN §1; referee Delete): for each finished game she is known to have all my events in
 *  (the view's HAD: her ack of my newest, or an event of hers on them — whichever of my devices made them), NIP-09
 *  requests signed by my per-game key naming my events in it and every event a relay holds by that key (my acks and
 *  notes too), sent to the game's relays; done once relays of 2 operators took them (or every relay took or refused
 *  them), else asked again. A game in progress, or whose end she hasn't seen, keeps them (she still needs them). */
async function deleteGameEvents(): Promise<{ games: number; waiting: number }> {
  const me = await identity();
  let games = 0, waiting = 0;
  // (One socket per relay for every game.)
  const sockets = new Map<string, Relay>();
  try { for (const g of await db.all<Game>('games')) {
    if (g.kind !== 'friend' || !g.state || g.evDeleted) continue;
    if (!(g.declined || (g.terminal && !g.terminal.provisional))) { waiting++; continue; }
    let r: RF.Referee, v: RF.View;
    try { r = await refFor(g); v = RF.view(r, me, Math.round(now()), g.state); } catch { waiting++; continue; }
    if (!(v.flags & RF.Flag.had)) { waiting++; continue; }
    const refs = targets(g.relays), rs = refs.map(x => sockets.get(x.url) ?? sockets.set(x.url, new Relay(x.url)).get(x.url)!);
    // (Every event relays hold by my per-game key named too: my acks and notes, my other devices' events — paged: relays
    // cap an answer at 100 or 500.)
    const held = new Set<string>();
    await Promise.all(rs.map(async x => {
      let until: number | undefined;
      for (let page = 0; page < 20; page++) {
        // (Only this game's: an inviter's key is its Offer's, shared by every game of it — the referee's Delete contract.)
        const q = await x.query([{ kinds: [KIND], authors: [g.me], '#p': [g.opp], limit: 500, ...(until ? { until } : {}) }], 8000).catch(() => null);
        const evs = ((q?.events ?? []) as NostrEvent[]).filter(e => e?.pubkey === g.me && typeof e.id === 'string' && /^[0-9a-f]{64}$/.test(e.id));
        const before = held.size;
        for (const e of evs) held.add(e.id);
        // (As wholeGame pages: until the oldest second again — a cap may have cut it — and done when a page adds nothing.)
        if (!evs.length || held.size === before || (q?.events.length ?? 0) < 100) break;
        until = Math.min(...evs.map(e => e.created_at));
      }
    }));
    let evs: NostrEvent[];
    try { evs = RF.deleteEvents(r, me, Math.round(now()), g.state, [...held].map(unhex)); } catch { continue; }
    const done = !evs.length || await enough(refs, await sendAll(rs, evs, 'evDelRefused'), 'evDelRefused');
    // My events kept in her mailbox at the Worker (its rows of mine, DESIGN §1): erased by the same requests, best
    // effort (its 60-day sweep takes what's left) — on her topic, and on the link topic my Accept went to.
    if (PUSH.worker && evs.length) {
      const tops = new Set([...(g.oppEps ?? []), ...(g.host ? [] : [readOfferTerms(v.terms[0])?.l])].filter(e => e?.[0] === PUSH.base).map(e => e![1]));
      let erased = 0;
      for (const t of tops) for (const e of evs) {
        const res = await fetch(`${PUSH.base}/${t}`, { method: 'POST', body: JSON.stringify(e), signal: AbortSignal.timeout(10_000) }).catch(() => null);
        erased += res?.ok ? Number((await res.json().catch(() => null))?.deleted) || 0 : 0;
      }
      if (tops.size) await db.log({ game: g.id, ev: 'index', msg: `forget me: ${erased} of my events erased from her mailbox` });
    }
    if (done) { games++; await db.update<Game>('games', g.id, c => c && { ...c, evDeleted: true }); } else waiting++;
  } } finally { for (const s of sockets.values()) s.close(); }
  if (games || waiting) await db.log({ ev: 'index', msg: `forget me: deletions of my moves taken for ${games} game(s), ${waiting} waiting` });
  return { games, waiting };
}

/** "Forget me" (DESIGN §1): every self-index record of this identity deleted, and my moves in finished games; no
 *  device of this identity writes a record again. Relays may keep copies. */
export async function forgetRecords(): Promise<{ exported: boolean; records: number; relays: number; of: number; done: boolean; games: number; waiting: number; worker?: boolean }> {
  if (!(await db.kv.get('identity'))) return { exported: false, records: 0, relays: 0, of: 0, done: true, games: 0, waiting: 0 };
  const k = await keysOf(await identity());
  // (Records only where this identity could be elsewhere — none is written otherwise; its moves in finished games are on
  // the relays either way.)
  const ex = await exported();
  // (Kept before the network is asked anything: closed while that is slow, the app goes on with it when next open.)
  if (ex) await db.kv.set(owedKey(k.pk), { at: now(), since: now(), urls: await recordRelays() } satisfies Deletions);
  await db.kv.set(forgottenKey(k.pk), true);
  // (The Worker's rows whatever else there is: every player of the official build has some.)
  const atWorker = PUSH.worker ? forgetAtWorker().catch(() => false) : undefined;
  // (A write pass under way stops at the mark, and is waited for: a record it sent after the deletions would stay.)
  await navigator.locks.request('ixwrite', { signal: AbortSignal.timeout(20_000) }, async () => {}).catch(() => {});
  const r = ex ? await deleteAll(k) : { records: 0, relays: 0, of: 0, done: true };
  const e = await deleteGameEvents().catch(() => ({ games: 0, waiting: 0 }));
  // (The write pass asks again for what waits, 10 minutes on.)
  await db.kv.set('ixGameDelAt:' + k.pk, now());
  return { exported: ex, ...r, ...e, worker: await atWorker };
}

/** The Worker's rows of this player (DESIGN §1 "Forget me": its mailbox, timers, topics and their read key): every topic
 *  it may hold for me — each counter's player and link topics up to the current ones, the ones my imported invites name
 *  and the ones it took my read key on — deleted by requests signed with my read key, 16 topics a request (the Worker
 *  skips ones no key holds; one at a time where a part is refused: another key holds a topic of it). Owed and asked again
 *  (writePass, `retry`: the topics still owed) until the Worker took them all. This device's registration is forgotten
 *  with them, so the next one binds afresh. */
export async function forgetAtWorker(retry = false): Promise<boolean> {
  if (!retry) await db.kv.set(WORKER_FORGET_OWED, { at: now() } satisfies Owed);
  // (Serialized with registering — a registration made in between would be left bound, or forgotten here unawares.)
  const done = await navigator.locks.request('register', async () => {
    // A retry asks again only for the topics still owed (read under the lock: a call just before may have settled them):
    // one deleted meanwhile and bound again for a game under way (below) holds that game's moves now.
    const owed = retry ? await db.kv.get<Owed>(WORKER_FORGET_OWED) : undefined;
    if (retry && !owed) return { ok: true, wiped: false };
    const ts = new Set(owed?.topics ?? await db.kv.get<string[]>(WORKER_TOPICS) ?? []);
    // (Every topic derived from my identity — bound by my other devices too, or by a registration whose answer never came.)
    if (!owed?.topics) {
      for (let n = 0; n <= ((await db.kv.get<number>('topicN')) ?? 0); n++) ts.add(await topicFor('topic', n));
      for (let n = 0; n <= ((await db.kv.get<number>('linkN')) ?? 0); n++) ts.add(await topicFor('link', n));
    }
    if (!owed?.topics) for (const o of await db.all<Offer>('offers')) if (o.link?.[1]) ts.add(o.link[1]);
    // (Not one another key holds there: asking for it only gets the request refused.)
    for (const t of await db.kv.get<string[]>(WORKER_TAKEN) ?? []) ts.delete(t);
    const r = await referee(), { sk } = await mailKey();
    /** The answer's status — 403 `forbidden` (a topic another key holds) told apart as 'not mine' — and how many of the
     *  topics it deleted (it skips the ones no key holds; an answer without the count: all of them). */
    const once = async (part: string[]): Promise<{ s: number | 'not mine'; n: number }> => {
      const auth = sign(r, sk, { created_at: nowS(), kind: KIND, tags: [['forget', ...part]], content: '' });
      const res = await fetch(`${PUSH.base}/v1/forget`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ auth }), signal: AbortSignal.timeout(15_000) }).catch(() => null);
      const j = await res?.json().catch(() => null);
      if (res?.status === 403 && j?.error === 'forbidden') return { s: 'not mine', n: 0 };
      return { s: res?.status ?? 0, n: !res?.ok ? 0 : typeof j?.deleted === 'number' ? j.deleted : part.length };
    };
    // (401: the signed request's time off the Worker's ±5 min — the clock sampled again, once.)
    const ask = async (part: string[]) => { const a = await once(part); if (a.s !== 401) return a; await sampleClock(); return once(part); };
    const all = [...ts], answered: string[] = [];
    let deleted = 0;
    await db.kv.set(WORKER_FORGET_OWED, { at: now(), topics: all } satisfies Owed);
    // (A request naming a topic another key holds is refused whole: then one at a time.)
    for (let i = 0; i < all.length; i += 16) {
      const part = all.slice(i, i + 16), a = await ask(part);
      if (typeof a.s === 'number' && a.s >= 200 && a.s < 300) { answered.push(...part); deleted += a.n; }
      else if (a.s === 'not mine' && part.length === 1) answered.push(part[0]);
      else if (a.s === 'not mine') for (const t of part) {
        const one = await ask([t]);
        if (one.s === 'not mine') answered.push(t);
        else if (one.s >= 200 && one.s < 300) { answered.push(t); deleted += one.n; }
      }
    }
    const ok = answered.length === all.length;
    await db.log({ ev: 'index', msg: `forget me at the Worker: ${all.length} topic(s), ${ok ? 'taken' : `${all.length - answered.length} asked again later`}` });
    // (What was answered isn't asked again.)
    await db.kv.update<string[]>(WORKER_TOPICS, v => (v ?? []).filter(t => !answered.includes(t)));
    if (ok) await db.kv.del(WORKER_FORGET_OWED);
    else await db.kv.set(WORKER_FORGET_OWED, { at: now(), topics: all.filter(t => !answered.includes(t)) } satisfies Owed);
    // What it deleted is registered nowhere now — nor, until a game is under way or an invite awaits a taker, again
    // (register.ts). (A retry that deleted nothing — what it owed was gone already, or never bound — leaves the
    // registration be while something is under way; with nothing, the player is forgotten there all the same.)
    const wiped = deleted > 0 || (ok && (!retry || !(await underWay())));
    if (wiped) {
      for (const k of ['reg', 'mailReg', 'mailSince', 'mailAt']) await db.kv.del(k);
      await db.kv.set(WORKER_FORGOT, now());
    }
    return { ok, wiped };
  });
  // A game under way goes on notifying me: registered again afresh, and the reminders parked at the Worker — deleted with
  // the rest — parked again (also when some topics are still owed: theirs is asked again later).
  if (done.wiped && await underWay()) {
    for (const g of await db.all<Game>('games')) if (g.parks?.me?.u === PUSH.base) await db.update<Game>('games', g.id, c => c && { ...c, parks: { ...c.parks, me: undefined } });
    await registerNow({ fresh: true }).catch(() => null);
    await parkAll({ ifAvailable: true }).catch(() => {});
  }
  return done.ok;
}
const WORKER_FORGET_OWED = 'workerForgetOwed';
/** Forget me at the Worker not all taken yet: when last asked, and the topics still owed (none listed: all of them). */
interface Owed { at: number; topics?: string[] }

/** Whether this player asked to be forgotten (here, or seen from another device). */
export async function isForgotten(): Promise<boolean> {
  if (!(await db.kv.get('identity'))) return false;
  return !!(await db.kv.get(forgottenKey((await keysOf(await identity())).pk)));
}

/** Deletions still owed: when last asked, since when, and the relays that haven't taken them — asked again by the write
 *  passes. */
const owedKey = (pk: string) => 'ixDeleteOwed:' + pk;
interface Deletions { at: number; since: number; urls: string[] }
/** The relays this player's records may be on: the build's, and every earlier list one went to. */
const recordRelays = async () => [...new Set([...BUILD_RELAYS.map(x => x.url), ...(await db.all<Game>('games')).flatMap(g => g.ixList?.split(' ') ?? [])].filter(Boolean))];

/** Every record of this identity relays hold (each relay's whole answer, however slow) and this device knows, deleted
 *  there — each relay asked until it took or refused that (`owed`: the ones still to; for 30 days): the one out of reach
 *  just then would keep every copy, and a restore bring them back. */
async function deleteAll(k: Keys, owed?: Deletions): Promise<{ records: number; relays: number; of: number; done: boolean }> {
  const urls = owed?.urls ?? await recordRelays(), since = owed?.since ?? now();
  await db.kv.set(owedKey(k.pk), { at: now(), since, urls } satisfies Deletions);
  const rs = urls.map(u => new Relay(u));
  try {
    const read = await Promise.all(rs.map(r => fetchAll(k, r, { kinds: [SELF_KIND], authors: [k.pk] }).catch(() => null)));
    const ids = await knownTags(k);
    for (const c of read.flatMap(x => x?.copies ?? [])) ids.set(c.d, (ids.get(c.d) ?? new Set()).add(c.ev.id));
    // (Only where the relay was read whole: this device may not know of a copy it holds.)
    const took = (await deleteRecords(k, rs, ids)).filter(u => read[urls.indexOf(u)]?.complete);
    const left: string[] = [];
    for (const u of urls) if (!took.includes(u) && await db.kv.get(`ixDelRefused:${u}`) !== BUILD.version) left.push(u);
    const done = !left.length;
    if (done || now() - since > 30 * 864e5) await db.del('kv', owedKey(k.pk));
    else await db.kv.set(owedKey(k.pk), { at: now(), since, urls: left } satisfies Deletions);
    await db.log({ ev: 'index', msg: `forget me: ${ids.size} record(s), deletions taken by ${took.length} of ${rs.length} relays${done ? '' : ' (tried again later)'}` });
    return { records: ids.size, relays: took.length, of: rs.length, done };
  } finally { for (const r of rs) r.close(); }
}

/** Whether this identity's "Forget me" is on the relays (settled as reads are): a deletion request of its store key that says
 *  so. (The builds before 2026-12-28 sent one without a word when an invite was withdrawn, and then, taking that for
 *  "Forget me", another naming every record: `oldMark`.) */
async function deletedOn(k: Keys, rs: Relay[]): Promise<boolean> {
  const r0 = await referee();
  const got = await quorum(rs.map(r => r.url), opIn(BUILD_RELAYS), async u => {
    const res = await rs.find(r => r.url === u)!.query([{ kinds: [5], authors: [k.pk], limit: 20 }], 8000);
    return { complete: res.complete, found: (res.events as NostrEvent[]).some(e => e?.kind === 5 && e.pubkey === k.pk && !!e.content && verify(r0, e)) };
  });
  return got.some(x => x?.found);
}

/** Whether this identity's records were deleted (another device's "Forget me"): settled as reads are (relays of 2
 *  operators, a grace). Seen the first time, this device deletes them all too — a record it wrote meanwhile would
 *  outlive the other device's request. */
async function forgotten(k: Keys, rs: Relay[]): Promise<boolean> {
  if (await db.kv.get(forgottenKey(k.pk))) return true;
  if (!(await deletedOn(k, rs))) return false;
  await db.kv.set(forgottenKey(k.pk), true);
  await deleteAll(k).catch(() => null);
  return true;
}

// ---- writes --------------------------------------------------------------------------------------------------------

/** The cadence (DESIGN §5: each record at most every ~2 weeks; staleness is cheap while events live): a game is due
 *  when never written, when it ended since its last write, when the build's relay list changed, or when its last write
 *  is 14 days old (60 for a finished game: the audit) — `fresh`: only the first two (the service worker's). At most
 *  `budget` a pass, live games first. */
function due(g: Game, t: number, unsent: Set<string>, fresh: boolean): boolean {
  // Not while a move of mine is withheld or not yet on a relay: the record would carry it to my other device.
  if (!g.state || g.kind !== 'friend' || g.ixBig || g.withheld?.id === g.head || unsent.has(g.id)) return false;
  // A declined game: only its final record, if one was ever written (else a restore counts it in progress).
  if (g.declined) return !!g.ixAt && !g.ixOver;
  // As soon as it begins (another device and a restore find it; the live subscription carries the store key beside the
  // game's keys anyway, so a delay would hide nothing).
  if (!g.ixAt) return t - g.created > 2000;
  if (over(g) && !g.ixOver) return true;
  // (A finished game's record again once she is known to have my moves — HAD: a restore then knows Forget me may
  // delete them, ops.rs View.)
  if (over(g) && g.flags & RF.Flag.had && !g.ixHad) return true;
  if (fresh) return false;
  // The build's relay list changed: written onto the new one.
  if (g.ixList !== listKey()) return true;
  return t - g.ixAt > (over(g) ? 60 : 14) * 864e5;
}
const listKey = () => BUILD_RELAYS.map(x => x.url).sort().join(' ');

let writing: Promise<void> | null = null;
/** `fresh`: only games that began or ended since their last write (the service worker's pass: republishing is a
 *  page's, DESIGN §5). */
export function writePass(budget = 20, fresh = false): Promise<void> {
  // (One pass across tabs: another tab's pass running, this one skips.)
  return writing ??= navigator.locks.request('ixwrite', { ifAvailable: true }, async lock => {
    if (!lock || !(await db.kv.get('identity'))) return;
    // (Forget me's Worker rows not all taken yet: asked again, at most every 10 minutes.)
    const owed = PUSH.worker ? await db.kv.get<Owed>(WORKER_FORGET_OWED) : undefined;
    if (owed && now() - owed.at > 10 * 60e3) await forgetAtWorker(true).catch(() => false);
    const k = await keysOf(await identity());
    await oldMark(k);
    // (Forgotten — any player, its phrase shown or not: no record written; deletions some relay hasn't taken asked of it
    // again, at most every 10 minutes.)
    if (await db.kv.get(forgottenKey(k.pk))) {
      const owed = await db.kv.get<Deletions>(owedKey(k.pk));
      if (owed && now() - owed.at > 10 * 60e3) await deleteAll(k, owed).catch(() => null);
      // (And my moves in games finished since, or whose end she has seen since: every 10 minutes.)
      const at = await db.kv.get<number>('ixGameDelAt:' + k.pk) ?? 0;
      if (now() - at > 10 * 60e3) {
        await db.kv.set('ixGameDelAt:' + k.pk, now()); await deleteGameEvents().catch(() => null);
        // (A game or an invite had this device registered at the Worker again: over, it goes from there too — unless this
        // player may be on another device, whose games this one can't know of any more.)
        if (PUSH.worker && !(await db.kv.get(WORKER_FORGOT)) && !(await db.kv.get(WORKER_FORGET_OWED)) && !(await underWay()) && !(await exported())) await forgetAtWorker().catch(() => false);
      }
      return;
    }
    if (!(await exported())) return;
    const t = now();
    // (A move, or my Accept, on no relay yet nor with the Worker: the record would carry it to my other device first.)
    const unsent = new Set((await db.all<OutEntry>('outbox')).filter(e => (e.seq !== undefined || e.kind === 'join') && !e.worker && !Object.values(e.relays).some(r => r.ok)).map(e => e.game));
    const games = (await db.all<Game>('games')).filter(g => due(g, t, unsent, fresh))
      .sort((a, b) => Number(over(a)) - Number(over(b)) || b.updated - a.updated).slice(0, budget);
    // My open invites, once each (an Offer never changes).
    const offers = (await db.all<Offer>('offers')).filter(o => o.kind === 'friend' && o.expires > t && !o.ixAt).slice(0, budget);
    const withdrawn = Object.entries(await db.kv.get<Withdrawn>(withdrawnKey(k.pk)) ?? {}).filter(([, x]) => !x.sent && x.until > t);
    if (!games.length && !offers.length && !withdrawn.length) return;
    const tags = new Map<string, string>();
    for (const g of games) tags.set(g.id, await tagOf(k, g.id));
    for (const id of [...offers.map(o => o.id), ...withdrawn.map(([id]) => id)]) tags.set(id, await tagOf(k, id, 'offer'));
    await withRelays(async rs => {
      const [gone, got] = await Promise.all([forgotten(k, rs), readAll(k, rs, () => ({ kinds: [SELF_KIND], authors: [k.pk], '#d': [...tags.values()] }))]);
      if (gone) return;
      const read = got.map(x => x ?? { copies: [], complete: false, newest: 0 });
      for (const g of games) await writeOne(k, g.id, tags.get(g.id)!, rs, read).catch(e => db.log({ game: g.id, ev: 'index', msg: 'write: ' + String(e).slice(0, 100) }));
      for (const o of offers) {
        // (Withdrawn while this pass read the relays: not brought back.)
        if (!(await db.get('offers', o.id))) continue;
        const record = offerRecord(o);
        if (await publishRecord(k, tags.get(o.id)!, record, rs, read, Math.ceil(o.expires / 1000))) await db.update<Offer>('offers', o.id, c => c && { ...c, ixAt: now() });
      }
      for (const [id, x] of withdrawn) if (await publishRecord(k, tags.get(id)!, x.record, rs, read, Math.ceil(x.until / 1000)))
        await db.kv.update<Withdrawn>(withdrawnKey(k.pk), v => v?.[id] && { ...v, [id]: { ...v[id], sent: true } });
    });
  }).finally(() => { writing = null; });
}

/** One record as a new event to each relay that answered fully and holds another copy or none; true once relays of 2
 *  operators hold it. */
async function publishRecord(k: Keys, d: string, record: Uint8Array, rs: Relay[], read: { copies: Copy[]; complete: boolean }[], expires?: number): Promise<boolean> {
  // (Forget me pressed since this pass began: forgetRecords waits for it.)
  if (await db.kv.get(forgottenKey(k.pk))) return false;
  const r0 = await referee();
  const copies = read.flatMap(x => x.copies).filter(c => c.d === d);
  const hash = await sha(record);
  await db.kv.set('ixh:' + d, hash);
  const newest = Math.max(0, ...copies.map(c => c.ev.created_at));
  const created = newest + 1 > nowS() + 300 ? nowS() : Math.max(nowS(), newest + 1);
  // (An invite's record expires with it: NIP-40, so relays may drop it and readers skip it.)
  const ev = sign(r0, k.sk, { created_at: created, kind: SELF_KIND, tags: expires ? [['d', d], ['expiration', String(expires)]] : [['d', d]], content: encrypt(r0, k.conv, b64(record)) });
  const holders = new Set<string>();
  await Promise.all(rs.map(async (r, i) => {
    if (copies.some(c => c.relay === r.url && c.hash === hash)) { holders.add(r.url); return; }
    // (A relay that refused a record outright isn't asked again this build: refusals are final, and per-IP bans follow
    // repeats — PROBES.md "second trim".)
    if (!read[i].complete || await db.kv.get(`ixRefused:${r.url}`) === BUILD.version || !(await allow('relay', r.url))) return;
    const res = await r.publish(ev).catch(() => ({ ok: false, msg: 'error: ' }));
    if (!/^error:/.test(res.msg)) await spent('relay', r.url);
    if (res.ok) holders.add(r.url);
    else if (FUTURE.test(res.msg)) sampleClock().catch(() => {});
    else if (!/^(error|rate-limited|replaced|duplicate):/.test(res.msg)) await db.kv.set(`ixRefused:${r.url}`, BUILD.version);
  }));
  return new Set(BUILD_RELAYS.filter(x => holders.has(x.url)).map(x => x.op)).size >= Math.min(2, new Set(BUILD_RELAYS.map(x => x.op)).size);
}

/** Merge-then-write: every copy relays hold folded into the game's current state under its lock (stored if it brought
 *  anything), its record published as one new event to each relay that answered fully and holds another copy or none;
 *  written once relays of 2 operators hold it. A merge that shows HELD (a copy's lost mark) is healed first — the
 *  game's every event from its relays, one Rebuild (apply.ts rebuildGame) — else the mark would go back out with every
 *  write; still HELD, nothing is written this pass. */
async function writeOne(k: Keys, id: string, d: string, rs: Relay[], read: { copies: Copy[]; complete: boolean }[]) {
  const copies = read.flatMap(x => x.copies).filter(c => c.d === d).filter((c, i, l) => l.findIndex(x => x.hash === c.hash) === i);
  const g0 = await db.get<Game>('games', id);
  if (!g0?.state) return;
  const r = await refWords(g0);
  for (let pass = 0; pass < 2; pass++) {
    const out: { record?: Uint8Array; finished?: boolean; held?: Game } = {};
    await withGame(id, async g => {
      const t = Math.round(now());
      const base = RF.rebuild(r, k.me, t, [g.state], []);
      const merged = fold(r, k.me, base.state, copies, base.forks)!;
      r.reset();
      const changed = () => !sameBytes(RF.record(r, base.state), RF.record(r, merged.state));
      const mv = RF.view(r, k.me, t, merged.state);
      if (mv.flags & RF.Flag.held) {
        out.held = g;
        return changed() ? { ...await settled(g, merged, r), log: { ev: 'index', msg: 'merged my other device’s record: held, healed before writing' } } : null;
      }
      try { out.record = RF.record(r, merged.state); }
      catch (e) {
        // Status 6: over the budget one event carries (a flooding opponent's forks): the game lives on relays alone —
        // with its Stub where no record of it is held yet, so my other devices and a restore know it (ops.rs Stub).
        if (!(e instanceof RF.RefereeError && e.status === 6)) throw e;
        if (!copies.length) out.record = RF.stub(r, merged.state);
        return { g: { ...g, ixBig: true }, log: { ev: 'index', msg: `record over its budget: ${copies.length ? 'not written' : 'its stub written'}` } };
      }
      // (Over as merged: my other device's record may have brought the end.)
      out.finished = !!mv.terminal && !mv.terminal.provisional;
      return changed() ? { ...await settled(g, merged, r), log: { ev: 'index', msg: 'merged my other device’s record before writing' } } : null;
    });
    if (out.held) {
      if (pass || !(await heal(out.held, rs))) { await db.log({ game: id, ev: 'index', msg: 'held: not written this pass' }); return; }
      continue;
    }
    const { record, finished } = out;
    if (!record) return;
    if (await publishRecord(k, d, record, rs, read)) {
      await db.update<Game>('games', id, c => c && { ...c, ixAt: now(), ixOver: !!finished, ixHad: !!finished && !!(c.flags & RF.Flag.had), ixList: listKey() });
      await db.log({ game: id, ev: 'index', msg: `written (${record.length} B)` });
    }
    return;
  }
}

/** A game's every event from its relays (the read's sockets where they're the same relay), one Rebuild over them —
 *  false when no relay answered whole (a Rebuild over a partial answer would clear the marks and fix nothing). */
async function heal(g: Game, sockets: Relay[]): Promise<boolean> {
  const fetchedAt = Math.round(now());
  const from = Math.max(0, (g.start ?? Math.floor(g.created / 1000)) - 3600);
  const batches = await Promise.all(targets(g.relays).map(x => x.url).map(async u => {
    const own = sockets.find(s => s.url === u), rl = own ?? new Relay(u);
    try { return await wholeGame(rl, g, from); } catch { return null; } finally { if (!own) rl.close(); }
  }));
  if (!batches.some(b => b?.complete)) return false;
  const union = new Map<string, NostrEvent>();
  for (const e of batches.flatMap(b => b?.events ?? [])) if (e && typeof e.id === 'string') union.set(e.id, e);
  await rebuildGame(g.id, [...union.values()], fetchedAt);
  return true;
}

// ---- restore -------------------------------------------------------------------------------------------------------

/** What a phrase holds, before switching (DESIGN §7b): its games and the name it last played under, looked up on the
 *  build's relays; `answered` operators that answered fully ("nothing found" means something only from 2). */
export async function preview(sk: Uint8Array): Promise<{ games: number; live: number; name: string; answered: number; need: number; newer: boolean; forgotten: boolean; read: Read }> {
  const k = await keysOf(sk);
  // (And whether the player asked to be forgotten: then no games is why, not the words.)
  const [read, forgotten, urls] = await withRelays(async rs => {
    const [r, f] = await Promise.all([readAll(k, rs, () => ({ kinds: [SELF_KIND], authors: [k.pk] }), [], true), deletedOn(k, rs).catch(() => false)]);
    return [r, f, rs.map(x => x.url)] as const;
  }, true);
  const answered = new Set(urls.filter((_, i) => read[i]?.complete).map(u => BUILD_RELAYS.find(b => b.url === u)?.op ?? u)).size;
  const need = Math.min(2, new Set(BUILD_RELAYS.map(x => x.op)).size);
  const copies = read.flatMap(x => x?.copies ?? []);
  const cursors: Record<string, number> = {};
  BUILD_RELAYS.forEach((x, i) => { if (read[i]?.complete) cursors[x.url] = read[i]!.newest; });
  const newestByD = new Map<string, Copy>();
  // (Games only: invite records aren't games.)
  for (const c of copies) if (c.record[0] < 0x80 && (newestByD.get(c.d)?.ev.created_at ?? -1) < c.ev.created_at) newestByD.set(c.d, c);
  let name = '', live = 0, newer = false, latest = -1;
  for (const c of newestByD.values()) {
    if (!(await readable(c.record[0]))) { newer = true; continue; }
    try {
      const r = await refereeFor(c.record[0]);
      const v = RF.view(r, sk, Math.round(now()), RF.rebuild(r, sk, Math.round(now()), [c.record], []).state);
      if (!(v.terminal && !v.terminal.provisional)) live++;
      if (c.ev.created_at > latest) {
        latest = c.ev.created_at;
        name = cleanName((v.me === 0 ? readOfferTerms(v.terms[0])?.n : readAcceptTerms(v.terms[1])?.n) ?? '');
      }
    } catch { /* unreadable: not counted as live */ }
  }
  return { games: newestByD.size, live, name, answered, need, newer, forgotten, read: { pk: k.pk, copies, cursors } };
}
