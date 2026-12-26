// The outbox (DESIGN §5). Own events stay until the opponent acks or extends them (apply.ts) and are republished once
// per page session meanwhile (service-worker runs only send what hasn't met the success rule yet); acks, notes and
// what she already has leave on relay success.
// Targets = the game's list ∪ the build's list. Success = OKs from ≥2 distinct operators (and implementations) of the
// game's list; if fewer
// than 2 of the game's relays are reachable, 2 operators among all targets, with a warning. A duplicate publish is
// harmless (relays answer "duplicate:"), so nothing here is locked.
import * as db from './db';
import { send } from './bus';
import { now } from './clock';
import { allow, spent } from './caps';
import { sampleClock } from './clock';
import { BUILD_RELAYS, type RelayRef, type Ep } from './config';
import type { Game } from './model';
import type { NostrEvent } from './referee';
import { hex, utf8 } from './util';
import { CLOSED } from './relay';
import { exported } from './keys';

export interface RelayTry { ok?: boolean; msg?: string; at?: number; tries: number; next: number; run?: string }
/** One POST to one of the recipient's endpoints (status 0: no answer; -1: not sent, this device's own cap). */
export interface PushTry { u: string; at: number; status: number }
/** The POSTs so far, in order; `claim`: a run sending now (ms); `skip`: why no push is owed. */
export interface PushState { tries?: PushTry[]; claim?: number; skip?: string }

export interface OutEntry {
  id: string;                 // the event's id
  game: string;
  kind: 'join' | 'move' | 'ack' | 'declare' | 'note';
  ev: string;                 // the signed event, as published
  created: number;
  relays: Record<string, RelayTry>;
  ops: Record<string, string>;     // operator per target
  sws?: Record<string, string>;    // software per target (DESIGN §5: the two copies on two implementations)
  list: string[];             // the game's own list (the success rule counts these)
  done?: number;              // success rule met
  warn?: string;
  eps?: Ep[];                 // own events: the recipient's endpoints, in order
  push?: PushState;
  acks?: string;              // acks: the acked event
  /** Own events the opponent acked or answered before reaching their relays (a share link, a push): no push is owed
   *  any more, but publishing goes on until the rule is met (the game's copy lives on relays). */
  acked?: boolean;
  /** Leaves once on relays and pushed (a concession, time given: nothing answers them). */
  once?: boolean;
  /** A chain event's seq (moves, declarations). */
  seq?: number;
  /** The Worker (its host) stored it in her topic's mailbox: a push answered {stored: true} (push.ts). */
  worker?: string;
  /** Its first publish reached no relay (no connection): it waits for its game's next completed catch-up, and is
   *  withheld if my other device's event at its seq comes (apply.ts; DESIGN §7b: the move made where the player is
   *  wins). This device's own clock (Date.now), as the catch-up's `fetched:` stamp it is compared with (sync.ts). */
  offlineAt?: number;
}

/** Set by the modules that own them (no import cycle). */
export const hooks: {
  /** Every event of a game from its relays when relays of 2 operators answered fully, else null (sync.ts). */
  fetchGame?: (g: Game) => Promise<NostrEvent[] | null>;
  /** Whether a move made offline and never sent may go out: on the game's canonical chain, or one the referee keeps
   *  off it (apply.ts sendable: else Discarded, off the outbox, with the notice). */
  sendable?: (game: string, id: string) => Promise<boolean>;
  /** An own game event's first relay OK (apply.ts). */
  firstOk?: (game: string, id: string, ms: number) => Promise<void> } = {};

export interface Transport { publish(url: string, e: NostrEvent): Promise<{ ok: boolean; msg: string }> }

export function targets(list: RelayRef[]): RelayRef[] {
  const m = new Map<string, RelayRef>();
  for (const r of [...list, ...BUILD_RELAYS]) if (!m.has(r.url)) m.set(r.url, r);
  return [...m.values()];
}

export function makeEntry(g: Game, e: NostrEvent, kind: OutEntry['kind'], o: { acks?: string; seq?: number } = {}): OutEntry {
  const t = targets(g.relays);
  return {
    id: e.id, game: g.id, kind, ev: JSON.stringify(e), created: now(),
    relays: Object.fromEntries(t.map(r => [r.url, { tries: 0, next: 0 }])), ops: Object.fromEntries(t.map(r => [r.url, r.op])),
    sws: Object.fromEntries(t.filter(r => r.sw).map(r => [r.url, r.sw!])),
    list: g.relays.map(r => r.url), eps: kind === 'ack' ? undefined : g.oppEps,
    push: kind === 'ack' ? undefined : g.oppEps?.length ? {} : { skip: 'no endpoint' }, ...o,
    // Signed with no network (its page may die before a first publish tries): held like one that found no relay.
    ...(o.seq !== undefined && globalThis.navigator?.onLine === false ? { offlineAt: Date.now() } : {}),
  };
}

const BACKOFF = [2e3, 5e3, 15e3, 60e3, 300e3];
const FUTURE = /future|too far|too late|creation date|created_at/i;
/** A relay that may still take the event: it did, it wasn't tried yet, or it answered with a refusal that isn't final
 *  (rate-limited, a clock). Unreachable (our "error:") and finally refused relays can't. */
const canAccept = (r: RelayTry) => r.ok || r.tries === 0 || (!!r.msg && !/^error:/.test(r.msg) && r.next !== Infinity);

/** DESIGN §5: OKs from 2 relays of the game's list with different operators — and different software, when the list
 *  names two implementations (one strfry bug or policy mustn't hold both copies); when fewer than 2 of its operators can
 *  still accept (offline, or refusing — the web-of-trust risk), 2 operators among all targets, with a warning; copies
 *  on one implementation only, while the other can't take it, also succeed with a warning. */
export function success(e: OutEntry): { ok: boolean; warn?: string } {
  // The Worker's stored copy (her topic's mailbox: a push answered {stored: true}) counts as one more operator of the
  // game's list, with its own software: she reads it there (later-phases §4).
  const W = e.worker ? 'worker:' + e.worker : '';
  const withW = (urls: string[]) => W ? [...urls, W] : urls;
  const sw = (u: string) => u === W ? 'worker' : e.sws?.[u] || '';
  const op = (u: string) => u === W ? W : e.ops[u] ?? u;
  const opsOf = (urls: string[]) => new Set(urls.map(op)).size;
  const of = (urls: string[], f: (r: RelayTry) => boolean) => urls.filter(u => e.relays[u] && f(e.relays[u]));
  // A pair of distinct operators and distinct (known) software among `urls`.
  const spans = (urls: string[]) => urls.some(a => urls.some(b => op(a) !== op(b) && sw(a) && sw(b) && sw(a) !== sw(b)));
  const listImpls = new Set(e.list.map(sw).filter(Boolean)).size;
  const okList = withW(of(e.list, r => !!r.ok));
  if (opsOf(okList) >= 2 && (listImpls < 2 || spans(okList))) return { ok: true };
  if (opsOf(okList) >= 2 && !spans(withW(of(e.list, canAccept)))) return { ok: true, warn: 'this game’s copies are on one relay software only' };
  if (opsOf(withW(of(e.list, canAccept))) < 2 && opsOf(withW(of(Object.keys(e.relays), r => !!r.ok))) >= 2) return { ok: true, warn: 'fewer than 2 of this game’s relay operators take it' };
  return { ok: false };
}

/** Whether `e` still needs relay attempts in this run. `reconnected`: connection failures are retried at once.
 *  `pendingOnly` (service-worker runs): only events not yet meeting the success rule — the full republish of own events
 *  happens once per page session, not on every push and app switch (relays' per-IP limits). */
export function owed(e: OutEntry, run: string, t = now(), reconnected = false, pendingOnly = false): string[] {
  if (pendingOnly && e.done) return [];
  return Object.entries(e.relays)
    // Worker runs (`pendingOnly`) skip relays that already took it (per-IP limits); a page session republishes all once.
    .filter(([, r]) => (r.next <= t || (reconnected && /^error:/.test(r.msg ?? ''))) &&  !(pendingOnly && r.ok) && (e.kind === 'ack' ? !r.ok && !e.done : r.run !== run))
    .map(([u]) => u);
}

/** Publishes every due entry to every relay owed in this `run`; resolves once each met the success rule (or every relay
 *  answered). `inflight`: entries a flush of this context is publishing now — skipped, so a new move goes out at once
 *  instead of waiting behind a slow relay's timeout in an earlier flush. */
export async function flush(tr: Transport, run: string, reconnected = false, pendingOnly = false, inflight?: Set<string>): Promise<void> {
  const t = now();
  // (A once-entry whose push finished after its publish leaves here; so does anything already on relays for a game that
  // is decided or declined — no republishing on every open forever.)
  const games = new Map((await db.all<Game>('games')).map(g => [g.id, g]));
  for (const e of await db.all<OutEntry>('outbox')) {
    const g = games.get(e.game);
    // (Never while a push is still owed: a closed app's worker publishes, then its pushAll comes after this flush.)
    if (e.done && !pushOwed(e) && (e.once || (g?.terminal && !g.terminal.provisional) || g?.declined || !g)) await db.del('outbox', e.id);
  }
  const due: OutEntry[] = [];
  for (const e of await db.all<OutEntry>('outbox')) {
    if (inflight?.has(e.id) || !owed(e, run, t, reconnected, pendingOnly).length) continue;
    // Made while offline: not before its game was fetched since (the apply path withholds it if that brings my other
    // device's event at its seq), and not once it has left the canonical chain by any path (a rebuild, a merge) — for
    // an identity that can be elsewhere (keys.ts exported): a single device's move has no other to lose to.
    if (e.offlineAt && !e.worker && !Object.values(e.relays).some(r => r.ok) && await exported()) {
      if (((await db.kv.get<number>('fetched:' + e.game)) ?? 0) <= e.offlineAt) continue;
      const g = games.get(e.game);
      // (A busy game waits for the next flush.)
      if (g?.state && e.kind === 'move' && hooks.sendable && !(await hooks.sendable(g.id, e.id).catch(() => false))) continue;
    }
    due.push(e);
  }
  for (const e of due) inflight?.add(e.id);
  // (Settled once each met the success rule; the slower relays' answers are recorded as they come, in flight till then.)
  await Promise.all(due.map(e => { const p = publishEntry(tr, e, run, reconnected, pendingOnly); p.all.finally(() => inflight?.delete(e.id)); return p.settled; }));
}

/** Publishes `e` to every relay owed in this run, each answer recorded as it comes — the success rule, "Sent" and a
 *  taker's first OK follow the relays that answer first, not the slowest (a dead one holds its publish for the open
 *  timeout). `settled`: once the entry met the success rule or every relay answered; `all`: once every relay answered. */
function publishEntry(tr: Transport, e: OutEntry, run: string, reconnected: boolean, pendingOnly: boolean): { settled: Promise<void>; all: Promise<void> } {
  const ev = JSON.parse(e.ev) as NostrEvent;
  // DESIGN §7: an own event's first relay OK starts her clock as I count it (the referee's Published, apply.ts) — as it
  // arrives, not after the slowest relay.
  let first = e.kind !== 'ack' && e.kind !== 'note' && !Object.values(e.relays).some(r => r.ok);
  let clock = false, settle!: () => void;
  const settled = new Promise<void>(r => { settle = r; });
  const all = Promise.all(owed(e, run, now(), reconnected, pendingOnly).map(async u => {
    const r = await allow('relay', u) ? await tr.publish(u, ev).then(async r => { if (!/^error:/.test(r.msg)) await spent('relay', u); return r; }) : { ok: false, msg: 'error: offline or own cap' };
    if (r.ok && first) { first = false; await hooks.firstOk?.(e.game, e.id, now()).catch(() => {}); }
    if (!r.ok && FUTURE.test(r.msg) && !clock) { clock = true; sampleClock().catch(() => {}); }
    // (A socket this context closed — its run over, the success rule met — says nothing of the relay.)
    if (r.msg === 'error: ' + CLOSED) return;
    if (await record(e, u, r, run).catch(() => false)) settle();
  })).then(() => settle(), () => settle());
  return { settled, all };
}

/** One relay's answer to `e`'s publish, recorded; whether the entry now meets the success rule (or is gone). */
async function record(e: OutEntry, u: string, res: { ok: boolean; msg: string }, run: string): Promise<boolean> {
  const at = now();
  let became = false, warn: string | undefined, firstOnList = false;
  const next = await db.update<OutEntry>('outbox', e.id, cur => {
    // (Each attempt from scratch: a lost connection's retry runs this again.)
    became = false; warn = undefined; firstOnList = false;
    if (!cur) return undefined;
    const r = cur.relays[u] ?? { tries: 0, next: 0 };
    // A refusal is final for that relay and event (repeated ones get IPs banned: damus after 10), except
    // `rate-limited:`, our own `error:` (no connection, no OK) and a future-dated refusal (a clock).
    const final = !res.ok && !/^(rate-limited:|error:)/.test(res.msg) && !FUTURE.test(res.msg);
    const wait = final ? Infinity : /^rate-limited:/.test(res.msg) ? 300e3 : BACKOFF[Math.min(r.tries, BACKOFF.length - 1)];
    // (The taker's game waits for a first OK on the Offer's list: told when it comes, not on every republish.)
    firstOnList = cur.kind === 'join' && res.ok && cur.list.includes(u) && !cur.list.some(x => cur.relays[x]?.ok);
    const relays = { ...cur.relays, [u]: res.ok ? { ok: true, msg: res.msg, at, tries: r.tries + 1, next: 0, run } : { ...r, msg: res.msg, at, tries: r.tries + 1, next: at + wait, run: r.run } };
    const n: OutEntry = { ...cur, relays };
    if (!n.done) { const s = success(n); if (s.ok) { n.done = at; n.warn = s.warn; became = true; warn = s.warn; } }
    // (Not one the Worker already holds for her: it is out. Nor while the device is online: relays out of reach then —
    // a network that blocks WebSockets — would hold it for good, while its push reaches her.)
    if (n.seq !== undefined && !n.offlineAt && !n.worker && globalThis.navigator?.onLine === false && !Object.values(relays).some(x => x.ok) && /^error:/.test(res.msg)) n.offlineAt = Date.now();
    return n;
  });
  await db.log({ game: e.game, ev: res.ok ? 'ok' : 'fail', kind: e.kind, hash: e.id, relay: u, msg: res.msg });
  if (became) await db.log({ game: e.game, ev: 'published', kind: e.kind, hash: e.id, ms: Math.round(at - e.created), why: warn });
  // Pages show "Sending…" until the rule is met, and the taker's game waits for a first OK on the Offer's list: tell
  // them then.
  if (became || firstOnList) send({ t: 'changed', game: e.game });
  // The soak measures the ≥2-operator gate from the phones (DESIGN §14): the next ack carries this one's time.
  if (became && e.kind === 'ack') await db.kv.set('ackMs:' + e.game, Math.round(at - e.created));
  // Acks, and own events she already has, leave once on relays (nothing else is owed for them).
  if (next?.done && (next.kind === 'ack' || next.acked || (next.once && !pushOwed(next)))) await db.del('outbox', e.id);
  return !next || !!next.done;
}

/** The Worker stored `id` in her topic's mailbox (a push answered {stored: true}: push.ts): one more operator for the
 *  success rule, her clock's start as I count it where no relay took it yet (Published, DESIGN §7), and the entry
 *  leaving as a relay's OK would let it. */
export async function workerStored(id: string, host: string): Promise<void> {
  const t = now();
  let became = false, first = false, warn: string | undefined;
  const next = await db.update<OutEntry>('outbox', id, cur => {
    became = false; first = false; warn = undefined;
    if (!cur || cur.worker) return undefined;
    first = cur.kind !== 'ack' && cur.kind !== 'note' && !Object.values(cur.relays).some(r => r.ok);
    const n: OutEntry = { ...cur, worker: host };
    if (!n.done) { const s = success(n); if (s.ok) { n.done = t; n.warn = s.warn; became = true; warn = s.warn; } }
    return n;
  }, true);
  if (next?.worker !== host) return;
  if (first) await hooks.firstOk?.(next.game, id, t).catch(() => {});
  if (became) await db.log({ game: next.game, ev: 'published', kind: next.kind, hash: id, ms: Math.round(t - next.created), why: warn ?? 'with the Worker’s copy' });
  // (Pages show a move the Worker holds as sent, and the taker's game its rack once its Accept is stored where the inviter
  // will look: DESIGN §6.)
  send({ t: 'changed', game: next.game });
  if (next.done && (next.acked || (next.once && !pushOwed(next)))) await db.del('outbox', id);
}

export const tryOk = (t?: PushTry) => !!t && t.status >= 200 && t.status < 300;
/** Some endpoint took it. */
export const pushedOk = (p?: PushState) => !!p?.tries?.some(tryOk);
/** A push is owed until an endpoint took it, or it was found unnecessary (`skip`). */
export const pushOwed = (e: OutEntry) => !!e.push && !e.push.skip && !pushedOk(e.push) && !e.acked;

// ---- relay lists ---------------------------------------------------------------------------------------------------

export type RelayTriple = [string, string, string];
/** A relay list as published under /d/<sha256>/relays.txt (research/tools/relays): one "url\toperator\tsoftware" line per
 *  relay (older lists: no software), sorted, each ending in a newline. */
export const listText = (r: RelayTriple[]) => r.map(([u, op, sw]) => sw ? `${u}\t${op}\t${sw}\n` : `${u}\t${op}\n`).sort().join('');
export const triples = (l: RelayRef[]): RelayTriple[] => l.map(x => [x.url, x.op, x.sw ?? '']);
export const listHash = async (r: RelayTriple[]) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(listText(r)))));

/** A list this build doesn't ship, by hash, from /d/ (DESIGN §5: never silently another list). */
async function fetchList(h: string): Promise<RelayTriple[] | null | 'offline'> {
  let res: Response;
  try { res = await fetch(`/d/${h}/relays.txt`); } catch { return 'offline'; }
  try {
    if (!res.ok || (res.headers.get('Content-Type') ?? '').startsWith('text/html')) return null;
    const text = await res.text();
    if (hex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(text)))) !== h) return null;
    return text.split('\n').filter(Boolean).map(l => { const [u, op, sw] = l.split('\t'); return [u, op, sw ?? ''] as RelayTriple; });
  } catch { return null; }
}

/** An Offer's relay list from its terms: the build list's hash, a list by hash from /d/, or the list itself. */
export async function relaysOf(r: string | RelayTriple[]): Promise<RelayTriple[] | 'offline' | 'unknown-list'> {
  if (typeof r !== 'string') return r;
  const own = triples(BUILD_RELAYS);
  const got = r === await listHash(own) ? own : await fetchList(r);
  if (got === 'offline') return 'offline';
  if (!got) { db.log({ ev: 'invite', msg: `relay list ${r.slice(0, 12)}… not found` }); return 'unknown-list'; }
  return got;
}
