// Page runtime: the service-worker registrations, the page's relay pool, the visible bit, the hide hand-off, the
// notification permission flow, badge, persistence.
import * as db from './db';
import { on, send, retire } from './bus';
import { loadClock, sampleClock, now } from './clock';
import { NETWORK, IN_APP, PUSH, noPushHere } from './config';
import { Pool } from './net';
import { handOver, registerPush, shorten, ownTables } from './games';
import { parkAll } from './timers';
import { over, type Game, type Offer } from './model';
import * as RF from '../../crates/referee/js/referee.ts';
import { unb64url, hex, sleep } from './util';
import { refFor } from './apply';
import type { NostrEvent } from './referee';
import { incoming, settleClaims } from './apply';
import { referee, refereeFor } from './referee';
import { identity, noSubscription } from './keys';
import { writePass } from './selfindex';
import { topics, registerMailbox, underWay, WORKER_FORGOT, type RegState } from './register';
import { completeLeftovers, closeStale } from './intent';
import { readMailbox, MAIL_STALE } from './sync';

export const IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export let pool: Pool;

/** Asked in context and synchronously in the click (Firefox and Safari drop the user activation across awaits). On
 *  Android's non-blocking prompt (Chrome 155+) 'default' means undecided: the UI offers it again in context. */
export function askNotifications(): Promise<NotificationPermission> {
  if (!('Notification' in window)) return Promise.resolve('denied');
  // Nothing to ask for where this build can't push (the banner says so).
  if (noPushHere(navigator.userAgent)) return Promise.resolve(Notification.permission);
  db.kv.set('permAsked', Date.now());
  return Notification.requestPermission().then(p => {
    // Persistent storage right after a yes (Firefox asks for it too; on later loads it isn't asked again).
    if (p === 'granted') { navigator.storage?.persist?.().catch(() => {}); granted().catch(() => {}); }
    send({ t: 'changed' });
    return p;
  });
}

async function granted() {
  // On load and on a grant: forced (ntfy may have dropped this browser's topics; a minute's floor).
  await registerPush(true);
}

export async function badge() {
  const n = (await db.all<Game>('games')).filter(g => g.kind === 'friend' && g.turn === 'me').length;
  document.title = n ? `(${n}) Rejoinder` : 'Rejoinder';
  try { n ? await navigator.setAppBadge?.(n) : await navigator.clearAppBadge?.(); } catch { /* unsupported */ }
}

/** The browser's install prompt, kept for an "Install" button: installed web apps escape Chrome's engagement-based
 *  permission revocation, so installing is part of the Android notification flow (DESIGN §5). */
type InstallPrompt = Event & { prompt(): Promise<void>; userChoice: Promise<{ outcome: string }> };
let installPrompt: InstallPrompt | null = null;
const installListeners = new Set<() => void>();
export const canInstall = () => !!installPrompt;
/** The host serves another build than this page (a deploy or rollback): pages run the old code until reloaded. */
let updateReady = false;
const updateListeners = new Set<() => void>();
export const updated = () => updateReady;
export function onUpdate(f: () => void) { updateListeners.add(f); return () => updateListeners.delete(f); }
/** Why not to reload into it just now (`intoUpdate`): a puzzle’s placed tiles, a blank’s letter or an exchange being chosen, a move going out (ui/Board.tsx),
 *  text typed and not sent, or the recovery phrase on screen. */
export const holdReload = new Set<object>();
const held = () => holdReload.size > 0 || !!document.querySelector('ol.phrase') || [...document.querySelectorAll<HTMLInputElement>('input:not([type], [readonly])')].some(i => i.value);
export const installed = () => matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;
/** iOS Safari outside an installed app: ITP wipes its storage after 7 days without a visit (DESIGN §7b). */
export const iosBrowser = () => IOS && !installed();
export function onInstallChange(f: () => void) { installListeners.add(f); return () => installListeners.delete(f); }
export async function install() {
  const p = installPrompt;
  if (!p) return;
  await p.prompt();
  await p.userChoice;
  installPrompt = null;
  installListeners.forEach(f => f());
}

// ---- hide hand-off ----

let handedOff = false;

/** Hiding: the worker publishes (this page's sockets may die with it) and pushes whatever is left. */
function goingAway() {
  if (handedOff) return;
  handedOff = true;
  handOver(true);
}


export async function boot(shared?: string) {
  // Page errors go to the log "Report a problem" shows (Firefox and WebKit omit the message from Error.stack).
  const told = (x: unknown) => { const s = (x as Error | undefined)?.stack, m = String(x); return (!s ? m : s.startsWith(m) ? s : m + '\n' + s).slice(0, 400); };
  addEventListener('error', e => { db.log({ ev: 'error', msg: e.error ? told(e.error) : (String(e.message) + (e.filename ? ` (${e.filename.split('/').pop()}:${e.lineno}:${e.colno})` : '')).slice(0, 400) }); });
  addEventListener('unhandledrejection', e => { db.log({ ev: 'error', msg: 'unhandled: ' + told(e.reason) }); });
  addEventListener('beforeinstallprompt', e => { e.preventDefault(); installPrompt = e as InstallPrompt; installListeners.forEach(f => f()); });
  // A new build: the installed app is resumed, not navigated, so it checks on every return and says so when one is
  // waiting (Home offers the reload; a game in progress isn't interrupted).
  // (Not when this page is the build served now: a first visit, or the first open after a deploy — navigations go to the
  // network first, so the page is new before its worker is.)
  let controlled = !!navigator.serviceWorker?.controller, cached = false;
  const look = async () => {
    const src = document.querySelector('script[type=module]')?.getAttribute('src');
    const served = src ? await fetch('/', { cache: 'no-store' }).then(r => r.ok ? r.text() : '').catch(() => '') : '';
    if (!served || served.includes(src!) || !/\/assets\/[\w.-]+\.js/.test(served) || updateReady) return;
    updateReady = true; updateListeners.forEach(f => f());
  };
  navigator.serviceWorker?.addEventListener('controllerchange', () => {
    // An update's worker precaches `assets/*` in install, not new tables or older games' pinned tables: asked for here
    // so offline play survives it (not a first visit's: Home and the game screen ask for those, off tap-to-rack).
    if (NETWORK && controlled) {
      Promise.all([navigator.serviceWorker.ready, ownTables()]).then(([r, also]) => r?.active?.postMessage({ t: 'precache-later', also })).catch(() => {});
    }
    cached ||= controlled;
    controlled = true;
    look();
  });
  /** Back in the app with a newer build waiting: into it now, once its worker has its files cached, unless something
   *  would be lost — or offline, where that build's engine may not have arrived yet. Whether it reloads. */
  let reloading = false;
  const intoUpdate = () => { if (reloading || !updateReady || !cached || navigator.onLine === false || held()) return false; reloading = true; location.reload(); return true; };
  // (Asked for a screen meanwhile — the notification tapped to come back, a link: reloaded at that address.)
  addEventListener('hashchange', e => { if (reloading) { e.stopImmediatePropagation(); location.reload(); } });
  addEventListener('pageshow', e => { if ((e as PageTransitionEvent).persisted) intoUpdate(); });
  // The worker can't see hash routes (Client.url doesn't follow them): asked, the page says which screen it shows.
  navigator.serviceWorker?.addEventListener('message', e => { if ((e.data as { t?: string })?.t === 'which') e.ports[0]?.postMessage({ hash: location.hash }); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || intoUpdate()) return;
    // (Also register if none exists yet — e.g. the initial registration failed during a deploy rollout.)
    navigator.serviceWorker?.getRegistration('/').then(r => r ? r.update() : navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' })).catch(() => {});
    // (The host's page may have moved on since this page loaded — a deploy, a rollback, or an earlier check answered by the old build.)
    if (!updateReady) look();
  });
  addEventListener('online', () => { if (!updateReady) look(); });
  // P0a (no network): only the app's own service worker, for offline play; no identity, push or sockets. (A worker is
  // never unregistered because an update fetch failed — a 404 or 451 from a host must not take the app off a phone.)
  if (!NETWORK) {
    await navigator.serviceWorker?.register('/sw.js', { scope: '/', updateViaCache: 'none' }).catch(e => console.warn('sw', e));
    return;
  }
  // (This build's worker says it too, as it takes over; here for a tab that holds the database already.)
  retire();
  // (A storage failing as the app opens, a full device's, is waited for: a page that stopped here would never connect.)
  let waited = false;
  while (!(await loadClock().then(() => true, () => false))) { waited = true; await sleep(1000); }
  if (waited) send({ t: 'changed' });
  sampleClock().catch(() => {});
  referee().catch(() => {});
  // The identity (from a new recovery-phrase seed) is made from the moment the app loads — except in an in-app browser,
  // whose storage the player would lose (the invite page sends them to the system browser).
  if (!IN_APP(navigator.userAgent)) identity().then(() => db.onReopen(() => { db.kv.get('identity').then(v => { if (!v) location.reload(); }, () => {}); }), e => console.warn('identity', e));
  if ('serviceWorker' in navigator) {
    // One registration, the app's own scope (DESIGN §5). Standalone iOS is advertised in Accepts and acks whatever the
    // push state (DESIGN §5), and acks are often signed in the service worker, which can't see the display mode.
    await db.kv.set('ios', IOS).catch(() => {});
    await db.kv.set('standaloneIos', IOS && installed()).catch(() => {});
    // (Not waited for: a first visit would open no socket before it — an invited friend's Accept stuck for as long as
    // /sw.js is.)
    navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' }).catch(e => console.warn('sw', e));
    navigator.serviceWorker.addEventListener('message', e => { if (e.data?.t === 'push') pool?.revive(); });
  }
  shortenOpen();
  // A move confirmed here as the app closed and never signed (DESIGN §6b, intent.ts): completed — or dropped, the game
  // having moved on — before the relays connect.
  if (await completeLeftovers().catch(e => { db.log({ ev: 'intent', msg: 'leftovers: ' + String(e).slice(0, 100) }); return false; })) send({ t: 'changed' });
  pool = new Pool(() => handOver());
  if (shared) openShared(shared).catch(e => db.log({ ev: 'error', msg: 'share link: ' + String(e).slice(0, 200) }));
  // A share link opened in this same window (an installed app navigating its window, the same tab): the fragment
  // changes without a load — stripped from the address and history the same way, then applied.
  addEventListener('hashchange', () => {
    const s = /^#m=([A-Za-z0-9_-]+)$/.exec(location.hash)?.[1];
    if (!s) return;
    history.replaceState(null, '', location.pathname + location.search);
    openShared(s).catch(e => db.log({ ev: 'error', msg: 'share link: ' + String(e).slice(0, 200) }));
  });
  await pool.start();
  // A cold open reads the Worker's mailbox beside the relays (DESIGN §4).
  readMailbox('catchup').catch(e => db.log({ ev: 'mail', msg: String(e).slice(0, 100) }));
  document.addEventListener('visibilitychange', () => {
    if (reloading) return;
    if (document.visibilityState !== 'visible') { hiddenAt ||= Date.now(); goingAway(); }
    // Each open (a resumed installed app included) registers again, forced (DESIGN §5: "rechecked with the
    // subscription every open"): ntfy deletes a subscription after one failed push and still answers the sender 200.
    else { handedOff = false; revive(); parkAll().catch(() => {}); registerPush(true).catch(() => {}); registerMailbox(true).catch(() => {}); }
  });
  addEventListener('pagehide', goingAway);
  addEventListener('pageshow', e => { if (!reloading && (e as PageTransitionEvent).persisted) { handedOff = false; revive(); registerPush(true).catch(() => {}); registerMailbox(true).catch(() => {}); } });
  // (Back online: a registration that failed for want of a connection is made now — topicsChanged leaves failures be.)
  addEventListener('online', () => { revive(true); registerPush().catch(() => {}); registerMailbox().catch(() => {}); });
  // An apply that queued something owed a push (a receipt needs none; a concession, a claim, a decline do): the worker
  // decides pushes, so it hears at once instead of at the pool's next tick.
  on(m => { if (m.t === 'changed') { badge().catch(() => {}); reminders(); topicsChanged(); } if (m.t === 'outbox') handOver(); if (m.t === 'identity') location.reload(); });
  // Timeouts that settle by the clock alone (an early claim to concede later, a claim 7 days unanswered): DESIGN §7.
  settleClaims().catch(() => {});
  setInterval(() => { if (document.visibilityState === 'visible') settleClaims().catch(() => {}); }, 30e3);
  // (A page left open: where her network or mine lets no relay through, her move waits in the mailbox alone.)
  setInterval(() => { if (document.visibilityState === 'visible') underWay().then(on_ => { if (on_) mail(); }).catch(() => {}); }, 30e3);
  // (And soon after a change — a claim against me just applied concedes now, not at the next tick.)
  let settleSoon: ReturnType<typeof setTimeout> | undefined;
  on(m => { if (m.t === 'changed') { clearTimeout(settleSoon); settleSoon = setTimeout(() => settleClaims().catch(() => {}), 1500); } });
  // The self-index (DESIGN §7b): this player's records read on open and when the app comes back after a while (a game
  // begun on another device appears), written by an idle pass each minute while visible and when the page hides.
  // (Reads: the pool's, on connecting — a page back after a minute away reconnects.)
  const writeIndex = () => writePass().catch(e => db.log({ ev: 'index', msg: 'write: ' + String(e).slice(0, 100) }));
  setInterval(() => { if (document.visibilityState === 'visible') writeIndex(); }, 60e3);
  // A game that begins or ends reaches my other device within seconds (DESIGN §5): a pass soon after its change — at
  // most one a minute (a record no 2 operators take stays due; per-IP limits: PROBES.md "second trim").
  let soon: ReturnType<typeof setTimeout> | undefined, quick = 0;
  on(m => {
    if (m.t !== 'changed' || !m.game) return;
    db.get<Game>('games', m.game).then(g => {
      if (!g || (g.ixAt && !(over(g) && !g.ixOver)) || Date.now() - quick < 60e3) return;
      clearTimeout(soon);
      soon = setTimeout(() => { quick = Date.now(); writeIndex(); }, 3000);
    }).catch(() => {});
  });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState !== 'visible') writeIndex(); });
  badge().catch(() => {});
  if ('Notification' in window && Notification.permission === 'granted') granted().catch(() => {});
  // No notifications here: at the Worker its topics are still bound to this player, so its mailbox can be read (DESIGN §4).
  else registerMailbox(true).catch(() => {});
  // A grant arriving later (Android Site Controls, the non-blocking prompt answered after a timeout) subscribes at once.
  navigator.permissions?.query({ name: 'notifications' }).then(st => {
    st.onchange = () => { if (st.state === 'granted') granted().catch(() => {}); send({ t: 'changed' }); };
  }).catch(() => {});
  parkAll().catch(() => {});
  prune().catch(() => {});
  handOver();
}

/** A "share move" link (DESIGN §5): applied straight from the link like any arrival, then its game opens. A damaged link,
 *  or one for a game this browser doesn't hold (another browser or device), says so. */
async function openShared(s: string) {
  let b: Uint8Array;
  try { b = unb64url(s); } catch { location.hash = '#/shared/damaged'; return; }
  if (b.length < 40) { location.hash = '#/shared/damaged'; return; }
  // The author's per-game key comes first (the referee's Share): her game here, mine (my own link), or elsewhere.
  const author = hex(b.subarray(0, 32));
  const games = (await db.all<Game>('games')).filter(g => g.state);
  if (games.some(g => g.me === author)) { location.hash = '#/shared/mine'; return; }
  const g = games.find(x => x.opp === author);
  let evs: NostrEvent[] | null = null;
  if (g) {
    try { evs = RF.expand(await refFor(g), await identity(), g.state, b); }
    catch (e) { location.hash = e instanceof RF.RefereeError && e.status === 5 ? '#/shared/newer' : '#/shared/damaged'; return; }
  } else {
    // A key no game knows: a starting taker's first link, its Accept first (ops.rs Expand) — tried on my open Offers.
    for (const o of await db.all<Offer>('offers')) {
      if (!o.state) continue;
      try { evs = RF.expand(await refereeFor(o.version), await identity(), o.state, b); break; } catch { /* not this Offer's */ }
    }
    if (!evs) { location.hash = '#/shared/elsewhere'; return; }
  }
  let ok = false, game = g?.id;
  for (const e of evs) { const r = await incoming(e, 'link', undefined); ok ||= !!r && ['applied', 'dup', 'gap'].includes(r.r); if (r?.r === 'applied' || r?.r === 'dup') game ??= r.game; }
  location.hash = ok && game ? '#/g/' + game : '#/shared/damaged';
}

/** Open invites keep their short-link records on relays (republished every 12 h; DESIGN §5: a link opened days later),
 *  and a rematch invite waiting for its short link goes once it is up (games.ts noteRematch): on open and on every return
 *  (an installed app resumes rather than loads). */
function shortenOpen() {
  db.all<Offer>('offers').then(os => { for (const o of os) if (!o.imported && !o.superseded && o.expires > now()) shorten(o.id).catch(() => {}); }).catch(() => {});
}

/** Sockets checked and re-queried; the worker gets a {flush} too, for pushes still owed (failed while offline). */
let hiddenAt = 0;
/** The Worker's mailbox again once its last read is stale (DESIGN §4: a read on every resume would bind requests first) —
 *  sooner with no relay connected (a network that blocks them: her moves come only by it). */
let mailTried = 0;
function mail() {
  const stale = pool.status().some(r => r.state === 'open') ? MAIL_STALE : MAIL_STALE / 2;
  db.kv.get<number>('mailAt').then(at => {
    if (Date.now() - Math.max(at ?? 0, mailTried) > stale)
      return readMailbox('catchup').then(n => { if (n < 0) mailTried = Date.now(); });
  }).catch(() => {});
}

function revive(reconnected = false) {
  pool.revive(hiddenAt ? Date.now() - hiddenAt : 0);
  hiddenAt = 0;
  if (reconnected) mailTried = 0;
  handOver(false, reconnected);
  shortenOpen();
  // (The device's own clock may have been set right meanwhile.)
  sampleClock().catch(() => {});
  mail();
}

/** A new topic (a rotation, or the inviter's switch from the link topic) is registered at once. */
let topicTimer: ReturnType<typeof setTimeout> | undefined;
let topicAt = 0;
function topicsChanged() {
  // At most once a minute: a change within it is checked when the minute is up, not dropped.
  clearTimeout(topicTimer);
  topicTimer = setTimeout(async () => {
    // Due: registered with another list than the player's now (a new invite's link topic, a rotation, an invite's end),
    // or not at all — none made yet, or deleted by Forget me, unless it waits for something to be under way (register.ts
    // post). Not a registration that failed: on every change here it would go on failing once a minute (an open, a
    // grant and `online` try it again).
    const due = async (r?: RegState) => r ? r.ok && [...r.topics].sort().join(',') !== [...await topics()].sort().join(',')
      : !(PUSH.worker && await db.kv.get(WORKER_FORGOT) && !(await underWay()));
    const granted = 'Notification' in window && Notification.permission === 'granted' && !noPushHere(navigator.userAgent) && !(await noSubscription());
    if (granted && await due(await db.kv.get<RegState>('reg'))) { topicAt = Date.now(); registerPush().catch(() => {}); }
    // (The mailbox binding of a device without notifications, or a subscription, at the Worker: also its first, once a
    // game or an invite exists — the minute counted only from a registration that was asked for.)
    if (!PUSH.worker || granted) return;
    if (await due(await db.kv.get<RegState>('mailReg')) && await registerMailbox().catch(() => null)) topicAt = Date.now();
  }, Math.max(1000, topicAt + 60e3 - Date.now()));
}

/** Turns change on any apply: the reminder follows (debounced; a re-park is a request against ntfy's quota), and a "your
 *  turn" notification my other device has answered goes. */
let remTimer: ReturnType<typeof setTimeout> | undefined;
function reminders() { clearTimeout(remTimer); remTimer = setTimeout(() => { parkAll().catch(() => {}); closeStale().catch(() => {}); }, 3000); }

/** Notification claims and the delivery log don't grow without bound. */
async function prune() {
  for (const k of await db.keys('kv')) {
    if (typeof k !== 'string') continue;
    const age = Date.now() - ((await db.kv.get<number>(k)) ?? 0);
    // (Notes and acks come again while catch-up reaches back to them: up to a slow pace's limit and bank, ~14 days.)
    if ((k.startsWith('notified:') && age > 864e5) || (k.startsWith('noted:') && age > 15 * 864e5)) await db.del('kv', k);
  }
  const n = await db.count('log');
  if (n > 20000) await db.trim('log', n - 20000);
}
