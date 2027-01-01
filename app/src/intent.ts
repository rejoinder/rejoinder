// The confirmed move (DESIGN §6b): the confirm tap stores the move unsigned before even luck's bit is worked out (up to
// 2 s), so a page swiped away in the wait doesn't lose it. The page holds a Web Lock named for the
// intent from storing it until it has signed; its service worker waits on that lock — released the moment the page dies
// (a swipe, a crash) or finishes — and signs whatever is still there with a plain draw (a page frozen with the lock: after
// INTENT_WAIT). Any later open completes a leftover nobody holds while the game hasn't moved on. Whoever signs does so
// under the game's lock (apply.ts withGame) and deletes the intent in the transaction that commits the move, so the page
// and the worker never both sign.
import * as RF from '../../crates/referee/js/referee.ts';
import * as db from './db';
import { now } from './clock';
import { identity, exported } from './keys';
import { refFor, withGame, withState, ownEvent, fetchedWhole } from './apply';
import { makeEntry } from './outbox';
import { over, type Game } from './model';
import { sleep } from './util';

/** A move confirmed and not yet signed: the game's head it answers, the seq it takes, the move, when (ms). */
export interface Intent { game: string; head: string; seq: number; move: RF.Move; at: number }
export const intentKey = (game: string) => 'intent:' + game;
/** The Web Lock its page holds until it has signed (or given up). */
export const intentLock = (it: Pick<Intent, 'game' | 'at'>) => `intent:${it.game}:${it.at}`;
/** A frozen page keeps its lock: the worker signs after this (the page's own wait ends by 2 s: NetBoard choose). */
export const INTENT_WAIT = 4_000;
/** How long a signer looks for my other device's move first (an identity that can be elsewhere: keys.ts exported). */
const LOOK = 4000;

/** The page's side: the intent stored strictly and handed to the service worker, then `sign` run with the intent's lock
 *  held (so the worker takes over only once it's done, or dead); a failure drops the intent and is rethrown. */
export async function withIntent<T>(g: Pick<Game, 'id' | 'head' | 'seq'>, move: RF.Move, sign: (it: Intent) => Promise<T>): Promise<T> {
  const it: Intent = { game: g.id, head: g.head, seq: g.seq, move, at: Date.now() };
  return navigator.locks.request(intentLock(it), async () => {
    // (Posted before the disk flush, while this lock still holds the worker back: a page closed right after the write
    // commits still wakes it.)
    const msg = { t: 'intent', game: it.game, at: it.at };
    if (navigator.serviceWorker?.controller) navigator.serviceWorker.controller.postMessage(msg);
    else navigator.serviceWorker?.ready.then(r => r.active?.postMessage(msg)).catch(() => {});
    await db.kv.set(intentKey(it.game), it, true);
    try { return await sign(it); }
    catch (e) { await dropIntent(it).catch(() => {}); throw e; }
  });
}

function dropIntent(it: Intent): Promise<void> {
  return db.txn(['kv'], async tx => { if ((await tx.get<Intent>('kv', intentKey(it.game)))?.at === it.at) tx.del('kv', intentKey(it.game)); });
}

/** Whether `it` is still the game's intent (read under the game's lock: the signer's check). */
export const stillIntent = async (it: Intent) => (await db.kv.get<Intent>(intentKey(it.game)))?.at === it.at;

/** The worker's side: once the page's lock is released (or after INTENT_WAIT), what is left is signed. */
export async function awaitIntent(game: string, at: number): Promise<'signed' | 'held' | false> {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([navigator.locks.request(intentLock({ game, at }), { signal: stop.signal }, async () => {}).catch(() => {}), new Promise(r => { timer = setTimeout(r, INTENT_WAIT); })]);
  clearTimeout(timer);
  stop.abort();
  return completeIntent(game, 'worker', at);
}

/** Signs a game's leftover intent with a plain draw (choice 0) — `at`: only that one — while the game is on and its head
 *  is the one the intent answers; else drops it and marks the game `unsent` (GameView says the move wasn't sent), as
 *  for a refusal (8, 9). An identity that can be elsewhere has the game fetched first (≤ LOOK), so my other device's move
 *  at that seq drops this one rather than forking; when that fetch can't be made with the device offline, the move goes
 *  the offline-move way (outbox `offlineAt`: held until the game's next completed catch-up, withheld if my other device's
 *  event at its seq arrives, DESIGN §7b) — 'held' (online with relays out of reach, it goes: its push reaches her). Other
 *  failures leave the intent for a later open. */
export async function completeIntent(game: string, by: 'worker' | 'open', at?: number): Promise<'signed' | 'held' | false> {
  const first = await db.kv.get<Intent>(intentKey(game));
  if (!first || (at !== undefined && first.at !== at)) return false;
  let held = false;
  // (Not for a move confirmed moments ago, its page just gone: a live page doesn't look before signing either.)
  if (await exported() && !(by === 'worker' && Date.now() - first.at < 60e3)) {
    // (Offline already: no fetch to wait for.)
    const g0 = globalThis.navigator?.onLine === false ? undefined : await db.get<Game>('games', game);
    held = !(g0 && await Promise.race([fetchedWhole(g0).catch(() => false), sleep(LOOK).then(() => false)])) && globalThis.navigator?.onLine === false;
  }
  const pre = await db.get<Game>('games', game);
  const needWords = !!pre?.state && !over(pre) && !pre.declined && pre.head === first.head;
  const done = (await withGame<'signed' | 'held' | false>(game, async g => {
    const it = await db.kv.get<Intent>(intentKey(game));
    if (!it || it.at !== first.at) return null;
    const drop = (why: string) => ({ g: { ...g, unsent: { at: now(), seq: g.seq } }, kvDel: [intentKey(game)], log: { ev: 'intent', seq: it.seq, msg: `dropped (${by}): ${why}` }, value: false as const });
    if (!g.state || over(g) || g.declined || g.head !== it.head) return drop('the game moved on');
    const r = await refFor(g, true);
    let step: RF.Step;
    try {
      const me = await identity();
      // (Her plays applied unchecked first, as a page's move does: games.ts play.)
      const checked = g.flags & RF.Flag.unchecked ? RF.check(r, me, g.state).state : g.state;
      step = RF.move(r, me, Math.round(now()), checked, it.move, false, 0).step!;
    } catch (e) {
      if (e instanceof RF.RefereeError && (e.status === 8 || e.status === 9)) return drop('refused ' + e.status);
      throw e;
    }
    const next = await withState({ ...g, rolledBack: undefined, unsent: undefined }, step.state, r, 'me');
    const even = !!g.even;
    return {
      g: next, own: [ownEvent(step.event, g.id, 'move')], kvDel: [intentKey(game)], value: held ? 'held' : 'signed',
      out: [{ ...makeEntry(next, step.event, 'move', { seq: g.seq }), ...(held ? { offlineAt: Date.now() } : {}) }],
      log: { ev: even ? 'steer' : 'intent', seq: g.seq, hash: step.event.id, msg: `${even ? 'plain draw: ' : ''}signed by ${by === 'worker' ? 'the service worker' : 'a later open'} ${Math.round((Date.now() - it.at) / 1000)} s after the confirm${held ? ', held for a catch-up' : ''}` },
    };
  }, needWords)) ?? false;
  if (done) await closeNotifications(game).catch(() => {});
  return done;
}

/** The game's notifications closed: a "your turn" one is stale once my move is in (a page's, the worker's, a later
 *  open's). */
export async function closeNotifications(game: string): Promise<void> {
  const own = (globalThis as { registration?: ServiceWorkerRegistration }).registration;
  for (const r of own ? [own] : await navigator.serviceWorker?.getRegistrations() ?? []) for (const n of await r.getNotifications({ tag: 'g:' + game })) n.close();
}

/** "Your turn" notifications whose game's turn has moved on (another of my devices played; a late copy of an old move)
 *  closed — never any other kind ("ran out of time", a status). */
export async function closeStale(): Promise<void> {
  const own = (globalThis as { registration?: ServiceWorkerRegistration }).registration;
  const shown = (await Promise.all((own ? [own] : await navigator.serviceWorker?.getRegistrations() ?? []).map(r => r.getNotifications()))).flat();
  if (!shown.length) return;
  // (The games read after them: a move is stored before its notification shows.)
  const games = await db.all<Game>('games');
  for (const n of shown) {
    const d = n.data as { game?: string; kind?: string } | null, g = games.find(x => x.id === d?.game);
    if (d?.kind === 'turn' && g?.kind === 'friend' && g.turn !== 'me') n.close();
  }
}

/** A page open: every intent no page holds (its page died before signing, and its worker didn't), completed or dropped. */
export async function completeLeftovers(): Promise<boolean> {
  let any = false;
  for (const k of await db.keys('kv')) {
    if (typeof k !== 'string' || !k.startsWith('intent:')) continue;
    const it = await db.kv.get<Intent>(k);
    if (!it) continue;
    // (A game gone from this device — switching back to another player — takes its intent with it.)
    if (!(await db.get<Game>('games', it.game))) { await db.kv.del(k); continue; }
    // (A failure leaves it for the next open, said in the log.)
    const done = await navigator.locks.request(intentLock(it), { ifAvailable: true }, lock => lock ? completeIntent(it.game, 'open', it.at).catch(e => { db.log({ game: it.game, ev: 'intent', msg: 'not completed: ' + String(e).slice(0, 100) }); return false as const; }) : false as const);
    any ||= !!done;
  }
  return any;
}
