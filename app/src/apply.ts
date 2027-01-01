// The one apply path (DESIGN §5) for games on the referee: every writer — a page's sockets, the service worker's push
// payload, relay catch-up, ntfy's cache, a share link — hands raw events to `incoming`, which routes them (the author
// and the p tag → a game; the p tag → an Offer for an Accept) and applies them with the game's own referee module
// (DESIGN §4) under a per-game Web Lock. The referee verifies, decrypts, checks, dedupes and signs the acks; the new
// state, its outbox changes and the log row land in one strict transaction; the UI re-reads IndexedDB on "changed".
import * as RF from '../../crates/referee/js/referee.ts';
import * as db from './db';
import { send } from './bus';
import { now, sampleClock } from './clock';
import { identity, exported, myTopic, myEndpoints, standaloneIos, onFcm, mailboxOnly } from './keys';
import { referee, refereeFor, verify, linkKey, type NostrEvent } from './referee';
import { makeEntry, hooks, pushedOk, type OutEntry, type PushState } from './outbox';
import { DEFAULT_NAME, over, fromView, gameFrom, readAcceptTerms, readAck, readNote, ackPayload, appPayload, ptag, rematchLive, notifiedKey, endKey as endClaim, noteKey, proposeKey, type Game, type Offer, type Path } from './model';
import { hex, unhex, pinned, pinnedPath, sameBytes, b64url, withTimeout } from './util';
import { LEXICON, shaOf } from './rules';
import { appendChat, chatKey, chatText, muteKey, type Chat, type ChatLine } from './chat';

/** An own event as committed (the delivered tick and the push state live here; the referee keeps every event). */
export interface StoredEvent {
  id: string; game: string; kind: OutEntry['kind']; mine: true; ev: string; created: number; at: number;
  /** Her ack: when she says she had it, how it came (her payload's path and delay), when the ack came. */
  ack?: { path?: Path; dl?: number; at: number; rt: number };
  push?: PushState;
}

export type Result = 'applied' | 'dup' | 'stale' | 'gap' | 'rejected' | 'later';
/** What applying an event came to; `busy`: its game (or invite) stayed locked, so it wasn't tried. */
export interface Answer { r: Result; game: string; applied?: RF.Applied; busy?: true }

// ---- the referee of a game --------------------------------------------------------------------------------------

const words = new Map<string, Promise<Uint8Array>>();
/** A game's lexicon by its pin (the view's `lexicon`: its word graph's SHA-256) — this build's, else its file as the
 *  offline cache or the directory's manifest names it (util.ts pinnedPath) — checked. */
export function lexiconBytes(hash: string): Promise<Uint8Array> {
  let p = words.get(hash);
  if (!p) {
    p = (async () => pinned(hash === shaOf(LEXICON.graph) ? LEXICON.graph : await pinnedPath(hash)))()
      .catch(e => { throw new Error('the game’s word list isn’t available (' + String((e as Error)?.message ?? e) + ')'); });
    p.catch(() => words.delete(hash));
    words.set(hash, p);
  }
  return p;
}

/** The module of the game's protocol version; `withWords`: with its word list resident (Move, Preview and Check need
 *  it; Apply works without — a play is then applied unchecked, and checked when a page opens the game). */
export async function refFor(g: { version: number; lexicon: string }, withWords = false): Promise<RF.Referee> {
  const r = await refereeFor(g.version);
  if (!withWords) return r;
  const b = await lexiconBytes(g.lexicon);
  return r.withLexicon(g.lexicon, () => b);
}

/** The view of a game's state, now. */
export async function viewOf(g: Pick<Game, 'version' | 'lexicon' | 'state'>, r?: RF.Referee): Promise<RF.View> {
  return RF.view(r ?? await refFor(g), await identity(), Math.round(now()), g.state);
}

/** A game record refreshed from a new state; `by`: whose event made it (an end appearing or changing is kept as theirs:
 *  the service worker announces hers only — Game.endBy). */
export async function withState(g: Game, state: Uint8Array, r?: RF.Referee, by?: 'me' | 'her'): Promise<Game> {
  const v = await viewOf({ ...g, state }, r);
  const next: Game = { ...g, state, ...fromView(v), updated: now() };
  return { ...next, endBy: endByOf(g, next, by) };
}
const endKey = (t?: Game['terminal']) => t ? `${t.end}:${t.provisional ? 1 : 0}` : '';
/** Whose event brought the game's end in an apply that may have settled held events besides its own: the last one
 *  applied of the kind that ends a game so — a move (the rules' end, the turn cap), a proposal to end now (an agreed end
 *  or call-off); else the arrival's. */
function endedBy(next: Pick<Game, 'terminal'>, v: RF.View, mine: boolean, res: RF.Applied): 'me' | 'her' {
  const t = next.terminal;
  const kind = !t ? undefined : t.end === 0 || t.end === 8 ? RF.Type.turn : t.end === 7 || (t.end === 3 && t.seat === 2) ? RF.Type.abort : undefined;
  const last = kind === undefined ? undefined : res.settled.findLast(s => s.type === kind);
  return last ? (last.seat === v.me ? 'me' : 'her') : mine ? 'me' : 'her';
}
/** Who brought the game's end as it stands: kept while it stands, set as it appears or changes (unknown from a batch:
 *  Rebuild, a merge). */
export const endByOf = (prev: Pick<Game, 'terminal' | 'endBy'>, next: Pick<Game, 'terminal'>, by?: 'me' | 'her'): Game['endBy'] =>
  endKey(prev.terminal) === endKey(next.terminal) ? prev.endBy : next.terminal ? by : undefined;

// ---- routing ----------------------------------------------------------------------------------------------------

export interface Routed { e: NostrEvent; game?: Game; offer?: Offer; mine: boolean }

const isEvent = (e: unknown): e is NostrEvent => {
  const x = e as NostrEvent;
  return !!x && typeof x === 'object' && typeof x.id === 'string' && typeof x.pubkey === 'string' && typeof x.sig === 'string'
    && Number.isSafeInteger(x.created_at) && Number.isSafeInteger(x.kind) && Array.isArray(x.tags) && typeof x.content === 'string';
};

/** DESIGN §4 routing: her event to the game whose opponent key wrote it; an own event (another device's) to the game
 *  its p tag names; an event p-tagged to an Offer's inviter key by an unknown author is a candidate Accept. Signature
 *  checked here (an identity-level op, on the current module); everything else is the game's module's. */
export async function route(raw: unknown): Promise<Routed | null> {
  if (!isEvent(raw)) return null;
  const e = raw;
  const p = ptag(e);
  const g = await gameByKeys(e.pubkey, p);
  const offer = g ? undefined : (await db.all<Offer>('offers')).find(o => o.me === p && o.state);
  if (!g && !offer) return null;
  if (!verify(await referee(), e)) return null;
  return { e, game: g, offer, mine: !!g && g.me === e.pubkey };
}

/** Each game by its keys — hers, and mine with hers — kept in memory (a catch-up routes hundreds of events: each would
 *  read every game's state), rebuilt when a key isn't in it. */
let byKey: Map<string, string> | null = null;
async function gameByKeys(author: string, p: string | undefined): Promise<Game | undefined> {
  for (let fresh = false; ; fresh = true) {
    if (!byKey || fresh) {
      byKey = new Map();
      for (const g of await db.all<Game>('games')) if (g.state) { byKey.set('o' + g.opp, g.id); byKey.set(`m${g.me}:${g.opp}`, g.id); }
    }
    const id = byKey.get('o' + author) ?? (p ? byKey.get(`m${author}:${p}`) : undefined);
    const g = id ? await db.get<Game>('games', id) : undefined;
    if (g?.state || fresh) return g?.state ? g : undefined;
  }
}

/** Routes and applies one raw event (from any source). */
export async function incoming(raw: unknown, path: Path, relay: string | undefined): Promise<Answer | null> {
  const x = await route(raw);
  return x && await applyRouted(x, path, relay);
}

/** A game's lock was held by someone else for 8 s (a suspended page): a page action says so instead of vanishing. */
export class Busy extends Error { constructor() { super('This game is busy on this device: try again.'); } }

async function locked(lock: string, game: string, fn: () => Promise<{ r: Result; wrote: boolean; ack?: boolean; applied?: RF.Applied; game?: string }>): Promise<Answer> {
  // Bounded: a suspended page holding the lock must not stall a push handler (the event comes again by catch-up).
  const got = await navigator.locks.request(lock, { signal: AbortSignal.timeout(8000) }, fn).catch(e => {
    if ((e as DOMException)?.name === 'AbortError' || (e as DOMException)?.name === 'TimeoutError') return null;
    throw e;
  });
  if (!got) { db.log({ game, ev: 'lock', msg: 'game busy for 8 s: left to the next catch-up' }); return { r: 'rejected', game, busy: true }; }
  const id = got.game ?? game;
  if (got.wrote) send({ t: 'changed', game: id });
  if (got.ack) send({ t: 'outbox' });
  return { r: got.r, game: id, applied: got.applied };
}

/** Runs `fn` on the game under its lock and stores what it returns (a page's own actions use it too; Busy when the
 *  lock stayed taken). Pre-loads the game's referee (and word list when `words`) outside the lock so fetches never hold it. */
export async function withGame<T>(id: string, fn: (g: Game) => Promise<{ g: Game; out?: OutEntry[]; own?: StoredEvent[]; drop?: string[]; known?: string[]; kvDel?: string[]; noted?: string; chat?: { line: ChatLine; muted: boolean; here?: boolean }; log?: Record<string, unknown>; value?: T } | null>, words = false): Promise<T | undefined> {
  const pre = await db.get<Game>('games', id);
  if (pre?.state) await refFor(pre, words);
  let value: T | undefined;
  const res = await locked('game:' + id, id, async () => {
    const g = await db.get<Game>('games', id);
    if (!g) return { r: 'stale', wrote: false };
    const res = await fn(g);
    if (!res) return { r: 'stale', wrote: false };
    value = res.value;
    await write(res.g, res.out ?? [], res.drop ?? [], res.own ?? [], res.log, { known: res.known, kvDel: res.kvDel, noted: res.noted, chat: res.chat });
    return { r: 'applied', wrote: true, ack: !!res.out?.length };
  });
  if (res.busy) throw new Busy();
  return value;
}

/** The ack payload this device states for an event of hers. */
async function myAck(path: Path, createdAt: number, t: number, extra: { pl?: number; tr?: number; nt?: number } = {}) {
  const ep = await myEndpoints();
  return ackPayload({ p: path, dl: Math.max(0, Math.round(t - createdAt * 1000)), rt: t, ep: ep.length ? ep : undefined, ios: await standaloneIos() ? 1 : undefined, fcm: await onFcm() ? 1 : undefined, np: await mailboxOnly() ? 1 : undefined, ...extra });
}

const status = (e: unknown) => e instanceof RF.RefereeError ? e.status : undefined;

/** Events that came dated ahead of this clock (status 14): its offset was taken again, once for each. */
const ahead = new Set<string>();

export async function applyRouted(x: Routed, path: Path, relay: string | undefined): Promise<Answer> {
  const apply = () => x.offer ? applyAccept(x.offer, x.e, path, relay) : applyGame(x, path, relay);
  let res = await apply();
  // (The offset may be stale, the device's own clock set right since: her move would wait for as long as it was off.)
  if (res.r === 'later' && !ahead.has(x.e.id) && ahead.add(x.e.id) && await withTimeout(sampleClock(), 3000).catch(() => false)) res = await apply();
  if (x.offer) return res;
  // A game of mine whose taker just made the first move: the same friend's other Accept is set aside now.
  // (Not awaited: settleOffer's own fetch comes through here, and would wait on itself.)
  if (res.applied?.fresh && res.applied.type === RF.Type.turn && x.game!.host && x.game!.offer && x.game!.seq <= 2) settleOffer(x.game!.offer).catch(() => {});
  return res;
}

async function applyGame(x: Routed, path: Path, relay: string | undefined): Promise<Answer> {
  // Its referee (version and word list are fixed for life) is resolved outside the game lock.
  const first = await applyOnce(x, path, relay, await refFor(x.game!), false);
  if (first.r !== 'gap') return first;
  // 11 is also a play forking past the per-seq cap seen without the word list: retry once with it, after Check.
  const rw = await refFor(x.game!, true).catch(() => null);
  return rw ? applyOnce(x, path, relay, rw, true) : first;
}

function applyOnce(x: Routed, path: Path, relay: string | undefined, r: RF.Referee, withWords: boolean): Promise<Answer> {
  const id = x.game!.id;
  return locked('game:' + id, id, async () => {
    const g = await db.get<Game>('games', id);
    if (!g?.state) return { r: 'stale', wrote: false };
    // Refused for good after a re-sync (DESIGN §6): later copies change nothing.
    if (g.refusedIds?.includes(x.e.id)) return { r: 'dup', wrote: false };
    const t = Math.round(now());
    let checked: Pick<Game, 'refused' | 'refusedIds'> | undefined;
    const me = await identity();
    // Her events: this device's receipt, acked in the same call. Mine (another device's): fetched from a relay, its
    // fetch time stands in for a missed relay OK; from a link, 0 (DESIGN §4 host rules).
    const received = x.mine && path === 'link' ? 0 : t;
    const extra = g.kind === 'soak' ? { pl: await db.kv.get<number>('ackMs:' + g.id), tr: await db.kv.get<number>('tapToRack:' + g.id), nt: await db.kv.get<number>('notifyMs:' + g.id) } : {};
    let res: RF.Applied;
    const ack = x.mine ? undefined : await myAck(path, x.e.created_at, t, extra);
    try {
      if (withWords) {
        const c = RF.check(r, me, g.state);
        res = RF.apply(r, me, t, received, c.state, x.e, ack);
        const fresh = c.refused.map(x => hex(x.id)).filter(id => !g.refusedIds?.includes(id));
        if (fresh.length) checked = { refused: (g.refused ?? 0) + fresh.length, refusedIds: [...(g.refusedIds ?? []), ...fresh].slice(-20) };
      } else res = RF.apply(r, me, t, received, g.state, x.e, ack);
    } catch (err) {
      const s = status(err);
      if (s === 7) return { r: 'stale', wrote: false };
      if (s === 11 || s === 14) {
        // Waits for an event it builds on (or its date): applied again after the next catch-up (retryPending).
        if (g.pending?.some(p => p.includes(x.e.id))) return { r: s === 11 ? 'gap' : 'later', wrote: false };
        await write({ ...g, pending: [...(g.pending ?? []), JSON.stringify(x.e)].slice(-50) }, [], [], [], { ev: 'arrival', hash: x.e.id, path, relay, result: s === 11 ? 'gap' : 'later' });
        return { r: s === 11 ? 'gap' : 'later', wrote: true };
      }
      if (s === 8 || s === 9) {
        // DESIGN §6: re-synced first (one Rebuild with every event of the game, rebuildGame); shown refused only if
        // it still is.
        await write({ ...g, resync: true }, [], [], [], { ev: 'refused', hash: x.e.id, path, relay, status: s, why: 're-sync due' });
        return { r: 'rejected', wrote: true };
      }
      throw err;
    }
    // Notes and acks always read new (ops.rs Apply), and relays bring them again on every catch-up: each is taken once,
    // by id (marked in the write below) — a soak note of hers also on each push copy (its sender measures which paths
    // delivered, as the headless receiver answers: crates/soak receive.rs).
    const noted = res.type === RF.Type.note || res.type === RF.Type.ack ? 'noted:' + x.e.id : undefined;
    if (noted && await db.kv.get(noted) && !(g.kind === 'soak' && path === 'push' && res.type === RF.Type.note && !x.mine)) return { r: 'dup', wrote: false, applied: res };
    // Nothing new (another copy of an applied event): nothing to write.
    if (!res.fresh && !res.acks.length && !res.rolledBack.length && sameBytes(res.state, g.state)) return { r: 'dup', wrote: false, applied: res };
    const v = await viewOf({ ...g, state: res.state }, r);
    let next: Game = { ...g, ...checked, state: res.state, ...fromView(v), updated: now() };
    next.endBy = endByOf(g, next, endedBy(next, v, x.mine, res));
    next.pending = (g.pending ?? []).filter(p => !p.includes(x.e.id));
    // A held event refused once its parent arrived: re-synced like an 8/9.
    if (res.refusals.length) next.resync = true;
    if (!x.mine && res.fresh && res.type === RF.Type.turn) next.arrivedAt = t;
    // Where I push to her: her acks' endpoints, as they are now (the newest event that names them).
    if (!x.mine && res.type === RF.Type.ack) {
      const pl = readAck(res.app);
      // (The flags describe the devices behind those endpoints: her devices share her topic, so an ack naming the same
      // endpoints adds its device's flags rather than flipping them — the backstop fails toward a push; new endpoints
      // start over. An ack from her other device without any leaves them. A mailbox only (np) holds while every ack of
      // those endpoints says so: one device of hers that shows pushes keeps them pushed to and parked on.)
      if (pl?.ep && x.e.created_at >= next.oppEpsAt) {
        const same = JSON.stringify(pl.ep) === JSON.stringify(next.oppEps);
        next = { ...next, oppEps: pl.ep, oppIos: !!pl.ios || (same && !!next.oppIos), oppFcm: !!pl.fcm || (same && !!next.oppFcm), oppNoPush: !!pl.np && (!same || next.oppNoPush !== false), oppEpsAt: x.e.created_at };
      }
    }
    // What she has of mine: an event her ack names, and every own chain event her latest move answered. Their outbox
    // entries leave once on relays (no push is owed for them any more).
    const known = !x.mine && res.fresh && res.type === RF.Type.turn ? await answered(v, g.id) : [];
    if (!x.mine && res.ack) { known.push(hex(res.ack.id)); next.oppHeard = true; }
    // DESIGN §7b: own events that left the chain (another device's won), and a move made here offline beside my other
    // device's link.
    const settled = await settleOwn(next, r, res.rolledBack.map(b => hex(b)), res.forks);
    next = settled.g;
    const drop = settled.drop;
    const out = res.acks.map(a => makeEntry(next, a, 'ack'));
    // My own note from my other device: time I gave her (no claim of mine before it, here too), a rematch invite I sent
    // in this game (its Offer held here is marked so: GameView links it, nextGame weighs it).
    if (x.mine && res.fresh && res.type === RF.Type.note) {
      const n = readNote(res.app);
      if (n?.give) next.snoozed = Math.max(next.snoozed ?? 0, n.give);
      if (n?.rm) {
        const k = await linkKey(n.rm);
        for (const o of await db.all<Offer>('offers')) if (!o.sentIn && k && await linkKey('#j=' + (o.short ?? b64url(o.offer))) === k) await db.update<Offer>('offers', o.id, c => c && { ...c, sentIn: g.id });
      }
    }
    if (!x.mine && res.type === RF.Type.note) {
      const n = readNote(res.app);
      // Her promise of time (DESIGN §7): shown to me while it lasts (at most a month ahead: a bound, not a rule).
      if (n?.give && n.give < t + 31 * 864e5) next.given = Math.max(next.given ?? 0, n.give);
      // (Her newest invite: an older note a slower relay brings late doesn't replace it.)
      if (n?.rm && x.e.created_at * 1000 >= (next.rematchAt ?? 0)) { next.rematch = n.rm; next.rematchAt = x.e.created_at * 1000; }
      // A soak game's test move (crates/soak): answered with a receipt note — the ack payload and the noted id.
      if (g.kind === 'soak' && n?.soak) {
        // (Each measurement goes in one receipt: cleared once this one carries it — not on her acks, which carry none.)
        for (const [k, val] of [['tapToRack:', extra.tr], ['ackMs:', extra.pl], ['notifyMs:', extra.nt]] as const) if (val !== undefined) await db.kv.del(k + g.id);
        const pl = readAck(await myAck(path, x.e.created_at, t, extra));
        out.push(makeEntry(next, RF.note(r, me, t, next.state, appPayload({ ...pl, a: x.e.id })), 'ack'));
        next.noteAt = Math.max(next.noteAt ?? 0, x.e.created_at);
      }
    }
    // Her ack of an own event: its record keeps the receipt (Report a problem's view; the tick reads the view's acked).
    const own: StoredEvent[] = [];
    if (!x.mine && res.ack) {
      const ev = await db.get<StoredEvent>('events', hex(res.ack.id));
      const pl = readAck(res.app);
      if (ev && !ev.ack) own.push({ ...ev, ack: { path: pl?.p, dl: pl?.dl, at: res.ack.received, rt: t } });
    }
    // A chat line (DESIGN §7c), hers or my other device's: kept with the game (hers hidden and never unread while she's
    // muted), never logged.
    let chat: { line: ChatLine; muted: boolean } | undefined;
    if (res.type === RF.Type.note && res.fresh) {
      const c = readNote(res.app)?.c, text = c ? chatText(c) : '';
      if (text) chat = { line: { id: x.e.id, mine: x.mine, text, at: x.e.created_at * 1000 }, muted: !x.mine && !!(await db.kv.get(muteKey(g.oppIdentity ?? g.id))) };
    }
    await write(next, out, drop, own, { ev: 'arrival', kind: res.type, seq: res.seq, hash: x.e.id, path, relay, dl: Math.round(t - x.e.created_at * 1000), result: res.fresh ? 'applied' : 'dup', mine: x.mine }, { known, noted, chat });
    if (!x.mine && res.fresh) await seen(next, x.e.id, res);
    return { r: res.fresh ? 'applied' : 'dup', wrote: true, ack: out.length > 0, applied: res };
  });
}


/** Own moves the state before had on its chain and a Rebuild's (a heal, a self-index merge) doesn't. */
export async function leftChain(r: RF.Referee, beforeState: Uint8Array, afterState: Uint8Array): Promise<string[]> {
  const me = await identity(), t = Math.round(now());
  const before = RF.view(r, me, t, beforeState), after = RF.view(r, me, t, afterState);
  const kept = new Set(after.moves.filter(m => m.seat === after.me).map(m => hex(m.id)));
  return before.moves.filter(m => m.seat === before.me && !kept.has(hex(m.id))).map(m => hex(m.id));
}

/** Her event a visible page applied has been seen: the claims its notification would take (sw.ts) are taken, so a later
 *  copy pushed to the closed app doesn't announce it again. */
async function seen(g: Game, id: string, a: RF.Applied) {
  if ((globalThis as unknown as { document?: { visibilityState: string } }).document?.visibilityState !== 'visible') return;
  const proposal = a.type === RF.Type.abort && !!(g.flags & RF.Flag.endTheirs);
  for (const k of [notifiedKey(id), endClaim(g), a.type === RF.Type.note ? noteKey(g.id, readNote(a.app)) : '', proposal ? proposeKey(g) : '']) if (k) await db.claim(k);
}

/** What a new state settles for my own events (DESIGN §7b), on every path that changes one — an arrival, a Rebuild, a
 *  merge: own events that left the canonical chain (`left`) go off the outbox, one never sent only once Discard takes
 *  it (else it goes out after all); at a seq of the referee's `forks` where my other device's chain link stands beside a
 *  move made here offline that nobody has, that move is withheld (Discarded: the other's is the head here too; one the
 *  referee keeps goes out). Either way with the notice. */
export async function settleOwn(g: Game, r: RF.Referee, left: string[], forks: RF.Fork[]): Promise<{ g: Game; drop: string[] }> {
  let next = g;
  const drop = new Set<string>();
  if (!left.length && !forks.length) return { g, drop: [] };
  const outbox = new Map((await db.all<OutEntry>('outbox', 'game', g.id)).map(e => [e.id, e]));
  const unsent = (id: string) => { const e = outbox.get(id); return !!e && !e.acked && !pushedOk(e.push) && !Object.values(e.relays).some(x => x.ok); };
  let rolled = false;
  for (const id of left) {
    const d = unsent(id) ? await discarded(next, id, r) : { g: next, dropped: [] };
    if (!d) continue;
    next = d.g;
    for (const x of [id, ...d.dropped]) drop.add(x);
    rolled = true;
  }
  const here = new Set((await db.all<StoredEvent>('events', 'game', g.id)).map(e => e.id));
  const final = !!next.terminal && !next.terminal.provisional;
  const link = (f: RF.Fork) => f.type === RF.Type.turn || f.type === RF.Type.end || f.type === RF.Type.resign || (f.type === RF.Type.abort && final);
  for (const seq of new Set(forks.map(f => f.seq))) {
    const at = forks.filter(f => f.seq === seq);
    // (Only beside my other device's link: a move and a declaration both made here are no fork between devices.)
    if (!at.some(f => !here.has(hex(f.id)) && link(f))) continue;
    for (const f of at) {
      const id = hex(f.id);
      if (!outbox.get(id)?.offlineAt || !unsent(id) || drop.has(id)) continue;
      const d = await discarded(next, id, r);
      if (!d) continue;
      next = { ...d.g, withheld: { id, at: now(), seq } };
      for (const x of [id, ...d.dropped]) drop.add(x);
    }
  }
  // (Only while the game goes on: a move cut by an end — her claim, resignation, decline, an agreed end — wasn't my other
  // device's doing, and the game says how it ended.)
  if (rolled && !next.terminal) next = { ...next, rolledBack: { at: now(), seq: next.seq } };
  return { g: next, drop: [...drop] };
}

/** A game without a withheld own event (DESIGN §7b; referee Discard: no relay holds it, she hasn't seen it) — my other
 *  device's event at its seq the head — and what went with it (its own declarations there: off the outbox too); null
 *  when the referee keeps it (8: a resignation, an in-time move a claim would stand without: it goes out as usual); on
 *  any other failure, the game as it was (the move off the outbox all the same: the safe side). */
export async function discarded(g: Game, id: string, r: RF.Referee): Promise<{ g: Game; dropped: string[] } | null> {
  try {
    const d = RF.discard(r, await identity(), g.state, unhex(id));
    return { g: await withState(g, d.state, r), dropped: d.dropped.map(x => hex(x)) };
  } catch (e) {
    if (e instanceof RF.RefereeError && e.status === 8) { await db.log({ game: g.id, ev: 'withheld', hash: id, msg: 'kept by the referee: sent' }); return null; }
    // (Any other failure: withheld all the same, my head here — the safe side.)
    await db.log({ game: g.id, ev: 'withheld', hash: id, msg: 'not discarded: ' + String(e).slice(0, 80) });
    return { g, dropped: [] };
  }
}

/** What comes after a finished game with her: a later game with her, else the rematch invite to take — hers or mine,
 *  crossing ones settled by the lower link id (the same on both sides: one new game, not two) — else nothing. GameView,
 *  Home's line and the worker's alert all read this. */
export async function nextGame(g: Game, offers: Offer[], games: Game[]): Promise<{ later?: Game; hers?: string; mine?: Offer } | null> {
  const later = g.oppIdentity ? games.filter(x => x.oppIdentity === g.oppIdentity && x.created > g.created && x.kind === 'friend' && !x.declined).sort((x, y) => y.created - x.created)[0] : undefined;
  if (later) return { later };
  const mine = offers.find(o => (o.sentIn ?? o.rematchIn) === g.id && o.expires > now() && !o.superseded);
  const hers = rematchLive(g) ? g.rematch : undefined;
  if (hers && mine) {
    const [hk, mk] = await Promise.all([linkKey(hers), linkKey('#j=' + (mine.short ?? b64url(mine.offer)))]);
    return hk && mk && mk < hk ? { mine } : { hers };
  }
  return hers ? { hers } : mine ? { mine } : null;
}

/** My chain events her latest move answered (every own move before it, and my Accept): she has them. */
export async function answered(v: RF.View, game: string): Promise<string[]> {
  const last = v.moves.map(m => m.seat).lastIndexOf(1 - v.me);
  if (last < 0) return [];
  const out = v.moves.slice(0, last).filter(m => m.seat === v.me).map(m => hex(m.id));
  for (const e of await db.all<OutEntry>('outbox', 'game', game)) if (e.kind === 'join') out.push(e.id);
  return out;
}

/** An Accept of one of my Offers: a new game (its own state; the Offer state stays for other takers), then max takers.
 *  A taker's event that came before its Accept (11) waits on the Offer and is applied once the game exists. */
async function applyAccept(o: Offer, e: NostrEvent, path: Path, relay: string | undefined): Promise<Answer> {
  // Pre-load the offer's referee module outside the lock.
  await refereeFor(o.version);
  // (Max takers isn't settled here: only at a catch-up's end, after fetching the games it would decide: sync.ts.)
  const res = await locked('offer:' + o.id, o.id, async () => {
    const t = Math.round(now());
    const r = await refereeFor(o.version);
    const me = await identity();
    const cur = await db.get<Offer>('offers', o.id);
    if (!cur?.state) return { r: 'stale', wrote: false };
    // (Applied to a game already made from this taker's Accept — another device of mine applied it — the route found it.)
    let res: RF.Applied;
    try { res = RF.apply(r, me, t, t, cur.state, e, await myAck(path, e.created_at, t)); }
    catch (err) {
      const s = status(err);
      if (s === 11 && !cur.pending?.some(p => p.includes(e.id))) {
        await db.update<Offer>('offers', o.id, c => c && { ...c, pending: [...(c.pending ?? []), JSON.stringify(e)].slice(-20) });
        return { r: 'gap', wrote: false };
      }
      await db.log({ ev: 'refused', kind: 'accept', hash: e.id, status: s ?? String(err).slice(0, 100) });
      return { r: s === 7 ? 'stale' : s === 14 ? 'later' : 'rejected', wrote: false };
    }
    if (!res.newGame) return { r: 'dup', wrote: false };
    const v = RF.view(r, me, t, res.state);
    // (Another relay's copy of this Accept, routed before the first copy's game was written: it's a duplicate — writing
    // the game again would sign another ack and could overwrite a move applied to it since.)
    const held = await db.get<Game>('games', hex(v.gameId));
    // (Another Accept by the same key — not adopted — is no duplicate: it goes on to the game, as any event of hers.)
    if (held) return held.acceptKey?.[1] === e.id || !held.acceptKey ? { r: 'dup', wrote: false, applied: { ...res, newGame: false }, game: held.id } : { r: 'stale', wrote: false };
    const terms = readAcceptTerms(res.app);
    const g0 = gameFrom(v, res.state, { relays: o.relays, myTopic: await myTopic('topic'), created: t, myName: o.myName, oppEps: terms?.ep, oppEpsAt: e.created_at, oppIos: !!terms?.ios, oppFcm: !!terms?.fcm, oppNoPush: !!terms?.np });
    // My name for them: the one I gave the invite (for one taker), else the one I use in other games with them.
    const g: Game = { ...g0, nick: (o.max === 1 ? o.nick : undefined) ?? await knownNick(g0.oppIdentity) };
    const out = res.acks.map(a => makeEntry(g, a, 'ack'));
    await write(g, out, [], [], { ev: 'arrival', kind: RF.Type.accept, hash: e.id, path, relay, dl: Math.round(t - e.created_at * 1000), result: 'applied' }, { create: true });
    await seen(g, e.id, res);
    return { r: 'applied', wrote: true, ack: true, applied: res, game: g.id };
  });
  if (res.r === 'applied') {
    // Its taker's earlier events now have their game (the route finds it by author).
    const waiting = (await db.get<Offer>('offers', o.id))?.pending ?? [];
    if (waiting.length) {
      await db.update<Offer>('offers', o.id, c => c && { ...c, pending: (c.pending ?? []).filter(p => !waiting.includes(p)) });
      for (const p of waiting.map(p => JSON.parse(p) as NostrEvent).sort((a, b) => a.created_at - b.created_at)) await incoming(p, path, relay).catch(() => null);
    }
  }
  return res;
}

/** Max takers (DESIGN §5, §6), what it would turn away now from what this device holds: [game, why] pairs. Accepts
 *  beyond the limit go (`surplus`, no result, no loss) in the referee's order — max(created_at, the Offer's created),
 *  then id — except a game already started (moved in, or over). An Accept under the same name as one kept is the same
 *  friend accepting twice (an in-app browser, then Safari): while neither has started (or shown its rack here) the
 *  inviter chooses (GameView), else the other is set aside as `switched`. */
async function plan(o: Offer): Promise<[Game, number][]> {
  if (!o.max) return [];
  // Started — my first Turn in it, the taker's first move, or over — keeps its place: chain facts only, so every device
  // of mine holding the invite (the self-index) settles alike once it holds the same events.
  const pinned = (g: Game) => Number(!!g.inviterMoved || g.seq > 2 || !!g.terminal);
  const key = (g: Game) => g.acceptKey ?? [Infinity, g.id];
  const all = (await db.all<Game>('games')).filter(g => g.offer === o.id && g.host && !g.declined);
  // (A shown twin goes first among its unstarted twins: it's the one chosen.)
  const rank = (g: Game) => pinned(g) * 2 + Number(!!g.shown && all.some(x => x !== g && sameFriend(x, g)));
  const order = all.sort((a, b) => rank(b) - rank(a) || key(a)[0] - key(b)[0] || (key(a)[1] < key(b)[1] ? -1 : 1));
  const kept = order.slice(0, o.max);
  const out: [Game, number][] = [];
  for (const s of order.slice(o.max)) {
    if (pinned(s)) continue;
    const twin = kept.find(k => sameFriend(k, s));
    // (Twins: the one whose rack this device showed counts as chosen; else the inviter chooses: GameView.)
    if (twin && !pinned(twin) && !twin.shown && !s.shown) continue;
    out.push([s, twin ? RF.Declare.switched : RF.Declare.surplus]);
  }
  return out;
}

/** Signs the plan's declarations, each game re-checked under its lock. Runs under the Offer's lock. */
async function settleTakers(o: Offer, r: RF.Referee) {
  const me = await identity();
  for (const [s, why] of await plan(o)) {
    await navigator.locks.request('game:' + s.id, async () => {
      const g = await db.get<Game>('games', s.id);
      if (!g || g.declined || g.inviterMoved || g.seq > 2 || g.terminal) return;
      let step: RF.Step;
      try { step = RF.declare(r, me, Math.round(now()), g.state, why); }
      catch (e) { await db.log({ game: g.id, ev: 'surplus', msg: String(e).slice(0, 120) }); return; }
      const next = await withState(g, step.state, r, 'me');
      await write(next, [{ ...makeEntry(next, step.event, 'declare'), once: true }], [], [ownEvent(step.event, g.id, 'declare')], { ev: 'queued', kind: 'declare', hash: step.event.id, why: why === RF.Declare.switched ? 'the same friend’s other Accept is kept' : 'beyond max takers' });
    });
    send({ t: 'changed', game: s.id });
    send({ t: 'outbox' });
  }
}

/** Two Accepts under one name (case and spacing aside; the default name never matches): the same friend, twice. */
const sameFriend = (a: Game, b: Game) => { const n = (g: Game) => g.oppName.trim().replace(/\s+/g, ' ').toLowerCase(); return n(a) === n(b) && n(a) !== DEFAULT_NAME.toLowerCase(); };

/** The same friend's other Accepts of this game's Offer, none started: the inviter keeps one (GameView). */
export async function twinsOf(g: Game): Promise<Game[]> {
  if (!g.host || g.seq > 2 || g.terminal || g.declined) return [];
  return (await db.all<Game>('games')).filter(x => x.id !== g.id && x.offer === g.offer && x.host && !x.declined && !x.terminal && x.seq <= 2 && sameFriend(x, g));
}

/** A game fetched whole from its relays — complete answers from relays of 2 operators (sync.ts fetchGame) — and
 *  applied, before signing what decides it (ops.rs Declare: a move of my other device's may have decided it already);
 *  false when they didn't answer. */
export async function fetchedWhole(g: Game): Promise<boolean> {
  const evs = await hooks.fetchGame?.(g);
  if (!evs) return false;
  for (const e of evs.sort((a, b) => a.created_at - b.created_at)) await incoming(e, 'catchup', undefined).catch(() => null);
  await retryPending(g.id).catch(() => {});
  return true;
}

/** Max takers settled for an Offer (a catch-up's end, a game of it started, a game opened): only when it would turn
 *  something away, and only after every game it would decide is fetched from its relays (ops.rs Declare: fetch before
 *  signing; a game started on my other device keeps its place) — complete answers from relays of 2 operators per game,
 *  else nothing is signed this time. Once at a time per invite. */
const settling = new Map<string, Promise<void>>();
export function settleOffer(offerId: string): Promise<void> {
  const running = settling.get(offerId);
  if (running) return running;
  const p = (async () => {
    const o = await db.get<Offer>('offers', offerId);
    if (!o?.state || !(await plan(o)).length || !hooks.fetchGame) return;
    for (const g of (await db.all<Game>('games')).filter(x => x.offer === o.id && x.host && !x.declined)) {
      const evs = await hooks.fetchGame(g);
      if (!evs) return;
      for (const e of evs.sort((a, b) => a.created_at - b.created_at)) await incoming(e, 'catchup', undefined).catch(() => null);
    }
    await navigator.locks.request('offer:' + offerId, async () => settleTakers((await db.get<Offer>('offers', offerId)) ?? o, await refereeFor(o.version)));
  })().finally(() => settling.delete(offerId));
  settling.set(offerId, p);
  return p;
}

/** An own event as committed. */
export const ownEvent = (e: NostrEvent, game: string, kind: OutEntry['kind']): StoredEvent =>
  ({ id: e.id, game, kind, mine: true, ev: JSON.stringify(e), created: e.created_at, at: now() });

/** My own name for this person from another game with them (DESIGN §5: notifications use the receiver's own name). */
export async function knownNick(oppIdentity?: string): Promise<string | undefined> {
  return oppIdentity ? (await db.all<Game>('games')).find(g => g.oppIdentity === oppIdentity && g.nick)?.nick : undefined;
}

/** A game record about to be stored over `cur`: the fields other writers own — timer parks, the reminder mark, my name
 *  for her, time I gave, its luck and re-check, the self-index marks, Forget me's mark, my push topic (a rotation), my
 *  rack order, and the board draft (cleared once my turn ends, the game ends, or 2+ turns jump ahead) — kept as they are now. */
export function keep(cur: Game | undefined, g: Game): Game {
  if (!cur) return g;
  const ix = (cur.ixAt ?? 0) >= (g.ixAt ?? 0) ? { ixAt: cur.ixAt, ixOver: cur.ixOver, ixHad: cur.ixHad, ixList: cur.ixList } : {};
  return { ...g, parks: cur.parks, reminded: cur.reminded ?? g.reminded, nick: cur.nick ?? g.nick, shown: cur.shown || g.shown, luck: cur.luck ?? g.luck, order: cur.order ?? g.order,
    draft: over(g) || (cur.turn === 'me' && g.turn !== 'me') || g.seq >= cur.seq + 2 ? undefined : cur.draft,
    check: cur.check ?? g.check, evDeleted: cur.evDeleted || g.evDeleted, myTopic: cur.myTopic || g.myTopic,
    snoozed: Math.max(cur.snoozed ?? 0, g.snoozed ?? 0) || undefined, ...ix, ixBig: cur.ixBig || g.ixBig,
    endedAt: cur.endedAt ?? g.endedAt ?? (over(g) && !over(cur) ? now() : undefined) };
}

/** The game, its outbox changes, own-event records and the log row in one strict transaction. Fields other writers
 *  own (timer parks, the reminder mark, my name for her, time I gave) are kept as they are now. `known`: own
 *  events she has — their entries leave once on relays, and owe no push meanwhile; `noted`: a kv mark set; `kvDel`: kv
 *  keys deleted with it (a confirmed move's intent, intent.ts); `chat`: a line added to the game's chat; `create`: a new
 *  game. */
async function write(g: Game, out: OutEntry[], drop: string[], own: StoredEvent[], row?: Record<string, unknown>, o: { known?: string[]; noted?: string; create?: boolean; kvDel?: string[]; chat?: { line: ChatLine; muted: boolean; here?: boolean } } = {}) {
  await db.txn(['events', 'games', 'outbox', 'log', 'kv'], async tx => {
    const cur = await tx.get<Game>('games', g.id);
    // A game deleted meanwhile (switching back to another player) stays deleted: only a new game is created here.
    if (!cur && !o.create) return;
    if (o.noted) tx.put('kv', Date.now(), o.noted);
    for (const k of o.kvDel ?? []) tx.del('kv', k);
    if (o.chat) tx.put('kv', appendChat(await tx.get<Chat>('kv', chatKey(g.id)), [o.chat.line], o.chat.muted, o.chat.here), chatKey(g.id));
    tx.put('games', keep(cur, g));
    for (const e of out) tx.put('outbox', e);
    for (const id of drop) tx.del('outbox', id);
    for (const id of o.known ?? []) {
      const e = await tx.get<OutEntry>('outbox', id);
      if (e?.done) tx.del('outbox', id); else if (e && !e.acked) tx.put('outbox', { ...e, acked: true });
    }
    for (const e of own) tx.put('events', e);
    if (row) tx.put('log', { t: Date.now(), game: g.id, ...row });
  }, true);
}

/** Applies this game's waiting events again, oldest first, until a pass applies nothing more (ops.rs Apply's 11/14). */
export async function retryPending(id: string): Promise<void> {
  for (let pass = 0; pass < 10; pass++) {
    const waiting = (await db.get<Game>('games', id))?.pending ?? [];
    if (!waiting.length) return;
    let progress = false;
    const evs = waiting.flatMap(p => { try { return [JSON.parse(p) as NostrEvent]; } catch { return []; } }).sort((a, b) => a.created_at - b.created_at);
    const done: string[] = [];
    for (const e of evs) {
      const r = await incoming(e, 'catchup', undefined).catch(() => null);
      progress ||= r?.r === 'applied';
      if (r?.r === 'applied' || r?.r === 'dup' || r?.r === 'stale') done.push(e.id);
    }
    // (Applied here or already in the state: off the waiting list.)
    if (done.length) await db.update<Game>('games', id, c => c && { ...c, pending: (c.pending ?? []).filter(p => !done.some(d => p.includes(d))) });
    if (!progress) return;
  }
}

/** DESIGN §4 HELD and the re-sync before showing an event refused: the state rebuilt with every event of the game —
 *  both authors, from its start, from every relay (`evs`, with this device's fetch time) — then her events it newly
 *  stored are acked (Rebuild acks nothing), and an event still refused is shown so and skipped from then on. */
export async function rebuildGame(id: string, evs: NostrEvent[], fetchedAt: number): Promise<void> {
  await withGame(id, async g => {
    // (With the word list: a play Check refused stays refused instead of coming back unchecked.)
    const r = await refFor(g, true);
    const me = await identity();
    const t = Math.round(now());
    const before = new Set(RF.view(r, me, t, g.state).moves.map(m => hex(m.id)));
    // Every event, the ones refused for good included (ops.rs Rebuild: one built on a refused event is dropped only
    // when that one is given).
    const res = RF.rebuild(r, me, t, [g.state], evs.map(event => ({ event, received: fetchedAt })));
    r.reset();
    const v = RF.view(r, me, t, res.state);
    let next: Game = { ...g, state: res.state, ...fromView(v), updated: now(), resync: false, pending: [] };
    next.endBy = endByOf(g, next);
    const out: OutEntry[] = [];
    // Her newest move, if only Rebuild brought it: acked like any arrival (her delivered tick, her clock).
    const hers = [...v.moves].reverse().find(m => m.seat !== v.me);
    if (hers && !before.has(hex(hers.id))) {
      try {
        const step = RF.ack(r, me, t, res.state, hers.id, await myAck('catchup', hers.createdAt, t));
        next = { ...next, state: step.state };
        out.push(makeEntry(next, step.event, 'ack'));
      } catch (e) { await db.log({ game: g.id, ev: 'ack', msg: 'after rebuild: ' + String(e).slice(0, 100) }); }
    }
    const fresh = res.refusals.map(x => hex(x.id)).filter(id => !g.refusedIds?.includes(id));
    if (fresh.length) next = { ...next, refused: (g.refused ?? 0) + fresh.length, refusedIds: [...(g.refusedIds ?? []), ...fresh].slice(-20) };
    const settled = await settleOwn(next, r, await leftChain(r, g.state, res.state), res.forks);
    next = settled.g;
    const { drop } = settled;
    const known = await answered(v, g.id);
    return { g: next, out, drop, known, log: { ev: 'rebuild', n: evs.length, refused: res.refusals.map(x => x.status).join() || undefined, rolledBack: drop.length || undefined } };
  }, true);
}

/** An own event's first relay OK starts her clock as I count it (Published, DESIGN §7). */
export async function published(gameId: string, id: string, ms: number): Promise<void> {
  await withGame(gameId, async g => {
    if (!g.state) return null;
    const r = await refFor(g);
    let state: Uint8Array;
    try { state = RF.published(r, g.state, unhex(id), Math.round(ms)); } catch { return null; }
    return { g: await withState(g, state, r) };
  });
}

/** DESIGN §7 timeouts settled by the clock alone: a claim standing against me is conceded once my own receipt-based
 *  deadline has passed — and only right after a completed fetch of the game (Declare's host rule: a concession is final
 *  at its position, so it mustn't cut an in-time move another device of mine already published); my claim goes out
 *  unprompted 7 days past her deadline, or past the time I gave her. */
export async function settleClaims(): Promise<void> {
  for (const g0 of await db.all<Game>('games')) {
    if (g0.kind !== 'friend' || !g0.state || (g0.terminal && !g0.terminal.provisional)) continue;
    const t = now();
    const conceding = !!g0.terminal?.provisional && g0.turn === 'me' && g0.deadline > 0 && t > g0.deadline;
    const claiming = !g0.terminal && g0.turn === 'opp' && g0.deadline > 0 && t > Math.max(g0.deadline, g0.snoozed ?? 0) + 7 * 864e5;
    if (!conceding && !claiming) continue;
    if (conceding && !(await fetchedWhole(g0).catch(() => false)) && await exported()) continue;
    const settled = await withGame(g0.id, async g => {
      const r = await refFor(g);
      let step: RF.Step;
      try { step = RF.declare(r, await identity(), Math.round(now()), g.state, conceding ? RF.Declare.concede : RF.Declare.claim); }
      catch { return null; }
      const next = await withState(g, step.state, r, 'me');
      return { g: next, out: [{ ...makeEntry(next, step.event, 'declare'), once: conceding || undefined }], own: [ownEvent(step.event, g.id, 'declare')], log: { ev: 'queued', kind: 'declare', hash: step.event.id, why: conceding ? 'my own deadline passed under her claim' : 'unprompted: 7 days past her deadline' }, value: next };
    }).catch(() => undefined);
    // (Conceded on a page in view: the end is seen — a later copy of her claim pushed to the closed app tells it no more.)
    if (settled && conceding && (globalThis as { document?: { visibilityState: string } }).document?.visibilityState === 'visible') await db.claim(endClaim(settled));
  }
}

hooks.firstOk = published;
hooks.sendable = async (game, id) => {
  let ok = true;
  await withGame(game, async g => {
    const r = await refFor(g);
    if (!g.state || (await viewOf(g, r)).moves.some(m => hex(m.id) === id)) return null;
    const own = await settleOwn(g, r, [id], []);
    if (!own.drop.includes(id)) return null;
    ok = false;
    return { g: own.g, drop: own.drop, log: { ev: 'withheld', hash: id, why: g.terminal ? 'made offline; the game ended before it' : 'made offline; it left the chain (my other device’s move won)' } };
  });
  return ok;
};
