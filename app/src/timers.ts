// The timer (DESIGN §5): one scheduled ntfy message per (game, player), on that player's topic, sequence id the
// referee's game tag ("timer", the player's seat) — both players compute it, so either can re-park either one. ntfy
// replaces a scheduled message by sequence id silently, so nothing is ever deleted. Every re-park is computed here from
// the game's view (the referee's deadline(), DESIGN §7) and compared with what this device last parked, so retries and
// stale triggers resolve themselves:
//   my turn (I have her move)        mine → my reminders (before the limit, then the bank); hers → my deadline (she
//                                    may claim the win)
//   her turn (I moved last)          mine → her deadline as I count it (CLAIMABLE then); hers → a +2 h backstop
//                                    carrying my signed event, once it is on relays, until she acks (only when her
//                                    push service is Chrome's)
// Delays beyond the endpoint's cap (ntfy's 3 days, the Worker's 15: farFor) fire early as a waiting-status notice and are
// re-parked by the next run. No message is parked on an endpoint that is a mailbox only (keys.ts mailboxOnly).
import * as db from './db';
import { now } from './clock';
import { MAX_DELAY, WORKER_MAX_DELAY, WORKER_MAX_BACKSTOP, PUSH, TC, QUIET_HOURS, type Tc, type Ep } from './config';
import * as RF from '../../crates/referee/js/referee.ts';
import { identity, myEndpoints, mailboxOnly } from './keys';
import { refFor } from './apply';
import { PUSH_CAP } from './push';
import { tryOk, type PushState } from './outbox';
import { allow, spent } from './caps';
import { b64url } from './util';
import type { Game } from './model';

/** ntfy's shortest delay. */
const MIN_DELAY = 10e3;
/** A park off by less than this stays (each re-park is a request against ntfy's quota). */
const SLACK = 10 * 60e3;
/** The longest delay a park of `body` at `u` may take (ntfy caps delays at 3 days; the Worker at 15, a backstop at 3 h):
 *  a longer target fires early as a waiting-status notice and is re-parked by the next run. */
const farFor = (u: string, body: string) => (u === PUSH.base && PUSH.worker ? (SLOT.test(body) ? WORKER_MAX_DELAY : WORKER_MAX_BACKSTOP) : MAX_DELAY) - 60e3;
/** A timer message's body when it isn't a backstop (`slot`). */
const SLOT = /^t[A-Za-z0-9_-]{22}$/;
/** A claim notice is parked this far past the deadline it says has passed: the game offers the claim only from the
 *  second after it, and the Worker's alarms may fire half a second early. */
const CLAIM_AFTER = 2000;
export const BACKSTOP = 2 * 3600e3;
/** On ntfy a re-park within ~3 s of the other side's park may duplicate (measured on ntfy.sh, PROBES.md): ≥5 s after it. */
const AFTER_PARK = 5e3;

/** A parked message as this device last parked it, and where (`topic`); `end`/`bank`: the deadline a reminder is about;
 *  `at` moved to when it fired, if earlier (sw.ts: whatever it said, it's gone). */
export interface Park { at: number; target: number; u: string; topic?: string; body: string; parked: number; end?: number; bank?: boolean }

/** The game's pace (from its Offer). */
export async function timeControl(g?: Pick<Game, 'tc'>): Promise<Tc> {
  if (import.meta.env.DEV) {
    const o = await db.kv.get<[number, number]>('dev:tc');
    if (o) return { limit: o[0], bank: o[1] };
  }
  return g?.tc ?? TC;
}

/** The reminder lead before a boundary: min(12 h, a quarter of its span). */
const lead = (span: number) => Math.min(12 * 3600e3, span / 4);

/** The player's quiet hours ([from, to) local hours; null: none; DESIGN §5 default: their night). */
export async function quietHours(): Promise<[number, number] | null> {
  const q = await db.kv.get<[number, number] | null>('quietHours');
  return q === undefined ? QUIET_HOURS : q;
}

export function inQuiet(at: number, q: [number, number] | null): boolean {
  if (!q || q[0] === q[1]) return false;
  const h = new Date(at).getHours();
  return q[0] > q[1] ? h >= q[0] || h < q[1] : h >= q[0] && h < q[1];
}

/** A reminder due in quiet hours comes a quarter hour before they begin instead (DESIGN §5) — unless that is already
 *  past (a move that came in during them): then at its own time, silently. */
function beforeQuiet(at: number, q: [number, number] | null, t = now()): number {
  if (!inQuiet(at, q)) return at;
  const start = new Date(at);
  start.setHours(q![0], 0, 0, 0);
  if (start.getTime() > at) start.setDate(start.getDate() - 1);
  const early = start.getTime() - 15 * 60e3;
  return early > t ? early : at;
}

/** My turn's next reminder: before the per-move limit runs out, then before the bank does (from the referee's
 *  deadline and my bank left); moved earlier out of quiet hours. */
export function reminder(g: Game, tc: Tc, q: [number, number] | null = null, t = now()): { at: number; end: number; bank: boolean } | null {
  if (g.kind !== 'friend' || g.declined || g.turn !== 'me' || !g.deadline || !tc.limit) return null;
  const bank = Math.max(0, g.banks?.[0] ?? 0);
  const bankEnd = g.deadline, limitEnd = bankEnd - bank;
  const given = (g.given ?? 0) > bankEnd ? g.given! : 0;
  // A reminder that shown (or fired) for a deadline isn't repeated: the next boundary's is scheduled.
  for (const [end, span, isBank] of [[limitEnd, tc.limit, false], [bankEnd, bank, true], [given, 2 * 864e5, false]] as const) {
    if (end <= (g.reminded ?? 0) || (isBank && span <= 0)) continue;
    const at = beforeQuiet(end - lead(span), q, t);
    if (at > t - SLACK) return { at, end, bank: isBank };
  }
  return null;
}

export const oppDeadline = (g: Pick<Game, 'turn' | 'deadline'>) => g.turn === 'opp' && g.deadline ? g.deadline : null;

/** `cancel`: a finished game's message, taken back (the Worker's silent cancel) or fired at once (ntfy has none). */
interface Want { target: number; body: string; end?: number; bank?: boolean; cancel?: true }

/** What her Accept says of her device is from before she answered the notification prompt: until an ack of hers says, it may
 *  show pushes (the Worker sends a backstop to Chrome's push service only: worker/src/hub.ts alarm). (Not an inviter's: hers
 *  come to the invite's link topic until then, where no re-park of hers would replace a message of mine.) */
const unheard = (g: Game) => PUSH.worker && g.host && !g.oppHeard && g.oppEps?.[0]?.[0] === PUSH.base;

/** What this device wants parked for `g`. The +2 h backstop of her message is parked by the mover once the move is on
 *  relays (DESIGN §5: off the move's critical path) and retried while she hasn't acked it — the receiver re-parks that
 *  slot ≥5 s after the move arrives, and once her ack is here she has, so the mover never writes over her re-park. */
async function wanted(g: Game, tc: Tc): Promise<{ me?: Want; opp?: Want }> {
  // A finished (or turned-away) game's parked message on my topic goes: days later it would say the result again — on iOS
  // as a new notification. At the Worker it is taken back without a push; ntfy has no such cancel (a DELETE pushes too),
  // so there it fires at once, beside the end (ntfy replaces a parked message by its sequence id). Mine on her topic (the
  // backstop, her deadline) is taken back too at the Worker, silently — her device may never have parked that slot to
  // take it back itself; on ntfy it's left to her device's re-park (two publishes of one sequence id close together may
  // both arrive, PROBES.md).
  if (g.kind === 'friend' && g.terminal && !g.terminal.provisional) {
    const t = now(), p = g.parks?.me, po = g.parks?.opp;
    return {
      me: p && p.at > t ? { target: t, end: p.end, bank: p.bank, body: p.body, cancel: true } : undefined,
      opp: po && po.at > t && po.u === PUSH.base && PUSH.worker ? { target: t, body: po.body, cancel: true } : undefined,
    };
  }
  if (g.kind !== 'friend' || !g.state || g.declined || (g.terminal && !g.terminal.provisional)) return {};
  if (g.turn === 'me' && g.deadline) {
    const r = reminder(g, tc, await quietHours());
    // (Her slot only before my deadline: past it, she claims or gives time — her own park, which mine mustn't replace.)
    return { me: r ? { target: r.at, end: r.end, bank: r.bank, body: await slot(g, 'me') } : undefined, opp: g.deadline > now() ? { target: g.deadline + CLAIM_AFTER, body: await slot(g, 'opp') } : undefined };
  }
  if (g.turn === 'opp') {
    // Nothing of mine before the move is known on a relay (the referee gives no deadline then: DESIGN §7), nor once
    // my claim is in; while time I gave her runs, at its end.
    const me = g.deadline && !g.terminal ? { target: Math.max(g.deadline, g.snoozed ?? 0) + CLAIM_AFTER, body: await slot(g, 'me') } : undefined;
    // The backstop only for Chrome's push service (DESIGN §5; elsewhere a re-push only duplicates), only after the move
    // is published (on relays, or in her mailbox at the Worker), and only until she acks it.
    // (Never for a move withheld here: it mustn't reach her.)
    if (g.acked || !(g.oppFcm || unheard(g)) || g.withheld?.id === g.head) return { me };
    const ob = await db.get<{ done?: number; worker?: string }>('outbox', g.head);
    if (ob && !ob.done && !ob.worker) return { me };
    const own = await db.get<{ ev: string; ack?: unknown; push?: PushState }>('events', g.head);
    if (!own || own.ack) return { me };
    // Over the push cap: a stub that makes her handler catch up (one publish over ~4 KB deletes her registration). (From
    // when it went out — on relays, or pushed: a move signed offline hours before would otherwise fire it at once.)
    const out = Math.max(g.headAt * 1000, ob?.done ?? 0, ...(own.push?.tries ?? []).filter(tryOk).map(x => x.at));
    return { me, opp: { target: out + BACKSTOP, body: own.ev.length > PUSH_CAP ? 'id:' + g.head : own.ev } };
  }
  return {};
}

const fit = (target: number, t: number, far: number) => Math.min(Math.max(target, t + MIN_DELAY), t + far);

/** Whether this device's last park of a message already covers `want`. */
function covered(prev: Park | undefined, want: Want, at: number, t: number, far: number): boolean {
  // (My reminder and her deadline share a body, my slot id: what the message is about tells them apart.)
  if (!prev || prev.body !== want.body || prev.end !== want.end || !!prev.bank !== !!want.bank) return false;
  // A claim notice (no `end`) must fire once the claim is there: parked again where it went out — or would go out — a
  // minute or more before its time (her ack moved the deadline on; a capped delay, an early alarm).
  if (want.end === undefined && want.target > t && at < t + far && (prev.at <= t || prev.at < at - 60e3)) return false;
  if (Math.abs(prev.at - at) < SLACK) return true;
  // Capped at 3 days: re-parked at most daily; fired with nothing later to park: done.
  return (at === t + far && prev.at > t + far - 864e5) || (prev.at < t && want.target <= t);
}

/** A pass skipped as another of this worker's held the lock (pushes overlap: sw.ts handlePush): the one holding it may have
 *  read the games before the move the skipped one was for, so it makes another. */
let skipped = false;

/** Parks every message whose wanted state differs from this device's last park of it. `ifAvailable`: skip if another
 *  context is parking (service-worker runs — never block a run behind a page suspended mid-request); `wait: false`: a
 *  re-park not yet due is left for a later pass (the worker's first pass after an apply: its catch-up mustn't wait ~5 s
 *  behind it — the run's last pass waits). */
export async function parkAll(o: { ifAvailable?: boolean; wait?: boolean } = {}): Promise<void> {
  // A message not yet due for its re-park (≤5 s after the move arrived) waits — inside the caller's event in a service
  // worker (a setTimeout there may never fire once the event ends: iOS, Doze), a timer in a page.
  let later = 0;
  await navigator.locks.request('timers', { ifAvailable: !!o.ifAvailable }, async lock => {
    if (!lock) { skipped = true; return; }
    skipped = false;
    for (const g of await db.all<Game>('games')) try {
      const w = await wanted(g, await timeControl(g));
      for (const who of ['me', 'opp'] as const) {
        const want = w[who];
        if (!want) continue;
        // The player's own advertised endpoints, in order (DESIGN §5: the first, deterministic; the next only on error) —
        // none that is a mailbox only (an alarm there reaches no device of this one), except to take a finished game's
        // message back (my other devices share the topic).
        const eps = who === 'me' ? (g.myTopic && (want.cancel || !(await mailboxOnly())) ? await myEndpoints() : []) : want.cancel || !g.oppNoPush || unheard(g) ? g.oppEps ?? [] : [];
        const prev = g.parks?.[who];
        // Where the message lives: its park's endpoint (a record without its topic: the topic its host has now).
        const was: Ep | undefined = prev ? (prev.topic ? [prev.u, prev.topic] : eps.find(e => e[0] === prev.u)) : undefined;
        // A finished game's message is taken back where it lives, whatever is advertised now: at the Worker by its silent
        // cancel (never `cancel` posted to an ntfy host, where it would be a message), on ntfy fired at once there.
        const atWorker = !!want.cancel && !!was && was[0] === PUSH.base && PUSH.worker;
        if (!eps.length && !(want.cancel && was)) continue;
        // The receiver re-parks ≥5 s after the move arrived: the mover parks its +2 h backstop under this same sequence id
        // right after the publish, and whichever park comes last stands — at the Worker too (on ntfy, besides, a re-park
        // within ~3 s of a park may duplicate, PROBES.md).
        // (Never slept out inside the lock: the game is skipped and parked by a pass scheduled for then.)
        const wait = g.turn === 'me' && g.arrivedAt ? g.arrivedAt + AFTER_PARK - now() : 0;
        if (wait > 0) { later = Math.max(later, wait); continue; }
        // A message lives on one endpoint: re-parking elsewhere would leave the first copy to fire.
        const order = prev ? eps.filter(e => e[0] === prev.u) : eps;
        const tries: Ep[] = want.cancel && was ? [was] : order.length ? order : eps.slice(0, 1);
        const t = now(), far = farFor(tries[0][0], want.body);
        const at = fit(want.target, t, far);
        // (Covered where it lives: a topic rotated since — mine, or hers by an ack — or another host for it (a player
        // between a fork and the official build) has it parked again there.)
        const same = !was || (was[0] === tries[0][0] && was[1] === tries[0][1]);
        if (!atWorker && covered(prev, want, at, t, far) && same) continue;
        // A park that failed waits (doubling, up to 30 min) instead of retrying on every change of state.
        const backKey = `parkBack:${g.id}:${who}`;
        const back = await db.kv.get<{ until: number; n: number }>(backKey);
        if (back && back.until > t) continue;
        const seq = await slot(g, who);
        if (atWorker) {
          const [u, topic] = was!, status = await cancel(u, topic, seq);
          if (status >= 200 && status < 300) { if (back) await db.del('kv', backKey); await db.update<Game>('games', g.id, c => c && { ...c, parks: { ...c.parks, [who]: undefined } }); }
          else await db.kv.set(backKey, { until: now() + Math.min(30 * 60e3, 15e3 * 2 ** (back?.n ?? 0)), n: (back?.n ?? 0) + 1 });
          await db.log({ game: g.id, ev: 'timer', kind: who === 'me' ? 'mine' : 'theirs', to: new URL(u).host, status, msg: 'taken back: the game is over' });
          continue;
        }
        // (Moving: the old copy taken back at the Worker; on ntfy it fires as parked, and the worker that gets it says what
        // is true then.)
        const moved = !same && was![0] === PUSH.base && PUSH.worker ? await cancel(was![0], was![1], seq) : undefined;
        let status = 0, used = tries[0];
        for (const ep of tries) {
          used = ep;
          status = await schedule(ep[0], ep[1], seq, at - t, want.body);
          if (status >= 200 && status < 300) break;
          if (prev) break;
        }
        if (status >= 200 && status < 300) { if (back) await db.del('kv', backKey); }
        else await db.kv.set(backKey, { until: now() + Math.min(30 * 60e3, 15e3 * 2 ** (back?.n ?? 0)), n: (back?.n ?? 0) + 1 });
        if (status >= 200 && status < 300) {
          const park: Park = { at, target: want.target, u: used[0], topic: used[1], body: want.body, parked: now(), end: want.end, bank: want.bank };
          await db.update<Game>('games', g.id, c => c && { ...c, parks: { ...c.parks, [who]: park } });
        }
        await db.log({ game: g.id, ev: 'timer', kind: who === 'me' ? 'mine' : 'theirs', to: new URL(used[0]).host, status, msg: `for ${new Date(at).toISOString()}${SLOT.test(want.body) ? '' : ' (backstop)'}${moved === undefined ? '' : `, its old copy taken back (${moved})`}` });
      }
    } catch { /* (A game this build can't read — a later protocol version's, after a rollback: the others keep their messages.) */ }
    if (skipped) later ||= 1;
  });
  if (later > 0 && o.wait !== false) {
    if (!('document' in globalThis)) { await new Promise(r => setTimeout(r, later + 50)); await parkAll(o); }
    else setTimeout(() => parkAll().catch(() => {}), later + 50);
  }
}

/** The sequence id of a player's message in game `g`: the referee's game tag ("timer", the player's seat), which both
 *  players compute and nobody else — either can re-park either message. */
export async function slot(g: Pick<Game, 'version' | 'lexicon' | 'state' | 'host'>, who: 'me' | 'opp'): Promise<string> {
  const seat = (who === 'me') === g.host ? 0 : 1;
  return 't' + b64url(RF.gameTag(await refFor(g), await identity(), g.state, 'timer', Uint8Array.of(seat))).slice(0, 22);
}

/** text/plain POST with the delay and sequence id in the URL: CORS-simple (no preflight); within the endpoint's cap
 *  (farFor). */
export const scheduleUrl = (u: string, topic: string, seq: string, delayMs: number) =>
  `${u}/${topic}/${seq}?delay=${Math.ceil(Math.max(MIN_DELAY, delayMs) / 1000)}s`;

/** The Worker's silent cancel of a parked message (a text/plain POST of `cancel`: CORS-simple, no push). */
async function cancel(u: string, topic: string, seq: string): Promise<number> {
  if (!(await allow('sched', u))) return 0;
  try {
    const s = (await fetch(`${u}/${topic}/${seq}`, { method: 'POST', body: 'cancel', cache: 'no-store', signal: AbortSignal.timeout(10_000) })).status;
    await spent('sched', u);
    return s;
  } catch { return 0; }
}

async function schedule(u: string, topic: string, seq: string, delayMs: number, body: string): Promise<number> {
  if (!(await allow('sched', u))) return 0;
  try {
    const s = (await fetch(scheduleUrl(u, topic, seq, delayMs), { method: 'POST', body, cache: 'no-store', signal: AbortSignal.timeout(10_000) })).status;
    await spent('sched', u);
    return s;
  } catch { return 0; }
}
