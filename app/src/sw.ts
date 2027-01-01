/// <reference lib="webworker" />
// The one service worker script, at scope "/": the app shell's cache and the one push registration. Push decisions are
// made here and nowhere else (DESIGN §5).
import * as db from './db';
import { loadClock, now } from './clock';
import { NETWORK, QUIET_HOURS, PUSH } from './config';
import { LEXICON } from './rules';
import { send, retire } from './bus';
import { route, applyRouted, settleClaims, viewOf, nextGame } from './apply';
import type { NostrEvent } from './referee';
import { catchUp, pollNtfyCache, readMailbox, sources } from './sync';
import { flush, targets, pushOwed, type Transport, type OutEntry } from './outbox';
import { pushAll } from './push';
import { register, registerMailbox, type RegState } from './register';
import { parkAll, slot, oppDeadline, reminder, timeControl, quietHours, inQuiet } from './timers';
import * as RF from '../../crates/referee/js/referee.ts';
import { Relay } from './relay';
import { referee, verify } from './referee';
import { readNote, notifiedKey, endKey, noteKey, proposeKey, type Game, type Offer } from './model';
import { hex } from './util';
import { allow, spent } from './caps';
import { withTimeout, randomHex, sleep, pinned, PINNED } from './util';
import { myTopic, resetIdentity, identity } from './keys';
import { refFor as refereeOf } from './apply';
import { indexSync, writePass } from './selfindex';
import { awaitIntent, closeStale } from './intent';
// (In the worker itself: Chrome shows a notification only once its images have loaded, and asked the site for them every
// time — a site that didn't answer held it, its receipt and the next push for up to 90 s: PROBES.md 2026-12-29.)
import ICON from '../public/icon-192.png?inline';
import BADGE from '../public/badge.png?inline';

declare const self: ServiceWorkerGlobalScope;
declare const __PRECACHE__: string[];
/** Network builds: the lazy views, engine and tables, deferred past first install so they don't compete with an
 *  invitee's tap-to-rack (updates precache `assets/*` in install; tables come once a page asks). */
declare const __PRECACHE_LATER__: string[];

const CACHE = 'shell-' + (__PRECACHE__.length ? hashStr(__PRECACHE__.join() + __PRECACHE_LATER__.join()) : 'dev');
const UA = self.navigator.userAgent;

function hashStr(s: string) { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return (h >>> 0).toString(36); }

/** `reload`: from the network, never from a possibly stale HTTP cache — except content-hashed files. Content-addressed
 *  files (/e/ referee builds, /d/ word lists and tables) go to a cache no build deletes: games pinned to a protocol
 *  version need its referee forever (DESIGN §4), and a list once fetched never changes. `settle`: one after another, so the
 *  first (the word list a new game waits for) has a slow line almost to itself; one that fails is left to the next ask, a
 *  stuck one not waited for. (Files under way aren't shared between asks: a stalled one would then never be asked for again
 *  while this worker lives, and the browser's own cache merges the rest.) */
async function precache(urls: string[], settle = false, signal?: AbortSignal) {
  // (Not into a cache that fails — WebKit 337323: from then on in every call, for good: the network serves.)
  const [p, c] = await Promise.all([caches.open(PINNED), caches.open(CACHE)]).catch(() => [null, null] as const);
  if (!p || !c) return;
  // Content-addressed files can't be stale: the HTTP cache may answer (the page's engine fetches them at the same time
  // on a first visit). Never an HTML page under /assets/, /e/ or /d/: a host's single-page fallback answering a missing
  // file would stay broken across deploys.
  const one = async (u: string) => {
    const pin = /^\/?(e|d)\//.test(u.replace(/^\.\//, ''));
    const isAsset = !pin && /^\/?assets\//.test(u.replace(/^\.\//, ''));
    const box = pin ? p : c;
    if (await box.match(u, { ignoreVary: true })) return;
    const get = () => fetch(pin || isAsset ? u : new Request(u, { cache: 'reload' }), { signal });
    let r = await get();
    // (This build's page only: while a deploy rolls out, a host may answer with the other build's, whose files aren't in
    // here — asked again a moment later.)
    if (u === './') {
      const own = [...__PRECACHE__, ...__PRECACHE_LATER__];
      for (let i = 0; ; i++) {
        if (!r.ok && r.status < 500) break;
        const refs = r.ok ? [...(await r.clone().text()).matchAll(/assets\/[\w.-]+/g)].map(m => m[0]) : [];
        if (r.ok && refs.length > 0 && refs.every(a => own.includes(a))) break;
        if (i === 10) throw new Error('another build’s page');
        await sleep(1500);
        r = await get();
      }
    }
    if (!r.ok || ((pin || isAsset) && (r.headers.get('Content-Type') ?? '').startsWith('text/html'))) throw new Error(`${u}: not served`);
    await box.put(u, r);
  };
  if (settle) for (const u of urls) await withTimeout(one(u), 30_000).catch(() => {});
  else await Promise.all(urls.map(one));
}

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    // Updating an existing install caches the lazy view chunks best-effort in install (first visits stay lean for invitees):
    // keeps offline views working after a quick visit or push-triggered update without letting a lazy fetch block a critical SW fix.
    const update = (await caches.keys().catch(() => [])).some(k => k.startsWith('shell-') && k !== CACHE);
    if (__PRECACHE__.length) await precache(__PRECACHE__);
    if (update) await precache(__PRECACHE_LATER__.filter(u => u.startsWith('assets/')), false, AbortSignal.timeout(30_000)).catch(() => {});
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    // Keep the newest other shell cache one generation (caches.keys() is in creation order; never touch IDB here, so a
    // frozen older page can't block activation).
    const shells = (await caches.keys().catch(() => [])).filter(k => k.startsWith('shell-') && k !== CACHE);
    for (const k of shells.slice(0, -1)) await caches.delete(k).catch(() => false);
    await self.clients.claim();
    retire();
    // (No push registration here: navigations wait for activation, and a subscription can take ~25 s — a page asks for
    // one on every open, app.ts granted.)
  })());
});

/** A file the caches hold; none too when the cache itself fails (WebKit 337323): the network has it. (ignoreVary:
 *  static hosts send `Vary: Origin`, and module scripts carry an Origin header the precache didn't.) */
const kept = (r: RequestInfo, o?: MultiCacheQueryOptions) => caches.match(r, { ignoreVary: true, ...o }).catch(() => undefined);

self.addEventListener('fetch', e => {
  const r = e.request;
  const u = new URL(r.url);
  if (r.method !== 'GET' || u.origin !== self.location.origin || u.searchParams.has('clock') || !__PRECACHE__.length) return;
  if (r.mode === 'navigate') {
    // Network first for fresh builds, but a bad connection gets the cached shell after 3 s instead of a hang.
    e.respondWith((async () => {
      // A 5xx/404/451 from the host is a failure too: the cached shell, never an error page (DESIGN §4).
      const net = fetch(r).then(res => { if (!res.ok) throw new Error(String(res.status)); return res; });
      // (This build's own shell first: caches.match alone finds the previous build's, kept for its open pages.)
      const cached = async () => (await kept('./', { cacheName: CACHE })) ?? (await kept('./')) ?? net;
      return Promise.race([net.catch(cached), new Promise<Response>(res => setTimeout(() => res(cached()), 3000))]);
    })());
  } else if (/^\/(assets|e|d)\//.test(u.pathname)) {
    // Content-addressed: cache-first forever (/e/, /d/ in the pinned cache, shell assets in this build's).
    e.respondWith((async () => {
      const hit = await kept(r);
      if (hit) return hit;
      const res = await fetch(r);
      const pin = /^\/(e|d)\//.test(u.pathname);
      // Never cache an HTML fallback under /assets/, /e/ or /d/ (a missing chunk would stay broken across rollbacks).
      if (res.ok && !(res.headers.get('Content-Type') ?? '').startsWith('text/html')) {
        const copy = res.clone();
        caches.open(pin ? PINNED : CACHE).then(c => c.put(r, copy)).catch(() => {});
      }
      return res;
    })());
  }
});

// ---- who is looking ----

const windows = () => self.clients.matchAll({ type: 'window', includeUncontrolled: true });
/** WebKit (iOS and macOS Safari) revokes a subscription after pushes that show nothing: every push shows there. */
const IOS_UA = /iPhone|iPad|iPod/.test(UA) || (/Safari\//.test(UA) && !/Chrome|Chromium|Android|Edg\//.test(UA));
const ios = async () => /iPhone|iPad|iPod/.test(UA) || (/Safari\//.test(UA) && !/Chrome|Chromium|Android|Edg\//.test(UA)) || !!(await db.kv.get<boolean>('ios'));

/** A window of ours is visible (Chromium waives the show-a-notification rule while one is). */
const looking = async () => (await windows()).some(c => c.visibilityState === 'visible');

/** The window showing `game`, focused and visible. Client.url doesn't follow hash routes in Chrome (every screen is
 *  one) and a worker restarts between pushes, so each focused window is asked which game it shows (≤250 ms; no answer:
 *  unknown, so the push notifies). */
async function focusedOn(game: string): Promise<WindowClient | undefined> {
  if (await ios()) return undefined;   // iOS revokes subscriptions after pushes that show nothing
  for (const c of (await windows()).filter(c => c.focused && c.visibilityState === 'visible')) {
    const hash = await new Promise<string>(res => {
      const ch = new MessageChannel();
      const t = setTimeout(() => res(''), 250);
      ch.port1.onmessage = e => { clearTimeout(t); res(String((e.data as { hash?: string })?.hash ?? '')); };
      c.postMessage({ t: 'which' }, [ch.port2]);
    });
    if (hash.startsWith('#/g/' + game)) return c;
  }
}

// ---- notifications (worded to stay below Chrome's on-device spam model — PROBES.md 2026-12-28) ----

/** What a notification needs of a game (a join's game doesn't exist until it is applied). */
type Note = Pick<Game, 'id' | 'kind' | 'nick'>;
/** The receiver's own name for the opponent (DESIGN §5: never the peer's typed name). */
const who = (g: Note) => g.nick || 'Your opponent';
const whoIn = (g: Note) => g.nick || 'your opponent';

/** A push's own count of what it showed, or deliberately didn't (the app on screen took it): its fallback shows a
 *  notification only if neither happened (per push — handlers overlap). `later` (one notification a push): the status to
 *  show once the catch-up has run, if nothing else was. `declarative`: WebKit's Declarative Web Push, ended by `decided`
 *  (handlePush) — its catch-up told what it brought by `until` (ms), with room left to show it before DECIDE; `closed`:
 *  it ended — WebKit showed its one notification, so nothing more is shown. `fallback`: the generic notification
 *  (handlePush) is up — on iOS this push's one, elsewhere replaced by whatever it shows. */
type Shown = { n: number; later?: { g: Game | Note | undefined }; declarative?: boolean; until?: number; decided?: () => void; closed?: boolean; fallback?: boolean };
/** This push shows one notification at most: on iOS (it never replaces a same-tag one: WebKit 258922), and any
 *  declarative push (WebKit shows the one notification it ends with). */
const one = (pc?: Shown) => IOS_UA || !!pc?.declarative;
/** This push showed something, or its fallback did. */
const showed = (pc?: Shown) => !!pc && (pc.n > 0 || !!pc.fallback);
/** Quiet hours as last read (the fallback notification mustn't wait on IndexedDB). */
let quietCache: [number, number] | null | undefined;

/** `kind`: 'turn' notifications ("your turn", reminders) go stale when the turn moves on; the others don't.
 *  `pc`: the push it is for. Within a Declarative Web Push WebKit takes the notification only with a `navigate` URL (else
 *  rejects it and shows the Worker's own text: ServiceWorkerRegistration.cpp, read 2026-12-25), which it opens on a tap
 *  without our notificationclick (recheck: when WebKit's declarative push or the Notifications spec's `navigate` change);
 *  once that push's event ended, a notification would be a second one. */
async function notify(g: Note | undefined, body: string, renotify: boolean, silent = !g || g.kind === 'soak', kind: 'turn' | 'other' = 'turn', pc?: Shown) {
  const declarative = !!pc?.declarative;
  // The player's quiet hours (their night by default): notifications still come, silently (DESIGN §5).
  // (Never held or lost by a storage that hangs or fails: then as last read, else the default night.)
  quietCache = await withTimeout(quietHours(), 1000).catch(() => quietCache === undefined ? QUIET_HOURS : quietCache);
  silent ||= inQuiet(Date.now(), quietCache);
  const tag = !g ? 'g:status' : 'g:' + (g.kind === 'soak' ? 'soak' : g.id);
  // Replacing the fallback's generic notification: no second alert for the same push. (None in a declarative push.)
  if (!declarative && (await self.registration.getNotifications({ tag: PENDING }).catch(() => [])).length) silent = true;
  if (pc?.closed) return;
  const show = (again: boolean) => self.registration.showNotification('Rejoinder', {
    body, tag, renotify: renotify && !silent && !again, silent, data: { game: g?.id, kind, at: Date.now() }, icon: ICON, badge: BADGE,
    ...(declarative ? { navigate: new URL(g?.id ? '/#/g/' + g.id : '/', self.location.origin).href } : {}),
  } as NotificationOptions);
  try {
    // Firefox for Android's cold-start hang (PROBES.md 2026-10-25): with ≥2 pushes reaching a killed Firefox together,
    // showNotification can stay pending forever with nothing shown; a second call 5 s later showed every one. Same tag,
    // so a first call that does settle is just replaced.
    const first = show(false);
    // (Firefox only: on iOS, which never replaces a same-tag notification, a second call would duplicate.)
    if (!/Firefox\//.test(UA)) await first;
    else if (await Promise.race([first.then(() => false), sleep(5000).then(() => true)])) {
      await db.log({ game: g?.id, ev: 'notify', msg: 'still pending after 5 s: shown again' });
      await Promise.race([show(true), sleep(5000)]);
    }
  } catch (e) {
    // (Headless Firefox has no notification service: NS_ERROR_FAILURE.) The apply and ack below must still run.
    await db.log({ game: g?.id, ev: 'notify', msg: 'failed: ' + String((e as Error)?.name ?? e) });
    return;
  }
  // The fallback's generic notification, if it went up meanwhile, is replaced by this one.
  if (!declarative) for (const n of await self.registration.getNotifications({ tag: PENDING }).catch(() => [])) n.close();
  await db.log({ game: g?.id, ev: 'notify', msg: body, why: silent ? 'silent' : renotify ? 'alert' : 'quiet' });
}

/** Settings' test notification (App.tsx sendTest), shown from here as a move's is: this worker holds the images. (Game-like
 *  words score low on Chrome's notification spam model: 8, generic ones 97 — PROBES.md 2026-12-28.) */
async function test() {
  const show = () => self.registration.showNotification('Rejoinder', { body: 'A practice move arrived.', tag: 'g:test', renotify: true, silent: false, icon: ICON, badge: BADGE } as NotificationOptions);
  const first = show();
  // (Firefox for Android mostly leaves one asked for right after the permission was given pending, with nothing shown: asked
  // again, as in `notify` — PROBES.md 2026-12-30.)
  if (/Firefox\//.test(UA) && await Promise.race([first.then(() => false), sleep(1500).then(() => true)])) await Promise.race([first, show()]);
  else await first;
}

const PENDING = 'g:pending';
/** DESIGN §5 notify-first: a generic notification, with no IndexedDB, referee or network in its way. */
async function generic(): Promise<void> {
  // (Not yet read in this worker: the default night.)
  const silent = inQuiet(Date.now(), quietCache === undefined ? QUIET_HOURS : quietCache);
  await self.registration.showNotification('Rejoinder', { body: 'A move in one of your games.', tag: PENDING, silent, data: { kind: 'other', at: Date.now() }, icon: ICON, badge: BADGE } as NotificationOptions).catch(() => {});
}

const status = (g: Game) => g.kind === 'soak' ? 'A practice move arrived.'
  : g.declined ? (g.host ? 'An extra accept was declined.' : g.terminal?.end === 5 ? `${who(g)} plays you in your other browser or device.` : `Someone else joined ${whoIn(g)}’s game first.`)
  : g.terminal?.provisional ? (g.turn === 'me' ? `You ran past the time limit, and ${whoIn(g)} claimed the win.` : `${who(g)} ran past the time limit, and you claimed the win.`)
  // (The end itself: a later silent status replacing its alert under the game's tag keeps what happened.)
  : g.terminal ? sayEnd(g)
  : g.turn === 'me' ? (g.seq > 2 ? `${who(g)} played, and it’s your turn.` : g.host ? `${who(g)} joined your game, and you are to play first.` : `You joined ${whoIn(g)}’s game, and you are to play first.`) : `Waiting for ${whoIn(g)} to play.`;

/** The played word goes into a notification only if it is 2–15 letters, upper-cased first (blanks are lower case), and
 *  off the shipped slur/vulgar blocklist (DESIGN §5: shown before any check, so a modified client could send any
 *  string; no word-list search in the worker). The blocklist by hash, from the pinned cache first (offline or in Doze the
 *  network may not answer); not loadable, or not within 2 s: not shown. */
let blocked: Promise<Set<string>> | null = null;
async function showable(word: string): Promise<string | null> {
  const w = word.toUpperCase();
  if (!/^[A-Z]{2,15}$/.test(w) || !LEXICON.blocklist) return null;
  blocked ??= pinned(LEXICON.blocklist).then(b => new Set(new TextDecoder().decode(b).split('\n')));
  try { return (await withTimeout(blocked, 2000)).has(w) ? null : w; } catch { blocked = null; return null; }
}

/** What a push's event did, for its notification (DESIGN §5): her play with the referee's word (if showable) and score;
 *  an Accept; the game's end; a claim; her proposals; time she gave. '' for what needs no alert (an ack, an event held
 *  for one it builds on — the run's catch-up notifies what it brings). */
async function say(g: Game, a: NonNullable<Awaited<ReturnType<typeof applyRouted>>['applied']>, before?: Game): Promise<string> {
  if (a.held) return '';
  if (a.type === RF.Type.accept) return acceptText(g);
  // (A claim my in-time move already beats stands for nothing: no alarm. My claim made final by her app: said.)
  if (g.terminal && (!before?.terminal || (before.terminal.provisional && !g.terminal.provisional))) return sayEnd(g);
  if (a.type === RF.Type.abort && a.fresh && g.flags & RF.Flag.endTheirs) return proposeText(g);
  if (a.type === RF.Type.note) return await sayNote(g, a.app);
  if (a.type === RF.Type.turn) {
    if (!a.word) {
      // A pass or an exchange: the view's last move says which.
      const v = await RF.view(await refereeOf(g), await identity(), Math.round(now()), g.state).moves.at(-1);
      const pm = v && RF.decodeMove(v.move);
      return pm && 'exchanged' in pm ? `${who(g)} played no tiles and exchanged some. Your turn.` : `${who(g)} played no tiles. Your turn.`;
    }
    const word = await showable(a.word);
    return word ? `${who(g)} played ${word} for ${a.score}. Your turn.` : `${who(g)} played for ${a.score}. Your turn.`;
  }
  return '';
}


const rematchText = (g: Note) => `${who(g)} proposes playing another game.`;

/** Her note: a rematch invite (when it's the one to take: apply.ts nextGame — not crossed by a winning one of mine, no
 *  later game with her), time she gave. */
async function sayNote(g: Game, app: Uint8Array): Promise<string> {
  const n = readNote(app);
  if (n?.rm) return (await nextGame({ ...g, rematch: g.rematch ?? n.rm }, await db.all<Offer>('offers'), await db.all<Game>('games')))?.hers ? rematchText(g) : '';
  if (n?.give) return giveText(g, n.give);
  return '';
}

/** Whether she brought the game's end (or her claim) — hers to announce: her resignation, decline or withdrawal; her claim
 *  on time (its seat is the one who ran out: mine), or her app's concession of mine (final, hers); her claim of the
 *  scoreless end; an end by the scores, an agreed end or call-off, the turn cap, when the event that made it (the
 *  head) isn't one of mine. */
async function herEnd(g: Game): Promise<boolean> {
  const t = g.terminal, hers = g.host ? 1 : 0;
  if (!t) return false;
  if (t.end === 2) return !(t.provisional && t.seat === hers);
  if (t.end === 6) return t.seat === hers;
  // (By the event that made it, recorded as it applied — my other device's is mine; from a batch, unknown: the last
  // move's seat for an end by the scores or the turn cap, else not hers.)
  if (t.end === 0 || t.end === 8 || t.end === 7 || (t.end === 3 && t.seat === 2)) {
    if (g.endBy) return g.endBy === 'her';
    if (t.end === 7 || t.end === 3) return false;
    const v = await viewOf(g).catch(() => null), last = v?.moves[v.moves.length - 1];
    return !!last && last.seat !== v!.me;
  }
  return t.seat === hers;
}

/** Time she gave me (DESIGN §7), as a notification says it. */
const giveText = (g: Note, until: number) => `${who(g)} moved your time limit to ${new Date(until).toLocaleString('en', { weekday: 'long', hour: 'numeric', minute: '2-digit' })}.`;

/** Her proposal to end now, scores standing, as a notification says it. */
const proposeText = (g: Note) => `${who(g)} proposes ending the game now, scores standing.`;

/** The game's end, or her claim, as it stands. */
function sayEnd(g: Game): string {
  const t = g.terminal;
  if (!t) return '';
  // (A claim's seat is the one who ran out: mine, hers against me; hers, mine waiting for her app.)
  if (t.provisional) return t.seat === (g.host ? 0 : 1) ? `You ran past the time limit, and ${whoIn(g)} claimed the win.` : `${who(g)} ran past the time limit, and you claimed the win.`;
  const won = t.winner === (g.host ? 0 : 1);
  // An abort: both agreed (seat 2), else one side declined (the taker) or withdrew (the inviter) — that side's loss
  // (DESIGN §6); a status can say my own (a silent push after it).
  if (t.end === 3) return t.seat === 2 ? `The game with ${whoIn(g)} was called off.` : t.seat === (g.host ? 0 : 1) ? `You ${g.host ? 'withdrew' : 'declined'} the game.` : g.host ? `${who(g)} declined your game, and you won.` : `${who(g)} withdrew from the game, and you won.`;
  if (t.end === 1) return won ? `${who(g)} resigned the game, and you won.` : 'You resigned.';
  if (t.end === 2) return won ? `${who(g)} ran past the time limit, and you won.` : `You ran past the time limit, and ${whoIn(g)} won.`;
  // (By the margin, which counts the second player's start and any head start; raw scores could read as the loser's.)
  const by = Math.abs(t.margin) / 2;
  const after = t.end === 6 ? ' after the scoreless turns' : t.end === 7 ? ', ended by agreement' : t.end === 8 ? ' at the turn limit' : '';
  return t.winner === 2 ? `${who(g)} and you finished the game level${after}.`
    : won ? (t.end === 6 ? `The game with ${whoIn(g)} ended after five scoreless turns, and you won by ${by}.` : `You won the game against ${whoIn(g)} by ${by}${after}.`)
    : `${who(g)} won by ${by}${after}.`;
}

/** An Accept's alert — none for one beyond what the invite allows (about to be turned away): the earliest-signed take
 *  the places, as max takers keeps them (apply.ts plan; a friend's two Accepts alert once, the choice in the game). */
async function acceptText(g: Game): Promise<string> {
  const o = await db.get<Offer>('offers', g.offer);
  const key = (x: Game) => x.acceptKey ?? [Infinity, x.id] as const;
  const order = (await db.all<Game>('games')).filter(x => x.offer === g.offer && x.host && !x.declined)
    .sort((a, b) => key(a)[0] - key(b)[0] || (key(a)[1] < key(b)[1] ? -1 : 1));
  if (o?.max && order.findIndex(x => x.id === g.id) >= o.max) return '';
  return g.turn === 'me' ? `${who(g)} joined your game, and you are to play first.` : `${who(g)} joined your game and is playing first.`;
}

/** Her move at the game's head, from the view (a hidden page applied it: the push is a duplicate). */
async function sayHead(g: Game): Promise<string> {
  const m = RF.view(await refereeOf(g), await identity(), Math.round(now()), g.state).moves.at(-1);
  // Her Accept at the head (no moves yet): as say() puts it, quiet for one about to be turned away.
  if (!m) return g.host ? acceptText(g) : '';
  if (hex(m.id) !== g.head || g.turn !== 'me') return '';
  if (!m.word) { const pm = RF.decodeMove(m.move); return pm && 'exchanged' in pm ? `${who(g)} played no tiles and exchanged some. Your turn.` : `${who(g)} played no tiles. Your turn.`; }
  const word = await showable(m.word);
  return word ? `${who(g)} played ${word} for ${m.score}. Your turn.` : `${who(g)} played for ${m.score}. Your turn.`;
}

/** A push that brings nothing new still shows something (unless a window is visible): Chromium charges pushes that
 *  show nothing against a tiny budget, iOS revokes the subscription. The game's status, silently, under its tag. */
async function quiet(g: Game | Note | undefined, pc?: Shown) {
  // iOS: every push shows a notification (DESIGN §5), one at most (`one`). A visible window takes it (Chromium waives the
  // rule then) — never a declarative push's: WebKit ends it with a notification whatever this shows.
  if (pc) { if (one(pc) && showed(pc)) return; pc.n++; }
  if (await looking() && !(await ios()) && !pc?.declarative) return;
  const full = g && 'turn' in g ? g as Game : undefined;
  // (Nothing new by the time it shows — a housekeeping push, one that opened as nothing, a stub whose catch-up found
  // nothing — so no "what's new": what the game's notification already says stays, else its status; not a "your turn"
  // one once the turn has moved on.)
  const prev = g ? (await self.registration.getNotifications({ tag: 'g:' + (g.kind === 'soak' ? 'soak' : g.id) }))[0] : undefined;
  const showing = (prev?.data as { kind?: string } | null)?.kind === 'turn' && full && full.turn !== 'me' ? undefined : prev?.body;
  await notify(g, showing || (full ? status(full) : 'No new moves in your games.'), false, true, full?.turn === 'me' && full.kind === 'friend' ? 'turn' : 'other', pc);
}

const left = (ms: number) => { const m = Math.max(1, Math.round(ms / 60e3)); return ms >= 2 * 864e5 ? `${Math.round(ms / 864e5)} days` : ms >= 2 * 3600e3 ? `${Math.round(ms / 3600e3)} hours` : m === 1 ? '1 minute' : `${m} minutes`; };

async function badge() {
  const n = (await db.all<Game>('games')).filter(g => g.kind === 'friend' && !g.declined && g.turn === 'me').length;
  try { n ? await self.navigator.setAppBadge(n) : await self.navigator.clearAppBadge(); } catch { /* unsupported */ }
}

// ---- one run: transient sockets, catch-up, outbox, pushes owed, reminders, registration ----

function transient() {
  const relays = new Map<string, Relay>();
  const get = (u: string) => { let r = relays.get(u); if (!r) relays.set(u, r = new Relay(u)); return r; };
  const tr: Transport = { publish: (u, e) => get(u).publish(e) };
  return { tr, get, close: () => { for (const r of relays.values()) r.close(); } };
}


/** DESIGN §5: every handler run catches up — every game from its head on every relay, and ntfy's cache — because a
 *  dozing Chrome for Android drops pushes that arrive while one is pending; the pushed event is only a fast path. At the
 *  Worker, its mailbox only when `mail` (the pushed event left a gap: otherwise the push is the read, later-phases §4). */
/** `pc`: the push's count (iOS: once it showed one, the run shows no more). */
/** `force`: a catch-up even within the burst window (a stub push carries no event: the catch-up is all it is). */
/** `then`: once the catch-up's news is notified (before the run's slower rest), told whether the catch-up was whole —
 *  complete answers from relays of 2 operators, and the mailbox or ntfy's cache read, in time. `inflight`: the push's
 *  own publishes still going (a dead relay holds one for its open timeout): not sent again meanwhile. */
async function run(t: ReturnType<typeof transient>, pc?: Shown, force = false, mail = false, then?: (whole: boolean) => Promise<void>, inflight?: Set<string>, reconnected = false) {
  // (By head, not by whose turn: a device that missed my other device's move still thinks it's my turn.)
  const before = await db.all<Game>('games');
  const heads = new Map(before.map(g => [g.id, g.head]));
  const ended = new Map(before.map(g => [g.id, endKey(g)]));
  const notesBefore = new Map(before.map(g => [g.id, { rematch: g.rematch, given: g.given, proposed: !!(g.flags & RF.Flag.endTheirs) }]));
  // Notified right after the catch-up: a dozing phone's maintenance window may close before the rest. (One notification
  // a push — iOS, a declarative push: none more once this push showed one, or once its event ended: checked again before
  // each claim, which the notification would otherwise lose.)
  const done = () => !!pc?.closed || (one(pc) && showed(pc));
  /** What the catch-up brought for a game, newest and most to act on first: her rematch invite (the game is over), its
   *  end or her claim (hers to announce), time she gave or her proposal to end now, her move (or Accept, the game new),
   *  her Accept with the taker to move — each by the claim its push would take. */
  type News = { key: string; text: string; kind: 'turn' | 'other' };
  const news = async (g: Game): Promise<News[]> => {
    const out: News[] = [], was = notesBefore.get(g.id);
    if (g.rematch && g.rematch !== was?.rematch && (await nextGame(g, await db.all<Offer>('offers'), await db.all<Game>('games')))?.hers)
      out.push({ key: noteKey(g.id, { rm: g.rematch }), text: rematchText(g), kind: 'other' });
    if (!g.declined && g.terminal && ended.get(g.id) !== endKey(g) && await herEnd(g)) out.push({ key: endKey(g), text: sayEnd(g), kind: 'other' });
    if (g.given && g.given !== was?.given && g.given > now()) out.push({ key: noteKey(g.id, { give: g.given }), text: giveText(g, g.given), kind: 'other' });
    if (!g.terminal && g.flags & RF.Flag.endTheirs && !was?.proposed) out.push({ key: proposeKey(g), text: proposeText(g), kind: 'other' });
    if (!g.terminal && g.turn === 'me' && heads.get(g.id) !== g.head) {
      // (Her word, as a pushed move says it: DESIGN §5 — the word brings players back. An Accept about to be turned away,
      // beyond what the invite allows: nothing.)
      const text = await sayHead(g).catch(() => null);
      if (!(text === '' && !heads.has(g.id) && g.host)) out.push({ key: notifiedKey(g.head), text: text || status(g), kind: 'turn' });
    }
    if (!heads.has(g.id) && g.host && !g.declined && g.turn === 'opp' && g.acceptKey) {
      const text = await acceptText(g);
      if (text) out.push({ key: notifiedKey(g.acceptKey[1]), text, kind: 'other' });
    }
    return out;
  };
  /** What the catch-up brought, announced: one notification a game, its newest news, every news of it claimed with it —
   *  so a second pass tells only what is newer, and never an older news over a newer one (her move after her claim).
   *  Newer than the snapshots above, taken once the push's own event was applied (so a game whose push was told still
   *  gets what came after it — her resignation after the move it pushed). `early` (the mailbox's pass, before the
   *  relays): not a game with events still waiting for one they build on — what it shows now may be what they
   *  overtake. */
  const announceOnce = async (early: boolean) => {
    for (const g of await db.all<Game>('games')) {
      if (done()) break;
      if (g.kind !== 'friend' || (early && (g.flags & RF.Flag.held || g.pending?.length))) continue;
      const told = await news(g);
      if (!told.length || done()) continue;
      let pick: News | undefined;
      for (const x of told) if (await db.claim(x.key)) pick ??= x;
      if (!pick || await focusedOn(g.id)) continue;
      pc && pc.n++;
      await notify(g, pick.text, true, false, pick.kind, pc);
    }
  };
  // (One pass at a time: the mailbox's early pass and the run's own never overlap, so `one(pc)` holds.)
  let announcing: Promise<void> = Promise.resolve();
  const announce = (early = false) => announcing = announcing.then(() => announceOnce(early), () => announceOnce(early));
  const s = await sources();
  // One catch-up covers a burst of pushes — claimed at the start.
  const go = Date.now();
  let rest: Promise<unknown> = Promise.resolve(), restDone = true, whole = true;
  if ((await db.kv.update<number>('caughtUp', v => force || (v ?? 0) < go - 30e3 ? go : undefined)) === go) {
    const refs = targets([...s.games.flatMap(g => g.relays), ...s.offers.flatMap(o => o.relays)]);
    const each: Promise<unknown>[] = [];
    // (Whole once relays of 2 operators answered whole, each counted as it answers: no grace for the others.)
    const need = Math.min(2, new Set(refs.map(r => r.op)).size);
    const relaysWhole = new Promise<boolean>(res => {
      const ops = new Set<string>();
      let left = refs.length;
      if (!left) res(true);
      for (const r of refs) {
        const p = catchUp(t.get(r.url), s, 'bg').catch(() => null);
        each.push(p);
        p.then(x => { left--; if (x?.complete) ops.add(r.op); if (ops.size >= need) res(true); else if (!left) res(false); });
      }
    });
    // (A read that fails counts as not made: -1.)
    const box = PUSH.worker ? (mail ? readMailbox('bg').catch(() => -1) : 0) : pollNtfyCache(s).catch(() => -1);
    restDone = false;
    rest = withTimeout(Promise.all([...each, box]), 15_000).catch(() => {}).then(() => { restDone = true; });
    // The news is told once relays of 2 operators answered whole (a dead one mustn't hold it) and the mailbox or ntfy's
    // cache was read — in a declarative push, in time for its 7 s; the slower relays go on meanwhile. Once either side is
    // done — the read, or relays of 2 operators after a moment's grace for the read — what came so far is told at once
    // (relays a blocked network never reaches, a dead one beside a fast one, a read that hangs, mustn't hold it), the wait
    // ending there if that told something — not for a game whose events wait for one the other side may have (my other
    // device's move under hers): announceOnce's `early`.
    const never = new Promise<boolean>(() => {});
    const tell = async () => { const before = pc?.n ?? 0; await announce(true); return (pc?.n ?? 0) > before || never; };
    const read = PUSH.worker && !mail ? undefined : Promise.resolve(box);
    const early = !read ? never : read.then(n => n >= 0 ? tell() : never);
    const byRelays = !read ? never : relaysWhole.then(async ok => ok && !(await Promise.race([read.then(() => true), sleep(300).then(() => false)])) ? tell() : never);
    // (A declarative push's 4.5 s less what came before the catch-up — a cold worker, a slow apply.)
    whole = await withTimeout(Promise.race([Promise.all([relaysWhole, box]).then(([ok, n]) => n >= 0 && ok), early, byRelays]),
      pc?.declarative ? Math.max(0, Math.min(4_500, (pc.until ?? Infinity) - Date.now())) : 15_000).catch(() => false);
  }
  // (Taken before the first pass: a relay finishing while it runs is told by the second.)
  const straggling = !restDone;
  await announce();
  await then?.(whole);
  // Timeouts settled by the clock (a concession, an unprompted claim) go out with this run's flush.
  await settleClaims().catch(() => {});
  // Acks of what arrived, and own events not yet on enough relays — under way beside the rest: a dead relay holds a
  // publish for its open timeout, and a worker may be stopped soon after its push's event ended.
  const flushed = withTimeout(flush(t.tr, randomHex(8), reconnected, true, inflight), 10_000).catch(() => {});
  await withTimeout(pushAll(reconnected), 15_000).catch(() => {});
  await closeStale().catch(() => {});
  await parkAll({ ifAvailable: true }).catch(() => {});
  // The fallback's generic notification has served once the run is done and something else shows (its game was
  // notified, or a status) — never when it is the push's only one.
  if ((pc?.n ?? 1) > 0) for (const n of await self.registration.getNotifications({ tag: PENDING })) n.close();
  // (Not waiting for a subscription being made: a push came by one, and a new one is registered when it comes. Only with
  // permission granted: a Background Sync wakes this run without it, and a refused subscribe would block it later.)
  if (await self.registration.pushManager?.permissionState({ userVisibleOnly: true }).catch(() => 'denied') === 'granted')
    await register(self.registration, { wait: 0 }).catch(() => {});
  else await registerMailbox().catch(() => {});
  await badge();
  send({ t: 'changed' });
  await flushed;
  // The slower relays last (a dead one takes its open timeout, the catch-up its 15 s): what only they brought is told
  // (where this push may still show more), acked and parked for once they're done, while the worker lives.
  if (straggling) {
    await rest;
    await announce();
    await withTimeout(flush(t.tr, randomHex(8), false, true, inflight), 10_000).catch(() => {});
    await parkAll({ ifAvailable: true }).catch(() => {});
    await badge();
    send({ t: 'changed' });
  }
}


/** Three pushes in a row on one of my topics that open as nothing (someone knows the topic, not the keys): that topic
 *  rotates (its counter moves on, DESIGN §5). A new player topic reaches opponents in my next acks; a new link topic
 *  breaks the first push of links already shared (relays still deliver). */
async function garbage(topic: string, bad: boolean) {
  const key = 'garbage:' + topic;
  if (!bad) { if (await db.kv.get(key)) await db.del('kv', key); return; }
  if ((await db.kv.update<number>(key, v => (v ?? 0) + 1))! < 3) return;
  await db.del('kv', key);
  // Either topic rotates (DESIGN §5); the old one stays registered for a week, so outstanding invites still push.
  const which = topic === await myTopic('topic') ? 'topic' as const : topic === await myTopic('link') ? 'link' as const : null;
  if (!which) return;
  // The old topic stays registered for a week: opponents push to it until my next ack names the new one.
  await db.kv.update<{ t: string; until: number }[]>('oldTopics', v => [...(v ?? []).filter(x => x.until > Date.now()), { t: topic, until: Date.now() + 7 * 864e5 }]);
  await db.kv.update<number>(which + 'N', v => (v ?? 0) + 1);
  const fresh = await myTopic(which);
  if (which === 'topic') for (const g of await db.all<Game>('games')) { if (g.myTopic) await db.update<Game>('games', g.id, c => c && { ...c, myTopic: fresh }); }
  await db.log({ ev: 'topic rotated', kind: which, msg: 'pushes nothing could open' });
  await register(self.registration, { force: true }).catch(() => {});
}

// ---- push ----

interface NtfyPush { event?: string; message?: { id?: string; event?: string; topic?: string; message?: string } }

async function onPush(outer: NtfyPush, pc: Shown) {
  const t0 = Date.now();
  // (Everything this push shows counts in pc.)
  const note = async (g: Note | undefined, body: string, renotify: boolean, silent?: boolean, kind?: 'turn' | 'other') => {
    if (one(pc) && showed(pc)) return;
    pc.n++;
    return notify(g, body, renotify, silent, kind, pc);
  };
  // A push that brings nothing to say shows the game's status — with one notification a push (iOS, a declarative push)
  // once decided (below), after the catch-up where there is one, which may bring what the status would miss (her move
  // built on an event this one lacked).
  const settle = (g: Game | Note | undefined) => one(pc) ? void (pc.later ??= { g }) : quiet(g, pc);
  await loadClock();
  for (const c of await windows()) if (c.visibilityState === 'visible') c.postMessage({ t: 'push' });
  // ntfy's housekeeping: a subscription unrefreshed for weeks. Refreshed; it shows what any push that brings nothing
  // shows (game-like text only: DESIGN §5).
  if (outer.event === 'subscription_expiring') {
    await register(self.registration, { force: true });
    await quiet(undefined, pc);
    return;
  }
  const msg = outer.message ?? {};
  // A stub — or, in a declarative push, no message at all: an event too large for Apple's cap that not even its stub fit
  // (the Worker's notification data then carries none) — only says "look": a catch-up, the Worker's mailbox read with it.
  const bare = STUB.test(msg.message ?? '') || (!!pc.declarative && !msg.message);
  const topic = msg.topic ?? '';
  const games = await db.all<Game>('games');
  // One topic serves every game: it names a game only when there is just one (else the texts stay generic).
  const onTopic = games.filter(g => g.myTopic === topic && !g.declined);
  const byTopic = onTopic.length === 1 ? onTopic[0] : undefined;
  let gap = false;
  let kind = msg.event ?? outer.event ?? 'message';
  let routed: Awaited<ReturnType<typeof route>> = null;
  let elsewhere = false;
  if (kind !== 'message') {
    // message_delete, message_clear…: never "moved" (DESIGN §5 handler order).
    await settle(byTopic);
  } else if (SLOT.test(msg.message ?? '')) {
    // A timer message firing (DESIGN §5): what it means comes from this device's state now, not from the message.
    kind = 'timer';
    const g = await timerGame(msg.message!);
    // (Whatever it says, the message parked under my slot is gone: a pass parks again what is still to say — a claim
    // notice that came early among it, timers.ts covered.)
    if (g?.parks?.me && g.parks.me.at > now()) await db.update<Game>('games', g.id, c => c?.parks?.me ? { ...c, parks: { ...c.parks, me: { ...c.parks.me, at: now() } } } : undefined);
    const tc = await timeControl(g);
    // The park record of this device, else (another of my devices parked it) the reminder recomputed from the state.
    const r = g && reminder(g, tc, await quietHours());
    const p = g?.parks?.me?.end ? g.parks.me : r ? { target: r.at, end: r.end, bank: r.bank } : undefined;
    const out = g && oppDeadline(g);
    if (g && await focusedOn(g.id)) { if (one(pc)) await settle(g); else pc.n++; }   // the game is on screen: nothing to show (one a push: its status)
    else if (g && g.turn === 'me' && p?.end && p.target <= now() + 10 * 60e3 && p.end > now()) {
      // The reminder this message was parked for, however late it arrives (deep Doze); the next one is parked by
      // this run.
      await note(g, p.bank ? `${left(p.end - now())} of time bank left for you to play in the game with ${whoIn(g)}.` : `${left(p.end - now())} left for you to play in the game with ${whoIn(g)}.`, true);
      await db.update<Game>('games', g.id, c => c && { ...c, reminded: p.end });
    } else if (g && g.turn === 'me' && p?.end && p.end <= now() && !g.terminal) {
      // The reminder came after its deadline (deep Doze): the time is up only past the whole deadline (the referee's,
      // bank included); between the limit and it, the bank's time left.
      await note(g, g.deadline && g.deadline <= now() ? `You ran past the time limit with ${whoIn(g)}, and can still play.` : `${left(g.deadline - now())} of time bank left for you to play in the game with ${whoIn(g)}.`, true, false, 'other');
    } else if (g && out && Math.floor(now() / 1000) * 1000 > out && now() > (g.snoozed ?? 0) && !g.terminal) {
      // DESIGN §7: her time is up as this device counts it (the referee's deadline): the game offers the claim —
      // never "she ran out of time"; not while time I gave her runs (the game offers none then). Only once the game
      // offers it (App.tsx GameView: from the deadline's next second): one that comes early is parked again for then.
      await note(g, `${who(g)} ran past the time limit: you can claim the win.`, true, false, 'other');
    } else await settle(g);
  } else {
    // 1. Verify, route and apply with the game's referee (bounded): what the notification says comes from what the
    //    event did — the referee's word and score, the game's end — so nothing is said of a move it refuses.
    let timedOut = false, localFail = false;
    let res: Awaited<ReturnType<typeof applyRouted>> | null = null;
    let before: Game | undefined;
    const stub = bare;
    if (!stub) {
      // Garbage is a payload that isn't a correctly signed event; a valid event for a game this device doesn't hold
      // (another device of mine, a restored identity) is not (DESIGN §5). A local failure (the referee not loading,
      // IndexedDB) says nothing about the sender.
      let bad = false;
      try {
        routed = await withTimeout((async () => {
          let ev: unknown;
          try { ev = JSON.parse(msg.message ?? ''); } catch { bad = true; return null; }
          if (!verify(await referee(), ev as NostrEvent)) { bad = true; return null; }
          return route(ev);
        })(), 3000);
      } catch (e) { if ((e as Error)?.message === 'timeout') timedOut = true; else localFail = true; }
      // The link topic is in plain sight in every invite: there anything but an Accept for a stored Offer counts too,
      // so a flood of validly signed junk still rotates it (DESIGN §5).
      if (!bad && !timedOut && !localFail && topic === await myTopic('link') && !routed?.offer && !routed?.game?.host) bad = true;
      if (!timedOut && !localFail) await garbage(topic, bad).catch(() => {});
      // A valid event that routes nowhere: a game (or invite) of mine this device doesn't hold yet.
      elsewhere = !bad && !timedOut && !localFail && !routed && !!msg.message;
      if (routed) {
        before = routed.game;
        try { res = await withTimeout(applyRouted(routed, 'push', undefined), 4000); }
        catch (e) { timedOut = true; if ((e as Error)?.message !== 'timeout') console.warn('apply', e); }
      }
    }
    // 2. Notify. Only the first handler to claim an event alerts (a backstop brings the same event again; the per-game
    //    tag makes it replace, silently).
    if (routed && res) {
      const gid = res.game;
      const g = await db.get<Game>('games', gid);
      // (No game yet — an event of a taker's ahead of its Accept, routed to my invite: `gid` is the invite's, no game's,
      // so nothing shown names it.)
      const n: Note | undefined = g && { id: gid, kind: g.kind, nick: g.nick };
      const a = res.applied;
      const client = await focusedOn(gid);
      const fresh = res.r === 'applied' && !!a?.fresh && !routed.mine;
      // (A duplicate — a page applied it first, so the state is already past it, though acking it may still write: her
      // note is said from its payload, read anew; her move at the head as the view has it; an end she brought — her
      // resignation, decline, claim: a duplicate's Applied carries no type — by the game as it stands, once per end.)
      const dup = res.r === 'dup' || !a?.fresh;
      const text = !g || !a ? '' : !dup ? await say(g, a, before) : routed.mine ? ''
        : a.type === RF.Type.note ? await sayNote(g, a.app) : routed.e.id === g.head && !g.terminal ? await sayHead(g)
        : g.terminal && await herEnd(g) ? sayEnd(g)
        : g.flags & RF.Flag.endTheirs ? proposeText(g) : '';
      if (client) { client.postMessage({ t: 'push', game: gid }); if (one(pc)) await settle(g ?? n); else pc.n++; }
      else if (n?.kind === 'soak' && fresh && a?.type === RF.Type.note) {
        await note(n, 'A practice move arrived.', false, true);
        // The soak measures push → specific notification (DESIGN §14): the next receipt carries it.
        await db.kv.set('notifyMs:' + gid, Date.now() - t0);
      }
      // (A duplicate still alerts if nothing did: a hidden page applies live events but shows nothing — the per-event
      // claim decides, not freshness.)
      // (One waiting for an event it builds on: its catch-up says what's new, the status only if it can't.)
      else if (routed.mine || !a || !text || g?.declined) { if (res.r === 'gap' || a?.held) pc.later ??= { g: g ?? n }; else await settle(g ?? n); }
      // (Only turns are 'turn' notifications: run() closes those once the turn moved on; an end or a claim stays.)
      else {
        // (An end is said once per end, whichever of her events brought it: a late copy of another can't say it again.)
        // (Her note by what it says, as the catch-up's announcement claims it: one alert whichever path brings it first.)
        // (Her proposal to end now by its position, as the catch-up's and a visible page's claim it.)
        const end = !!g?.terminal && text === sayEnd(g);
        const nk = a.type === RF.Type.note ? noteKey(gid, readNote(a.app)) : text === proposeText(g!) ? proposeKey(g!) : '';
        const first = await db.claim(end ? endKey(g!) : nk || notifiedKey(routed.e.id));
        if (!first && !fresh) await settle(g ?? n);
        else await note(n, text, first, !first, g!.turn === 'me' && !g!.terminal ? 'turn' : 'other');
      }
      // (A pushed event that waits for one it builds on: the catch-up fetches the gap, whatever the burst window.)
      if (res.r === 'gap' || a?.held) gap = true;
    } else if (routed && timedOut && !routed.mine) {
      const g = routed.game;
      await note(g, g ? `${who(g)} played in your game.` : 'Someone joined a game you started.', true, false);
    } else if ((timedOut || localFail) && !routed?.mine) await note(byTopic, byTopic ? `${who(byTopic)} played in your game.` : 'Your opponent played in your game.', true, false);
    else if (elsewhere) await note(undefined, 'Someone played in a game from your other device.', true, false);
    else if (!stub) await settle(byTopic);
  }
  const look = kind === 'message' && bare;
  let decided = false;
  // (This push's publishes, once: one held by a dead relay isn't sent again by the run's flush meanwhile.)
  const inflight = new Set<string>();
  const t = transient();
  /** What this push shows, decided (once): a status still owed — kept for after the catch-up (one notification a push, a
   *  gap's), or a stub's that found nothing (it only said "look"); for a stub or a gap whose catch-up wasn't `whole` in
   *  time, not a status saying nothing happened but the generic text, under its game's tag (the run's end closes the
   *  fallback's) — in a declarative push the Worker's, by showing nothing — then the badge (WebKit takes a declarative
   *  push's with its notification), then its acks (the mover's "Delivered" waits on them; briefly — WebKit may suspend
   *  the worker once a declarative push's event ends), and a declarative push's event ends (handlePush). */
  const decide = async (whole = true) => {
    if (decided) return;
    decided = true;
    // (On iOS a fallback already up is this push's one; elsewhere what is shown now replaces it.)
    if (pc.n === 0 && (pc.later || look) && !(one(pc) && pc.fallback)) {
      const l = pc.later ? pc.later.g : byTopic;
      if (whole || !(gap || look)) await quiet(l && 'turn' in l ? (await db.get<Game>('games', l.id)) ?? l : l, pc);
      else if (!pc.declarative) { pc.n++; if (!(await looking()) || await ios()) await notify(l, 'A move in one of your games.', false, false, 'other', pc); }
    }
    await badge();
    await withTimeout(flush(t.tr, randomHex(8), false, true, inflight), 2_000).catch(() => {});
    pc.decided?.();
  };
  try {
    // A push that showed something is decided now, and the timers parked, before the catch-up that may take seconds
    // (Firefox ends worker events at ~30 s; Doze windows are short). Otherwise what it shows — a status, a stub's or a
    // gap's — waits for what the catch-up brings, and the run parks after deciding.
    if (pc.n > 0) {
      await decide();
      if (routed) await withTimeout(parkAll({ ifAvailable: true, wait: false }), 8_000).catch(() => {});
    }
    await run(t, pc, gap || look, gap || look, decide, inflight);
    // (A game of my other device's: brought here now, so her next move is told as any.)
    if (elsewhere) await withTimeout(indexSync(), 15_000).catch(() => {});
    if (routed) await withTimeout(republish(routed.e, t), 10_000).catch(() => {});
    // The self-index (DESIGN §5): a game that began or ended here has its record written now, not at the next open (my
    // other device and a restore would wait for it) — last, with no page open (an open one writes its own).
    if (!(await self.clients.matchAll({ type: 'window' })).length) await withTimeout(writePass(20, true), 15_000).catch(() => {});
    // (An ack a slow relay still holds — decide()'s flush gave up waiting at 2 s — isn't cut by closing its socket.)
    await drained(inflight, Date.now() + 8_000);
  } finally { t.close(); }
  await db.log({ ev: 'push handler', kind, msg: `${Date.now() - t0} ms` });
}

/** A pushed event (from a page that died before publishing, a backstop) is published from here, byte-identical, to the
 *  game's relays that a query shows lack it (DESIGN §5), within this device's caps. */
async function republish(e: NostrEvent, t: ReturnType<typeof transient>) {
  const x = await route(e);
  const g = x?.game;
  if (!g) return;
  const missing = (await Promise.all(targets(g.relays).map(async r => {
    const q = await t.get(r.url).query([{ ids: [e.id] }], 4000).catch(() => null);
    return q?.complete && !q.events.length ? [r.url] : [];
  }))).flat();
  let ok = 0;
  for (const u of missing) {
    if (!(await allow('relay', u))) continue;
    const r = await t.tr.publish(u, e);
    if (!/^error:/.test(r.msg)) await spent('relay', u);
    ok += Number(r.ok);
  }
  if (missing.length) await db.log({ game: g.id, ev: 'republished', hash: e.id, msg: `${ok} of ${missing.length} relays lacking it` });
}

/** The longest a declarative push's event lasts (handlePush): inside WebKit's 10 s. */
const DECIDE = 7000;
/** What push.ts sends for an event over the payload cap. */
const STUB = /^id:[0-9a-f]{64}$/;
/** A timer message's body when it isn't a backstop (timers.ts `slot`). */
const SLOT = /^t[A-Za-z0-9_-]{22}$/;

/** The game whose own timer message this is, by its slot alone (a keyed tag only the game's two players compute): it may
 *  come on a player topic rotated since it was parked, still registered for its week. */
async function timerGame(seq: string): Promise<Game | undefined> {
  for (const g of await db.all<Game>('games')) if (g.state && await slot(g, 'me').catch(() => '') === seq) return g;
}

/** DESIGN §5: the push handler notifies first — the generic notification raced against ~2 s, and again in `finally` if
 *  nothing was shown, so no await (IndexedDB, the referee, decrypt, a re-registration) or throw leaves a push silent. */
async function handlePush(e: PushEvent) {
  // The Worker's pushes are also Declarative Web Push (DESIGN §4: `web_push` 8030, mutable). WebKit 18.4+ hands such a
  // push over as the notification it proposes — the message in its `data`, the event's own `data` null (WebKit
  // PushEvent.cpp) — and shows that one unless this handler shows one, so none of ours is added then (a generic one
  // would only replace the Worker's text with less). Elsewhere, and in older WebKit, the push is the JSON itself.
  const proposed = (e as PushEvent & { notification?: Notification }).notification;
  const pc: Shown = { n: 0, declarative: !!proposed, until: proposed ? Date.now() + DECIDE - 1500 : undefined };
  let outer: NtfyPush = {};
  try { const raw = e.data ? e.data.json() : proposed?.data; outer = (typeof raw === 'string' ? JSON.parse(raw) : raw) ?? {}; } catch { /* not ntfy's JSON */ }
  const decided = new Promise<void>(r => { pc.decided = r; });
  const work = onPush(outer, pc).catch(err => db.log({ ev: 'push handler', msg: `error ${(err as Error)?.name ?? ''}: ${(err as Error)?.message ?? err} ${String((err as Error)?.stack ?? '').slice(0, 300)}` }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (proposed) {
    // WebKit shows a declarative push's notification — ours, or the Worker's — only once every waitUntil promise has
    // settled, and counts the event over after 10 s (2 s without its process termination delay: SWServer.cpp
    // defaultTerminationDelay, ServiceWorkerThread.cpp, read 2026-12-25): the event ends once what this push shows is
    // decided (onPush), or at DECIDE; the rest of the run (the ack, the catch-up) goes on while the worker lives.
    await Promise.race([work, decided, new Promise<void>(r => { timer = setTimeout(r, DECIDE); })]);
    clearTimeout(timer);
    // (Ours or the Worker's, this push's one notification is shown now: whatever the rest of the run finds says no more.)
    pc.n ||= 1;
    pc.closed = true;
    return;
  }
  const owed = () => pc.n === 0 && !pc.fallback;
  // iOS shows exactly one notification per push and never replaces a same-tag one (WebKit 258922): there the generic
  // one only past ~10 s (an IndexedDB that hangs, WebKit 283793, must not leave the push silent: three such and WebKit
  // revokes the subscription; how long iOS lets a push handler run is unmeasured — recheck at the iPhone test), and
  // nothing after it. (Cancelled once the handler is done: the event isn't held open for nothing.)
  let shown: Promise<void> | undefined;
  timer = setTimeout(() => { if (owed()) { pc.fallback = true; shown = generic(); } }, IOS_UA ? 10_000 : 2000);
  // The event ends once what this push shows is decided, its ack sent; the rest goes on while the worker lives (Chrome: 30 s
  // more). Chrome hands a worker its next push only once this one's event has ended — another game's move would wait out the
  // timers' 5 s, a silent relay's 15 — and looks then for a notification of ours: none up (swiped away meanwhile), nor the
  // app in sight, it posts its own, "This site has been updated in the background" (PROBES.md 2026-12-29).
  await (IOS_UA ? work : Promise.race([work, decided]));
  clearTimeout(timer);
  if (owed()) { pc.fallback = true; await generic(); }
  await shown;
}

self.addEventListener('push', e => e.waitUntil(handlePush(e)));

// ---- a page's flush ----

/** The last flush asked for, done or not (`sync` waits for it). */
let flushing: Promise<unknown> = Promise.resolve();

/** The page signed, wrote the outbox and published; `hidden`: it is going away, so this worker also publishes (its
 *  sockets may die with it). */
async function onFlush(hidden: boolean, reconnected = false) {
  await loadClock();
  // (A "your turn" its move just answered: closed first — a page closed at once hadn't the time.)
  await closeStale().catch(() => {});
  // (If the app closed during a brief dead zone, retry every 5 s for ~100 s while an unanswered push or relay error
  // remains: Chrome's Background Sync otherwise waits 5 min, and Firefox has none.)
  for (const from = Date.now(); ; reconnected = true) {
    const t = hidden ? transient() : null, inflight = new Set<string>(), t0 = Date.now();
    try {
      // (The push beside the relays, not behind the slowest: a relay a blocked network never reaches holds its open timeout.)
      await Promise.all([t && withTimeout(flush(t.tr, randomHex(8), reconnected, true, inflight), 20_000).catch(() => {}), pushAll(reconnected)]);
      // The backstop goes once the move is on relays (DESIGN §5): parked from here too, for a page closed at once.
      await parkAll({ ifAvailable: true }).catch(() => {});
      send({ t: 'changed' });
      await drained(inflight, t0 + 20_000);
    } finally { t?.close(); }
    if (!hidden || Date.now() - from > 100e3 || await looking()) return;
    const retryable = (await db.all<OutEntry>('outbox')).some(x => !x.offlineAt && now() - x.created < 600e3 && (
      (!x.done && !x.worker && Object.values(x.relays).some(r => !r.ok && /^error:/.test(r.msg ?? '')))
      || (pushOwed(x) && (!x.push?.tries?.length || x.push.tries.at(-1)!.status === 0))));
    if (!retryable) return;
    await sleep(5000);
  }
}

/** The publishes still in flight past the success rule, waited for until `until` (closed before, they'd go unrecorded
 *  and be asked again by the next page). */
async function drained(inflight: Set<string>, until: number) {
  while (inflight.size && Date.now() < until) await sleep(250);
}

/** A move confirmed on a page and waiting for even luck's bit (DESIGN §6b, intent.ts): once its page lets go of it — done,
 *  or gone (swiped away; WebKit stops a worker ~10 s after its page closes: PROBES.md 2026-10-25, so this starts at
 *  once) — what is left is signed here with a plain draw and sent at once (held, the device offline, its next open sends
 *  it). Signed or not, what the page committed goes out too (a page that died right after its commit). */
async function onIntent(game: string, at: number) {
  await loadClock();
  const signed = await awaitIntent(game, at).catch(e => { db.log({ game, ev: 'intent', msg: 'not signed here: ' + String(e).slice(0, 100) }); return false as const; });
  // (Not signed here: the page signed, and publishes and pushes itself — unless it died right after committing.)
  if (!signed) { if (!(await windows()).length) await onFlush(true); return; }
  send({ t: 'changed', game });
  // (Her turn now: the badge counts one game fewer.)
  await badge();
  // (Held: the device is offline — its next open sends it, after a catch-up.)
  if (signed === 'held') return;
  await onFlush(true);
}

self.addEventListener('message', e => {
  const m = e.data as { t?: string; hidden?: boolean; reconnected?: boolean; force?: boolean; fresh?: boolean; retry?: boolean; also?: unknown; game?: unknown; at?: unknown };
  if (m?.t === 'intent' && typeof m.game === 'string' && typeof m.at === 'number') e.waitUntil(onIntent(m.game, m.at));
  // (`also`: unfinished games' own tables that aren't this build's — an older accounting module and leave table.)
  if (m?.t === 'precache-later' && __PRECACHE_LATER__.length) e.waitUntil(precache([...__PRECACHE_LATER__, ...(Array.isArray(m.also) ? m.also : []).filter((u: unknown) => typeof u === 'string' && /^(e|d)\/[0-9a-f]{64}\/[\w.-]+$/.test(u))], true));
  if (m?.t === 'flush') e.waitUntil(flushing = onFlush(!!m.hidden, !!m.reconnected));
  if (m?.t === 'test') e.waitUntil(test().then(() => 'ok', x => String((x as Error)?.message || (x as Error)?.name || x)).then(s => e.ports[0]?.postMessage(s)));
  // (The new player's registration: its push subscription where pushes are allowed, else — at the Worker — its mailbox.)
  if (m?.t === 'identity') {
    resetIdentity();
    e.waitUntil((async () => {
      if (await self.registration.pushManager?.permissionState({ userVisibleOnly: true }).catch(() => 'denied') === 'granted') await register(self.registration, { force: true, hold: keepFor(e) }).catch(() => null);
      else await registerMailbox(true).catch(() => null);
      send({ t: 'changed' });
    })());
  }
  // (Pages hear of it only when a registration changed: app.ts topicsChanged reads every 'changed'. `fresh`, `retry`: a
  // player's "set up notifications again", App.tsx setUpAgain.)
  if (m?.t === 'register') e.waitUntil((async () => {
    const at = async () => `${(await db.kv.get<RegState>('reg'))?.at}:${(await db.kv.get<RegState>('mailReg'))?.at}`;
    const before = await at();
    await register(self.registration, { force: !!m.force, fresh: !!m.fresh, retry: !!m.retry, hold: keepFor(e) }).catch(() => null);
    if (await at() !== before) send({ t: 'changed' });
  })());
});

/** A slow subscription's late registration kept inside the event that asked for it (a minute at most: a fresh profile's
 *  first took over 30 s), so the worker isn't stopped before it. */
const keepFor = (e: ExtendableEvent) => (late: Promise<unknown>) => e.waitUntil(withTimeout(late, 60_000).catch(() => {}));


/** The network is back after something was signed without it (games.ts handOver): out it goes, the app open or closed.
 *  Rejected while any of it is left — not on relays, or (for a day: her endpoint may be gone for good) not pushed: Chrome
 *  tries again some minutes later, three times in all. */
self.addEventListener('sync', (e => {
  const left = async () => (await db.all<OutEntry>('outbox')).some(x => !x.done || (pushOwed(x) && now() - x.created < 864e5));
  (e as ExtendableEvent).waitUntil((async () => {
    // (Asked for on every commit and hide, and with a network it comes at once: a visible page finishes its own publish
    // first, and a hiding page's own flush usually leaves nothing.)
    await flushing.catch(() => {});
    await loadClock();
    for (let i = 0; i < 10 && await looking() && await left(); i++) await sleep(500);
    if (!(await left())) return;
    const t = transient();
    try { await run(t, undefined, true, false, undefined, undefined, true); } finally { t.close(); }
    if (await left()) throw new Error('not out yet');
  })());
}) as EventListener);

self.addEventListener('pushsubscriptionchange', (e => {
  (e as ExtendableEvent).waitUntil(register(self.registration, { resubscribe: true, force: true, hold: keepFor(e as ExtendableEvent) }));
}) as EventListener);

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const game = (e.notification.data as { game?: string } | null)?.game;
  const url = new URL(game ? '/#/g/' + game : '/', self.location.origin).href;
  // (The app's own pages: another file of the site left open in a tab, the licence notices, can't show the game.)
  const pages = async () => (await windows()).filter(w => new URL(w.url).pathname === '/');
  e.waitUntil((async () => {
    let c: WindowClient | undefined = (await pages())[0];
    // The page routes itself (navigate() works only on clients this worker controls); told first so a waiting update
    // reloads at the game's hash rather than the previous screen.
    if (c) { c.postMessage({ t: 'open', game }); await c.focus(); }
    // (Firefox for Android comes up on the tab last shown, another site's too: Fenix ignores a page's focus request —
    // GeckoEngineSession.kt onFocusRequest, read 2026-12-27; recheck when it does something. So a page of ours that comes
    // into sight is told, else the game gets a tab of its own.)
    if (c && /Android.*Firefox\//.test(UA)) {
      const inSight = async () => (await pages()).find(w => w.visibilityState === 'visible');
      for (let i = 0; !(c = await inSight()) && i < 10; i++) await sleep(150);
      c?.postMessage({ t: 'open', game });
    }
    if (!c) await self.clients.openWindow(url);
  })());
});

// Warm the referee early: a push handler's decrypt must fit in its 3 s budget (network builds only).
if (NETWORK) referee().catch(() => {});
