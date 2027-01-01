// Identity: a local key from the recovery phrase's seed (no account). The referee derives every game's keys from it, and
// the topics derive from it here, so a restored identity re-derives them all.
import * as db from './db';
import { broadcast } from './bus';
import { now } from './clock';
import { kv } from './db';
import { PUSH, LINK_URL, noPushHere, type Ep } from './config';
import { referee, publicKey, selfTag as refSelfTag } from './referee';
import { b64url, hex, unhex } from './util';

let idp: Promise<Uint8Array<ArrayBuffer>> | null = null;

/** The identity key. In a page it is created on first need from a fresh recovery-phrase seed (phrase.ts: the referee's
 *  KDF, no word list needed; both stored strictly, one creator across tabs); a service worker only reads it — before a
 *  page made it there is nothing for a worker to do. */
export function identity(): Promise<Uint8Array<ArrayBuffer>> {
  return (idp ??= (async () => {
    const have = await kv.get<string>('identity');
    if (have) return unhex(have) as Uint8Array<ArrayBuffer>;
    if (!('document' in globalThis)) throw new Error('no identity yet');
    const made = await navigator.locks.request('identity', async () => {
      const again = await kv.get<string>('identity');
      if (again) return again;
      const { newSeed, derive } = await import('./phrase');
      const seed = newSeed();
      const { sk } = await derive(seed);
      await kv.set('seed', hex(seed), true);
      await kv.set('identity', sk, true);
      await db.log({ ev: 'identity', msg: 'from a new recovery phrase' });
      return sk;
    });
    return unhex(made) as Uint8Array<ArrayBuffer>;
  })().catch(e => { idp = null; throw e; }));
}

/** Whether this identity can be on another device: its phrase shown, a passkey saved, or itself restored (the
 *  self-index and the own-Accept lookup only matter then). */
export const exported = async () => {
  // (The phrase shown and a passkey are this identity's only if they name it: a switch leaves the other's behind.)
  const id = await kv.get<string>('identity'), seed = await kv.get<string>('seed');
  const shown = await kv.get<string>('phraseShown');
  return !!(await kv.get('prevSeed') || await kv.get('restored') || (id && shown && shown === await identityPk()) || (seed && (await kv.get<{ seed?: string }>('passkey'))?.seed === seed));
};

/** Replaces this device's identity with a phrase's (only while the device holds no games or Offers of its own), the
 *  seed it replaces kept to switch back (`prev`; null forgets it) — in one transaction; every service worker is told to
 *  forget the old one (resetIdentity). */
export async function restore(seed: Uint8Array, sk: string, prev?: Uint8Array | null, wipe?: { stores: db.Store[]; kv: RegExp }): Promise<void> {
  // (A restored identity may have accepted invites elsewhere: games.ts accept looks for its own Accepts.)
  // `wipe`: stores emptied and kv keys deleted in the same transaction (switching back: a read still running can't
  // slip a game in between).
  // (`prevOut`: the player left can be on another device — kept for switching back.)
  const out = await exported();
  await db.txn(['kv', ...(wipe?.stores ?? [])], async tx => {
    for (const st of wipe?.stores ?? []) for (const k of await tx.keys(st)) tx.del(st, k);
    if (wipe) for (const k of await tx.keys('kv')) if (typeof k === 'string' && wipe.kv.test(k)) tx.del('kv', k);
    // (The corrected clock, as own events' times are: "nothing played since" compares them. On switching back only for a
    // player that can be on another device — or a switch the builds before 2026-12-28 made, which didn't say: the one
    // returned to may never have been anywhere else.)
    if (!wipe || await tx.get('kv', 'prevOut') !== false) tx.put('kv', now(), 'restored'); else tx.del('kv', 'restored');
    if (!wipe) tx.put('kv', out, 'prevOut'); else tx.del('kv', 'prevOut');
    tx.put('kv', hex(seed), 'seed');
    tx.put('kv', sk, 'identity');
    if (prev) tx.put('kv', hex(prev), 'prevSeed'); else if (prev === null) tx.del('kv', 'prevSeed');
    // Push topics are the player's: this device's counters start over (an import raises them to the player's), and the
    // registration of the one replaced, and what the Worker holds for it, is no business of this player's (its mailbox
    // cursors, bound topics, a Forget me owed).
    for (const k of ['topicN', 'linkN', 'oldTopics', 'reg', 'mailReg', 'mailSince', 'mailAt', 'workerTopics', 'workerTaken', 'workerForgot', 'workerForgetOwed']) tx.del('kv', k);
  }, true);
  resetIdentity();
  for (const r of await navigator.serviceWorker?.getRegistrations() ?? []) (r.active ?? r.waiting ?? r.installing)?.postMessage({ t: 'identity' });
  // Other tabs hold the old identity in memory: they reload.
  broadcast({ t: 'identity' });
}

const onReset: (() => void)[] = [];
/** Runs when this device's identity changes (restore, switch back, worker's identity message). */
export const onIdentityReset = (fn: () => void) => { onReset.push(fn); };

/** Forgets everything derived from the identity (it changed). */
export function resetIdentity() { idp = null; idPk = null; for (const f of onReset) f(); }

let idPk: string | null = null;
export async function identityPk(): Promise<string> {
  return (idPk ??= hex(publicKey(await referee(), await identity())));
}

/** The referee's opaque self tag of (label, data hex): topics, reminder sequence ids. */
export async function selfTag(label: string, data: string): Promise<Uint8Array> {
  return refSelfTag(await referee(), await identity(), label, unhex(data));
}

/** My ntfy topics (DESIGN §5): the player topic — one per player, derived from the identity so every device of mine
 *  registers the same one, named only inside encrypted events (Accepts, acks) — and the link topic, which Offers carry
 *  for the taker's first push. Each has a counter (kv) that a garbage flood or a block moves on. */
export async function myTopic(which: 'topic' | 'link'): Promise<string> {
  return topicFor(which, (await kv.get<number>(which + 'N')) ?? 0);
}
/** The topic at counter `n`. */
export async function topicFor(which: 'topic' | 'link', n: number): Promise<string> {
  return (which === 'topic' ? 'rj' : 'rl') + b64url(await selfTag(which, n.toString(16).padStart(2, '0'))).slice(0, 22);
}

/** The Worker mailbox's read key (DESIGN §4: it binds a topic to the first key that registers it, and only that key's
 *  signed GETs read the topic's mailbox): this player's own — the same on every device of it, from the identity —
 *  apart from the store key, which signs public self-index records (one key per use: the Worker can't tie a mailbox to
 *  them). */
export async function mailKey(): Promise<{ sk: Uint8Array; pk: string }> {
  const r = await referee();
  const sk = refSelfTag(r, await identity(), 'mail', new Uint8Array());
  return { sk, pk: hex(publicKey(r, sk)) };
}

/** No push subscription can be made here though notifications are allowed — Brave turns its push service off by default
 *  ("Use Google services for push messaging", read 2026-12-25; recheck when a Brave user reports otherwise), a Chromium
 *  built without one: the browser refused the last two tries in a row (one could be a passing failure: register.ts) —
 *  or, at the Worker, it refused the one made (400: a push service it doesn't send to). */
export async function noSubscription(): Promise<boolean> {
  const r = await kv.get<{ ok?: boolean; endpoint?: string; status?: number; fails?: number }>('reg');
  return !!r && !r.ok && ((!r.endpoint && (r.fails ?? 1) >= 2) || (PUSH.worker && r.status === 400 && !!r.endpoint));
}

/** Whether this device can show pushes: notifications allowed — or a prompt still undecided within 10 minutes of asking
 *  (Android's may answer later) — and a push service that reaches it (noPushHere, noSubscription). */
export async function canPush(): Promise<boolean> {
  if (noPushHere(globalThis.navigator?.userAgent ?? '')) return false;
  const perm = (globalThis as { Notification?: { permission: string } }).Notification?.permission;
  return perm === 'granted' ? !(await noSubscription()) : perm === 'default' && Date.now() - ((await kv.get<number>('permAsked')) ?? 0) < 600e3;
}

/** My player topic at this deploy's endpoint (advertised inside encrypted events). On ntfy, none while this device can't
 *  show pushes (permission refused or never asked, iOS Safari without the API, Firefox for Android): the mover then gets
 *  "share move" instead of a push into nothing (DESIGN §5). The Worker keeps a mailbox for the topic either way (DESIGN
 *  §4: the opponent's publish stores her moves there for this device's next read), so it is advertised regardless, with
 *  `np` in the Accept's terms and the acks when it is a mailbox only (mailboxOnly). */
export async function myEndpoints(): Promise<Ep[]> {
  if (!PUSH.worker && !(await canPush())) return [];
  // The one registration's endpoint (DESIGN §5: one per device).
  return [[PUSH.base, await myTopic('topic')]];
}

/** Whether pushes show on this device now. At the Worker, whose endpoint is advertised either way, only once it has taken
 *  this device's subscription — not a prompt still undecided, nor a subscription still being made: the flags this sets in
 *  Accepts and acks (mailboxOnly, onFcm) are cleared by the next ack once it's yes, but a guess of yes would outlive a no
 *  (apply.ts keeps an endpoint's flags while acks name it). */
async function showsPushes(): Promise<boolean> {
  if (!PUSH.worker) return canPush();
  return !noPushHere(globalThis.navigator?.userAgent ?? '') && (globalThis as { Notification?: { permission: string } }).Notification?.permission === 'granted' && !!(await kv.get<{ ok?: boolean }>('reg'))?.ok;
}

/** The endpoint this device advertises is the Worker's mailbox only (no pushes shown here): opponents offer "share move"
 *  by default and park no timer messages on it. */
export const mailboxOnly = async () => PUSH.worker && !(await showsPushes());

/** This device is an installed iOS web app (app.ts records it: a service worker can't see the display mode). Its
 *  opponents then get text-only nudges, never "share move" links: a link opens Safari, which lacks this app's identity. */
export const standaloneIos = async () => !!(await kv.get<boolean>('standaloneIos'));

/** This device's push subscription is Chrome's (fcm.googleapis.com, or jmt17.google.com for Chrome Beta, Dev and Canary:
 *  Chromium's push_messaging_constants.cc, as worker/src/webpush.ts reads it; as its registration recorded): opponents then
 *  park the +2 h backstop for its moves (DESIGN §5: another site's pending push can make Chrome drop ours; elsewhere a
 *  re-push only duplicates). */
export async function onFcm(): Promise<boolean> {
  if (!(await showsPushes())) return false;
  const host = (await kv.get<{ endpoint?: string }>('reg'))?.endpoint;
  if (host) return host === 'fcm.googleapis.com' || host === 'jmt17.google.com';
  // Not registered yet (an Accept signed while the first subscription is still being made): Chromium browsers but Edge
  // (WNS) use Chrome's service.
  const ua = globalThis.navigator?.userAgent ?? '';
  return /Chrome\//.test(ua) && !/Edg\//.test(ua);
}

/** Where Offers send the taker's first push: the registration carrying the link topic. */
export async function linkEndpoint(): Promise<Ep> {
  return [LINK_URL, await myTopic('link')];
}
