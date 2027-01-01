// ntfy Web Push registration (DESIGN §5): one per device — subscribe with the instance's VAPID key, then POST {endpoint,
// auth, p256dh, topics} to {base}/v1/webpush: this player's topic, and the link topic while an invite is open.
// Triggers: page open, a grant, every push handler run, pushsubscriptionchange, a topic rotation; unforced ones renew an
// unchanged registration only after 6 h (budget kept for recovery). At the Worker (DESIGN §4) the registration also names
// the player's read key (keys.ts mailKey: the same on every device of the player), which the Worker binds to each topic
// on first use, so only this player reads the topic's mailbox (sync.ts readMailbox); a device without notifications
// binds its topics alone (registerMailbox).
import * as db from './db';
import { send } from './bus';
import { now } from './clock';
import { PUSH, noPushHere } from './config';
import { myTopic, mailKey, noSubscription } from './keys';
import { allow, spent } from './caps';
import { b64url, unb64url, sleep } from './util';

/** A registration's last try; `fails`: the browser's refusals of a subscription in a row; `wait`: how long a 429 or a
 *  5xx asked to be left alone (ms); `retry`: a later try of the same subscription that got no answer, a 429 or a 5xx and
 *  left this confirmed registration standing — when, what it asked for, its answer, how long it waits (ms). */
export interface RegState { at: number; ok: boolean; status: number; endpoint: string; topics: string[]; key?: string; error?: string; fails?: number; wait?: number;
  retry?: { at: number; key: string; status: number; error?: string; wait: number } }
interface SubJson { endpoint: string; auth: string; p256dh: string }

/** An unchanged registration is renewed after this (a forced one — page load, recovery — after a minute). */
const RECENT = 6 * 3600e3;

type OfferRow = { id: string; expires: number; max?: number; imported?: boolean; link?: [string, string]; superseded?: boolean };
type GameRow = { offer: string; state?: unknown; declined?: boolean; oppHeard?: boolean; terminal?: { provisional: boolean } };

/** My invites still to hear from a taker, listened for a week past expiry (`grace`; an Accept signed in time may be
 *  published late): not one whose takers are all in — as many as it allows, each of whom has my endpoints by now (her ack
 *  of an event of mine came: my acks name them) or whose game is over: a starting taker's first pushes still come by the
 *  link topic until then — nor a rematch invite of mine crossed by hers, which was taken. */
async function awaited(grace: number): Promise<OfferRow[]> {
  const games = await db.all<GameRow>('games');
  const used = (o: OfferRow) => {
    const mine = games.filter(g => g.offer === o.id && !g.declined);
    return !!o.max && mine.length >= o.max && mine.every(g => g.oppHeard || (g.terminal && !g.terminal.provisional));
  };
  return (await db.all<OfferRow>('offers')).filter(o => o.expires + grace > now() && !used(o) && !o.superseded);
}

/** The topics the registration listens on (the same on every device of mine), with rotated ones for their week. */
export async function topics(): Promise<string[]> {
  const old = ((await db.kv.get<{ t: string; until: number }[]>('oldTopics')) ?? []).filter(x => x.until > Date.now()).map(x => x.t);
  const player = [await myTopic('topic'), ...old.filter(t => t.startsWith('rj'))];
  const link = [await myTopic('link'), ...old.filter(t => t.startsWith('rl'))];
  // The link topic only while an invite awaits a taker (one oversized publish to it deletes the registration it shares
  // — on iOS the only one).
  const offers = await awaited(7 * 864e5);
  // (An invite held from my other device names that device's link topic: the taker's first pushes go there.)
  const held = offers.filter(o => o.imported && o.link?.[1]).map(o => o.link![1]);
  // (None another key holds at the Worker — it answers a request naming one 403, binding only the rest — and at most
  // the 16 it takes, mine first.)
  const taken = new Set(PUSH.worker ? (await db.kv.get<string[]>(WORKER_TAKEN)) ?? [] : []);
  return (offers.length ? [...new Set([...player, ...link, ...held])] : player).filter(t => !taken.has(t)).slice(0, 16);
}

/** Topics the Worker said another key holds (a 403's `conflicts`): left out of every request to it. */
export const WORKER_TAKEN = 'workerTaken';
/** Set once Forget me deleted this player's rows at the Worker (selfindex.ts forgetAtWorker): nothing is registered
 *  there again until a game is under way or an invite awaits a taker. */
export const WORKER_FORGOT = 'workerForgot';

/** A game under way, or an invite awaiting a taker. */
export async function underWay(): Promise<boolean> {
  return (await db.all<GameRow>('games')).some(g => g.state && !g.declined && !(g.terminal && !g.terminal.provisional)) || (await awaited(0)).length > 0;
}

/** The Worker's read key for this player's topics (none on ntfy, nor before a player exists). */
async function readKey(): Promise<string | undefined> {
  return PUSH.worker && await db.kv.get<string>('identity') ? (await mailKey()).pk : undefined;
}

/** Topics the Worker took with this player's read key (Forget me names them: selfindex.ts). */
export const WORKER_TOPICS = 'workerTopics';

/** `sub`: the push subscription (null: the Worker's mailbox binding alone, kept apart in kv `mailReg`). `again`: the
 *  retry after a 403 (below); `fresh`: whatever was registered before (a read the Worker refused: sync.ts). */
async function post(sub: SubJson | null, force: boolean, again = false, fresh = false): Promise<RegState> {
  const t = await topics();
  const inst = PUSH;
  const rk = await readKey();
  const slot = sub ? 'reg' : 'mailReg';
  const keyOf = (ts: string[]) => inst.base + '|' + (sub?.endpoint ?? '-') + '|' + [...ts].sort().join(',') + '|' + (rk ?? '');
  const key = keyOf(t);
  // (After Forget me: nothing at the Worker again until there is something to be told of.)
  if (inst.worker && await db.kv.get(WORKER_FORGOT)) {
    if (!(await underWay())) return { at: Date.now(), ok: false, status: 0, endpoint: '', topics: t, key, error: 'forgotten' };
    await db.kv.del(WORKER_FORGOT);
  }
  if (!t.length) return { at: Date.now(), ok: false, status: 0, endpoint: '', topics: t, key, error: 'no topic' };
  const prev = fresh ? undefined : await db.kv.get<RegState>(slot);
  // An open forces it (ntfy may have dropped every topic of this browser after one failed push, PROBES.md), but an
  // unchanged list not more than once in 20 minutes — a tab-switching user mustn't spend the day's budget that changes
  // need (a new invite's topic, a rotation, a new endpoint), which count against their own cap. The Worker drops a
  // subscription only when its push service says it's gone (DESIGN §4), so there an unchanged one is renewed daily. (At
  // the Worker a wanted topic this device hasn't seen bound — its rows deleted since, by a Forget me's retry or my other
  // device's — is a change too: no registration claims it unseen.)
  const bound = rk ? new Set(await db.kv.get<string[]>(WORKER_TOPICS) ?? []) : undefined;
  const changed = !prev?.ok || prev.key !== key || !!bound && t.some(x => !bound.has(x));
  if (!changed && Date.now() - prev!.at < (force ? (inst.worker ? 864e5 : 20 * 60e3) : inst.worker ? 3 * 864e5 : RECENT)) return prev!;
  // (A try that failed in passing while the registration stood waits too: below.)
  if (prev?.retry?.key === key && Date.now() - prev.retry.at < prev.retry.wait) return prev;
  // An error answer waits unless the list changed, forced or not (ntfy bans IPs that keep making failing requests): a
  // refusal an hour; a 429 or a 5xx — the Worker's daily budget, a deploy — what its Retry-After says, within a minute and
  // an hour (5 minutes without one).
  if (prev && !prev.ok && prev.status >= 400 && prev.key === key && Date.now() - prev.at < (prev.status === 429 || prev.status >= 500 ? prev.wait ?? 300e3 : 3600e3)) return prev;
  const host = sub ? new URL(sub.endpoint).host : '';
  const cap = changed ? 'register' : 'renew';
  if (!(await allow(cap, inst.base))) return prev ?? { at: Date.now(), ok: false, status: 0, endpoint: host, topics: t, key, error: 'own cap reached' };
  let st: RegState;
  try {
    const r = await fetch(inst.base + '/v1/webpush', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...(sub ?? {}), topics: t, ...(rk ? { readKey: rk } : {}) }), signal: AbortSignal.timeout(15_000) });
    await spent(cap, inst.base);
    const after = Number(r.headers.get('Retry-After'));
    st = { at: Date.now(), ok: r.ok, status: r.status, endpoint: host, topics: t, key, error: r.ok ? undefined : (await r.text()).slice(0, 2000),
      wait: after > 0 ? Math.min(3600e3, Math.max(60e3, after * 1000)) : undefined };
  } catch (e) { st = { at: Date.now(), ok: false, status: 0, endpoint: host, topics: t, key, error: String(e).slice(0, 200) }; }
  // 403: topics of the list were taken by another key first (its `conflicts`) — a link topic, in plain sight in every
  // invite, is the one that can be. The Worker bound the rest and kept the subscription on them (hub.ts register): a
  // registration, less those — so a passing failure of the retry below leaves it standing.
  let taken: string[] = [];
  if (st.status === 403 && rk) {
    let conflicts: unknown;
    try { conflicts = JSON.parse(st.error ?? '').conflicts; } catch { /* not the Worker's JSON */ }
    taken = (Array.isArray(conflicts) ? conflicts : []).filter((x): x is string => typeof x === 'string' && t.includes(x));
    const rest = t.filter(x => !taken.includes(x));
    if (taken.length && rest.length) st = { ...st, ok: true, topics: rest, key: keyOf(rest), error: `${taken.length} topic(s) another key holds left out` };
  }
  // A passing failure — no answer, a 429 or a 5xx (the Worker's daily budget, a deploy) — for the subscription the service
  // confirmed within the month (a renewal, a new topic) leaves that registration standing: pushes on its topics still
  // come (the Worker drops one only when its push service says it's gone, DESIGN §4; ntfy after a failed push), so this
  // device doesn't read as a mailbox only, nor as unconfirmed. Tried again after a minute, or what the answer asked.
  const subOf = (k?: string) => k?.split('|').filter((_, i) => i !== 2).join('|');
  if (!st.ok && (st.status === 0 || st.status === 429 || st.status >= 500) && prev?.ok && subOf(prev.key) === subOf(key) && Date.now() - prev.at < 30 * 864e5) {
    const kept: RegState = { ...prev, retry: { at: st.at, key, status: st.status, error: st.error, wait: st.wait ?? (st.status ? 300e3 : 60e3) } };
    await db.kv.set(slot, kept);
    await db.log({ ev: 'register', status: st.status, n: t.length, msg: `${st.error?.slice(0, 160) ?? 'failed'}; the registration before stands` });
    return kept;
  }
  await db.kv.set(slot, st);
  // (The push subscription's registration binds the topics itself: a mailbox binding made before is history.)
  if (sub && st.ok) await db.kv.del('mailReg');
  if (st.ok && rk) await db.kv.update<string[]>(WORKER_TOPICS, v => [...new Set([...(v ?? []), ...st.topics])]);
  await db.log({ ev: 'register', status: st.status, n: t.length, msg: st.error?.slice(0, 200) ?? (sub ? undefined : 'mailbox only') });
  // The taken topics are left out from now on, my current link topic moves on (invites name the new one; relays still
  // carry what the taken one would have), and the registration is made again, once.
  if (taken.length) {
    await db.kv.update<string[]>(WORKER_TAKEN, v => [...new Set([...(v ?? []), ...taken])].slice(-64));
    if (taken.includes(await myTopic('link'))) {
      await db.kv.update<number>('linkN', v => (v ?? 0) + 1);
      await db.log({ ev: 'topic rotated', kind: 'link', msg: 'taken at the Worker by another key' });
    }
    // (My player topic too, should one who had it from my events bind it first: my next acks name the new one.)
    const player = await myTopic('topic');
    if (taken.includes(player)) {
      await db.kv.update<number>('topicN', v => (v ?? 0) + 1);
      const fresh_ = await myTopic('topic');
      for (const g of await db.all<{ id: string; myTopic?: string }>('games')) if (g.myTopic === player) await db.update<{ myTopic?: string }>('games', g.id, c => c && { ...c, myTopic: fresh_ });
      await db.log({ ev: 'topic rotated', kind: 'topic', msg: 'taken at the Worker by another key' });
    }
    // (Pages register the other registration's list again: app.ts topicsChanged. A second refusal, of the topics just
    // moved to, waits for the next registration: once only here — and not afresh: the binding just confirmed stands should
    // the retry fail in passing.)
    send({ t: 'changed' });
    return again ? st : post(sub, force, true, false);
  }
  return st;
}

/** This device registered again now: its push subscription (with its read key at the Worker) where notifications show,
 *  else — at the Worker, or when it refused the subscription itself — the mailbox binding alone (reads work all the
 *  same); at the Worker nothing waits for a subscription still being made (the topics are bound at once, it registered
 *  when it comes). `fresh`: whatever was registered before is distrusted — a mailbox read refused for topics this device
 *  had bound (their rows lost: Forget me on my other device deletes them for every device; sync.ts readMailbox), Forget
 *  me with a game under way (selfindex.ts), the Debug view's and the banner's buttons (`tapped`: a subscription the
 *  browser refused lately is tried again too); without it, the wanted topics not bound yet are bound, keeping what was
 *  confirmed should that fail in passing (sync.ts readMailbox). */
export async function registerNow(o: { fresh?: boolean; tapped?: boolean } = {}): Promise<RegState | null> {
  const { fresh = false, tapped = false } = o;
  if (!(await db.kv.get<string>('identity'))) return null;
  if ((globalThis as { Notification?: { permission: string } }).Notification?.permission === 'granted' && !noPushHere(globalThis.navigator?.userAgent ?? '')) {
    const reg = (globalThis as { registration?: ServiceWorkerRegistration }).registration ?? await navigator.serviceWorker?.getRegistration('/');
    // (register binds the mailbox itself wherever no subscription is registered.)
    if (reg) return register(reg, { force: true, fresh, retry: tapped, wait: PUSH.worker ? 0 : undefined });
  }
  return PUSH.worker ? navigator.locks.request('register', () => post(null, true, false, fresh)) : null;
}

/** The Worker's mailbox binding for a device without notifications, or whose push subscription can't be made (DESIGN
 *  §4): its topics and read key, no subscription — so its opponents' moves wait in the mailbox for its next read. Only
 *  with a game or an invite to read for; serialized with `register`. */
export async function registerMailbox(force = false): Promise<RegState | null> {
  if (!PUSH.worker || (typeof Notification !== 'undefined' && Notification.permission === 'granted' && !(await noSubscription()))) return null;
  if (!(await db.count('games')) && !(await db.count('offers'))) return null;
  return navigator.locks.request('register', () => post(null, force));
}

/** Whether a subscription is for the push service's key: `b`, this build's — or untold: Firefox for Android's never say theirs
 *  (Fenix's WebPushEngineIntegration.kt, read 2026-12-27), and only the Worker's was ever used there (config.ts noPushHere). */
const sameKey = (a: ArrayBuffer | null, b: Uint8Array) => !a || b64url(new Uint8Array(a)) === b64url(b);

/** How long a registration waits for the browser's push subscription before going on without it — a fresh Chrome
 *  profile's first took 24 s to over 30; a push service that never answers (a network that blocks it) never does: at the
 *  Worker the mailbox binding meanwhile, and the subscription registered whenever it comes. Only a refusal is a
 *  subscription that couldn't be made. */
const SUBSCRIBE_WAIT = 20_000;
/** A subscription the browser refused is tried again by registrations that come on their own (an open, a push) only
 *  after these, by how many refusals in a row: a passing failure (a captive portal, the push service's hiccup) answers
 *  as Brave's refusal does, which comes every time until its setting changes (keys.ts noSubscription); a tap tries at
 *  once. */
const RETRY_SUBSCRIBE = [60e3, 600e3, 3600e3, 864e5];
const retryAfter = (fails = 1) => RETRY_SUBSCRIBE[Math.min(fails, RETRY_SUBSCRIBE.length) - 1];
/** A push service the Worker refused (400) is posted to it again only after this, unless asked. */
const RETRY_HOST = 864e5;

/** This browser's push subscription, made if there is none (`resubscribe`: made anew — `true`, the browser said the old
 *  one is gone; an endpoint, the Worker said that one is: replaced only while it is still the one held, so a second
 *  caller doesn't tear down what the first just made; `retry`: even when the browser refused one lately), and whether
 *  it was made now; null when not tried, 'busy' while another context makes one (it registers it when it comes: nothing
 *  queues behind a slow one). One at a time across contexts on its own lock until the browser answers (concurrent
 *  subscribes made two endpoints, and ntfy allows 10 endpoints per IPv4 address or IPv6 /64 for 60 days), apart from the
 *  registrations' — a slow or hung subscribe mustn't hold the mailbox binding, a refused read's recovery or Forget me. */
function subscription(reg: ServiceWorkerRegistration, resubscribe: boolean | string, retry: boolean): Promise<{ sub: PushSubscription; made: boolean } | 'busy' | null> {
  // (Making one anew waits its turn.)
  return navigator.locks.request('subscribe', { ifAvailable: !resubscribe }, async lock => {
    if (!lock) return 'busy';
    const key = unb64url(PUSH.vapid);
    let sub = await reg.pushManager.getSubscription();
    if (sub && (resubscribe === true || sub.endpoint === resubscribe || !sameKey(sub.options.applicationServerKey, key))) {
      // Free the old endpoint's slot at ntfy before taking a new one (not one the Worker said is gone: it dropped it).
      if (typeof resubscribe !== 'string') await fetch(PUSH.base + '/v1/webpush', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: sub.endpoint }) }).catch(() => {});
      await sub.unsubscribe();
      sub = null;
    }
    if (sub) return { sub, made: false };
    // (Offline, a subscribe fails as Brave's refusal does, but says nothing of the browser: tried again once online.)
    if (globalThis.navigator?.onLine === false) return null;
    const prev = await db.kv.get<RegState>('reg');
    if (!retry && prev && !prev.ok && !prev.endpoint && Date.now() - prev.at < retryAfter(prev.fails)) return null;
    return { sub: await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key as BufferSource }), made: true };
  });
}

/** How a registration goes: `resubscribe` the subscription made anew (`subscription`); `force`
 *  past the renewal floor; `fresh` whatever was registered before (registerNow); `retry` a subscription the browser
 *  refused lately (a tap); `wait` at most this long for a subscription being made (default SUBSCRIBE_WAIT; it is
 *  registered whenever it comes); `hold` that late registration's promise (a service worker's message event stays alive
 *  for it). */
export interface RegOpts { resubscribe?: boolean | string; force?: boolean; fresh?: boolean; retry?: boolean; wait?: number; hold?: (late: Promise<unknown>) => void }

/** Registers this browser's push subscription — made first if there is none; at the Worker its topics are bound at once
 *  meanwhile (the mailbox binding: with a game or an invite to read for, or `fresh`), which is what it answers while
 *  none can be made, or none yet (the pages are told when it comes, or when the browser refuses it after all). */
export async function register(reg: ServiceWorkerRegistration, o: RegOpts = {}): Promise<RegState> {
  // No subscription where pushes can't arrive (it would only take one of ntfy's endpoint slots per IP), nor for nothing
  // after Forget me (post says the same).
  if (noPushHere(navigator.userAgent)) return { at: Date.now(), ok: false, status: 0, endpoint: '', topics: [], error: 'no push in Firefox for Android' };
  if (PUSH.worker && await db.kv.get(WORKER_FORGOT) && !(await underWay())) return { at: Date.now(), ok: false, status: 0, endpoint: '', topics: [], error: 'forgotten' };
  const { resubscribe = false, force = false, fresh = false } = o;
  const started = Date.now();
  const registered = (got: { sub: PushSubscription; made: boolean }) => {
    const j = got.sub.toJSON();
    return navigator.locks.request('register', () => post({ endpoint: j.endpoint!, auth: j.keys!.auth, p256dh: j.keys!.p256dh }, force || got.made || fresh, false, fresh));
  };
  // (No subscription here, or not yet, or one the Worker refused: at the Worker the topics are bound all the same — the
  // mailbox binding — so moves wait in its mailbox for this device's reads; a subscription's registration adds it to them.)
  const bind = async () => PUSH.worker && (fresh || await db.count('games') > 0 || await db.count('offers') > 0)
    ? navigator.locks.request('register', async () => {
      // (A subscription registered for these topics meanwhile — this call's, or another context's — binds them already;
      // `fresh` doesn't trust one registered before it.)
      const r = await db.kv.get<RegState>('reg'), t = await topics();
      return r?.ok && (!fresh || r.at >= started) && t.every(x => r.topics.includes(x)) ? r : post(null, force, false, fresh);
    }).catch(() => null) : null;
  /** A Worker's 400: it doesn't send to this browser's push service (keys.ts noSubscription) — or its 410 for a
   *  subscription just made anew (below) — the mailbox bound instead. */
  const refusedHost = async (st: RegState, binding: () => Promise<RegState | null>) => {
    if (!PUSH.worker || (st.status !== 400 && st.status !== 410)) return st;
    const m = await binding();
    return m?.ok ? m : st;
  };
  // The one this browser holds already, for this key: registered at once (reading it takes no lock) — not again within
  // the day once the Worker refused its push service (every new topic list would post it for another 400), unless asked.
  const held = resubscribe ? null : await reg.pushManager.getSubscription();
  if (held && sameKey(held.options.applicationServerKey, unb64url(PUSH.vapid))) {
    const prev = await db.kv.get<RegState>('reg');
    const refusedLately = PUSH.worker && !o.retry && prev?.status === 400 && prev.endpoint === new URL(held.endpoint).host && Date.now() - prev.at < RETRY_HOST;
    const st = refusedLately ? prev! : await registered({ sub: held, made: false });
    // 410: its push service retired this subscription — the Worker heard so pushing to it — though the browser still
    // holds it (no pushsubscriptionchange came): made anew.
    if (PUSH.worker && st.status === 410) return register(reg, { ...o, resubscribe: held.endpoint });
    return refusedHost(st, bind);
  }
  const bound = bind();
  /** The browser refused the subscription — recorded with the refusals in a row (keys.ts noSubscription, retryAfter),
   *  unless it went offline meanwhile; whether it was. */
  const refused = async (e: unknown) => {
    if (globalThis.navigator?.onLine === false) return false;
    await db.kv.update<RegState>('reg', prev => ({ at: Date.now(), ok: false, status: 0, endpoint: '', topics: [], error: String(e).slice(0, 200),
      fails: prev && !prev.ok && !prev.endpoint ? (prev.fails ?? 1) + 1 : 1 }));
    return true;
  };
  const sub = subscription(reg, resubscribe, o.retry ?? !!resubscribe);
  const wait = o.wait ?? SUBSCRIBE_WAIT;
  const got = wait > 0 ? await Promise.race([sub, sleep(wait).then(() => 'slow' as const)]).catch(e => refused(e).then(() => null)) : 'slow';
  if (got && got !== 'slow' && got !== 'busy') return refusedHost(await registered(got), () => bound);
  if (got === 'slow') {
    // (The pages told only when something was written: a registration, or the browser's refusal.)
    // (A refusal from the Worker binds as `bound` did, or now that a game exists.)
    const late = sub.then(g => g && g !== 'busy' ? registered(g).then(st => refusedHost(st, () => bound.then(m => m ?? bind()))).then(() => true) : false, refused)
      .then(wrote => { if (wrote) send({ t: 'changed' }); }, () => {});
    o.hold?.(late);
  }
  const m = await bound;
  return m?.ok ? m : (await db.kv.get<RegState>('reg')) ?? { at: Date.now(), ok: false, status: 0, endpoint: '', topics: [], error: got === 'busy' ? 'subscribing elsewhere' : got === 'slow' ? 'subscribing' : 'no subscription' };
}
