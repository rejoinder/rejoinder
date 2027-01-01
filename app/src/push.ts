// Push decisions are the service worker's alone (DESIGN §5). Each own event is pushed to the recipient's advertised
// endpoints in order — the next only when one fails — the signed event as is, once, as soon as it is committed (an ack
// that comes first makes it unneeded). A failed round is retried on a later run (worker wake-ups, pages' nudges), spaced
// by due()'s backoff — no timer of its own; none while a visible page is offline (the `online` event's or sync's run sends them). To a standalone-iOS
// opponent a try whose answer was lost isn't retried (no push owed any more): iOS doesn't replace same-tag notifications
// (WebKit 258922), so at most one push per event reaches a web.push.apple.com endpoint; relays cover the rest. (ntfy
// builds the web-push payloads, not declarative ones: DESIGN §4's `"mutable": true` is the Worker's to set.)
import * as db from './db';
import { now } from './clock';
import { exported } from './keys';
import { pushOwed, pushedOk, tryOk, workerStored, hooks, type OutEntry, type PushState, type PushTry } from './outbox';
import { allow, spent } from './caps';
import { PUSH } from './config';
import { offline } from './util';
import type { Game } from './model';

/** One publish over ~3,993 B to any topic deletes the recipient's whole ntfy registration (PROBES.md 2026-10-25): stay
 *  far below — larger events go as a stub that makes her handler catch up. */
export const PUSH_CAP = 2048;
/** When a failed round may be tried again, by the last answer: offline soon (a run is triggered on reconnect), a 5xx
 *  or a stale claim after a minute, a 429 after five (ntfy bans IPs that keep failing). */
const RETRY = { offline: 5e3, claim: 60e3, error: 60e3, limited: 300e3 };

const last = (p?: PushState): PushTry | undefined => p?.tries?.[p.tries.length - 1];

/** Whether a round may start now. `reconnected`: network just returned, so unanswered tries skip backoff. */
function due(p: PushState | undefined, t: number, reconnected = false): boolean {
  if (pushedOk(p)) return false;
  if (p?.claim && t - p.claim < RETRY.claim) return false;
  const x = last(p);
  if (!x) return true;
  if (reconnected && x.status === 0) return true;
  // No answer (or none sent: this device's own cap): 5 s, doubling per such try up to 5 min.
  const unanswered = (y: PushTry) => y.status <= 0;
  const zeros = (p?.tries ?? []).slice().reverse().findIndex(y => !unanswered(y));
  const n = zeros < 0 ? p!.tries!.length : zeros;
  const wait = unanswered(x) ? Math.min(300e3, RETRY.offline * 2 ** Math.max(0, n - 1)) : x.status === 429 ? RETRY.limited : RETRY.error;
  return t - x.at > wait;
}

/** Whether a push is owed and may be tried now (the page nudges the worker with {flush} then; not while offline). */
export const pushDue = (e: OutEntry, t = now()) => pushOwed(e) && due(e.push, t) && !offline();

/** Pushes what is owed: every owed event. */
export async function pushAll(reconnected = false): Promise<void> {
  if (offline()) return;
  // An own event queued before the opponent named endpoints gets them once she has.
  for (const e of await db.all<OutEntry>('outbox')) {
    if (e.push?.skip !== 'no endpoint') continue;
    const g = await db.get<Game>('games', e.game);
    if (g?.oppEps?.length) await db.update<OutEntry>('outbox', e.id, c => c && c.push?.skip === 'no endpoint' ? { ...c, eps: g.oppEps, push: {} } : undefined);
  }
  // (A move made offline waits for its game's catch-up as its relay publish does: a push would put it on her relays —
  // her service worker republishes pushed events — before it can be withheld. Only where my other device may have moved:
  // outbox.ts flush.)
  const due = [];
  const elsewhere = await exported();
  for (const e of (await db.all<OutEntry>('outbox')).filter(pushOwed)) {
    if (elsewhere && e.offlineAt && !e.worker && !Object.values(e.relays).some(r => r.ok)) {
      if (((await db.kv.get<number>('fetched:' + e.game)) ?? 0) <= e.offlineAt) continue;
      // (Nor once it has left the canonical chain by any path — outbox.ts flush's check, which may run beside this one.)
      if (e.kind === 'move' && hooks.sendable && !(await hooks.sendable(e.game, e.id).catch(() => false))) continue;
    }
    due.push(e);
  }
  await Promise.all(due.map(e => pushOne(e, reconnected)));
}

async function pushOne(e: OutEntry, reconnected = false) {
  const body = e.ev.length > PUSH_CAP ? 'id:' + e.id : e.ev;
  const ios = !!(await db.get<Game>('games', e.game))?.oppIos;
  // Claimed atomically, so two runs (two tabs' flushes, a sync) never both send.
  const t = now();
  let mine = false;
  const cur = await db.update<OutEntry>('outbox', e.id, c => {
    // (Each attempt from scratch: a lost connection's retry runs this again, maybe after another run claimed it.)
    mine = false;
    if (!c || !pushOwed(c) || !due(c.push, t, reconnected)) return undefined;
    mine = true;
    return { ...c, push: { ...c.push, claim: t } };
  });
  if (!mine || !cur) return;
  let refusals = 0;
  // Her endpoints as the game knows them now (a later ack may have changed them since the entry was made).
  const eps = (await db.get<Game>('games', e.game))?.oppEps ?? cur.eps ?? [];
  for (const [u, topic] of eps) {
    const { status, stored } = await post(u, topic, body);
    const ok = tryOk({ u, at: 0, status });
    if (status >= 400 && status < 500 && status !== 429) refusals++;
    // (No answer from a standalone iOS install's endpoint: it may have shown — no push owed any more, nor the next
    // endpoint tried. Except a chain event at the Worker, which stores it and pushes an event it holds to no Apple
    // endpoint twice: there it is tried again.)
    const once = ios && status === 0 && globalThis.navigator?.onLine !== false && (e.kind === 'note' || body !== e.ev || !(PUSH.worker && u === PUSH.base));
    await setPush(e.id, p => ({ ...p, tries: [...(p.tries ?? []).slice(-11), { u, at: now(), status }], ...(once ? { skip: 'no answer: an iOS install is pushed once' } : {}) }));
    await db.log({ game: e.game, ev: 'push', kind: e.kind, hash: e.id, to: new URL(u).host, status, ms: Math.round(now() - e.created), why: stored ? 'stored in her mailbox' : undefined });
    if (stored) await workerStored(e.id, new URL(u).host);
    if (ok || once || status < 0) break;
  }
  // Every endpoint refused (4xx other than 429): no push is owed any more (never retried into a ban).
  await setPush(e.id, p => ({ ...p, claim: undefined, ...(!pushedOk(p) && eps.length > 0 && refusals === eps.length ? { skip: 'refused' } : {}) }));
}

async function setPush(id: string, fn: (p: PushState) => PushState) {
  await db.update<OutEntry>('outbox', id, cur => cur && { ...cur, push: fn(cur.push ?? {}) });
  // The entry may already have left (acked visibly meanwhile): its event record keeps the outcome.
  await db.update<{ push?: PushState; mine?: boolean }>('events', id, ev => ev?.mine ? { ...ev, push: fn(ev.push ?? {}) } : undefined);
}

/** text/plain without custom headers: a CORS-simple request, no preflight. `stored`: the Worker answered {stored: true} —
 *  it keeps the event in her topic's mailbox (ntfy's answer has no such field). Status 0: no answer; -1: not sent (this
 *  device's own cap). */
async function post(base: string, topic: string, body: string): Promise<{ status: number; stored: boolean }> {
  if (!(await allow('push', base))) return { status: -1, stored: false };
  try {
    const r = await fetch(base + '/' + topic, { method: 'POST', body, signal: AbortSignal.timeout(10_000) });
    await spent('push', base);
    const stored = r.ok && (await r.json().catch(() => null))?.stored === true;
    return { status: r.status, stored };
  } catch { return { status: 0, stored: false }; }
}
