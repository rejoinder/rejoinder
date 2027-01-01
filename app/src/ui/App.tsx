import { createSignal, createResource, createEffect, createMemo, onCleanup, untrack, ErrorBoundary, For, Show, Switch, Match, type Component, type ComponentProps, type JSX } from 'solid-js';
import * as db from '../db';
import { hex, unhex, sleep } from '../util';
import { send } from '../bus';
import { now, clockOffset } from '../clock';
import { PUSH, PACES, TC, QUIET_HOURS, NETWORK, BUILD, BUILD_RELAYS, OFFICIAL_HOST, IN_APP, noPushHere, type Tc } from '../config';
import { createOffer, accept, declare, giveTime, suggestHeadStart, headToHead, sendRematch, parseInvite, fetchShort, shorten, inviteLink, shareLink, ownInvite, ownTables, findGameByInvite, type Invite } from '../games';
import { askNotifications, canInstall, installed, install, onInstallChange, pool, iosBrowser, updated, onUpdate, IOS } from '../app';
import { tryOk, type OutEntry } from '../outbox';
import { underWay, registerNow, WORKER_FORGOT } from '../register';
import type { RegState } from '../register';
import { words, parsePhrase, phraseOf, derive, storedSeed, ATTRIBUTION } from '../phrase';
import { restore, identityPk, exported, noSubscription } from '../keys';
import { indexSync, preview, forgetRecords, isForgotten, cancelOffer, writePass } from '../selfindex';
import { savePasskey, seedFromPasskey, seedFromAutofill, passkeyState } from '../passkey';
import { twinsOf, settleOffer, viewOf, nextGame, knownNick, type StoredEvent } from '../apply';
import { closeNotifications } from '../intent';
import { cleanName, outcome, over, seat, DEFAULT_NAME, NAME_MAX, type Game, type Offer, type Path } from '../model';
import { LEXICON } from '../rules';
import { sealReport } from '../referee';
import * as RF from '../../../crates/referee/js/referee.ts';
import { live } from './live';
import { NetBoard } from './NetBoard';
import { allGames, newBotGame, warm, nextSeal, BOTS, botOf, lastLevel, type LocalGame, type Level } from '../engine';
import { today, packFor, puzzleId, progress, percent } from '../puzzle';
import { chatOf, unread, muteKey } from '../chat';
import { readMailbox } from '../sync';

// Loaded on demand so an invited friend's first visit stays under the 300 KB budget (precache-later caches them for offline).
const onDemand = <T extends Component<any>>(load: () => Promise<{ default: T }>, inline = false) => {
  let got: T | undefined;
  return (p: ComponentProps<T>): JSX.Element => {
    if (got) return untrack(() => got!(p));
    const [m] = createResource(() => load().then(x => (got = x.default)).catch(e => { db.log({ ev: 'error', msg: 'view: ' + String(e?.message ?? e).slice(0, 200) }); throw e; }));
    // (A reload is the way out: Chrome before 156 never asks again, in the same document, for a file whose import() failed —
    // Chromium 156+, Firefox 157 and WebKit 27.2 do (2026-12-31) —, and one that stalls never fails: offered after 20 s, the
    // file still welcome.)
    const [slow, setSlow] = createSignal(false);
    const timer = setTimeout(() => setSlow(true), 20_000);
    onCleanup(() => clearTimeout(timer));
    const out = () => <p class="muted small">{m.error ? 'Couldn’t load this view.' : 'This is taking long: the connection may be slow.'} <button class="link" onClick={() => location.reload()}>Reload</button></p>;
    return (
      <Show when={m.error ? undefined : m()} fallback={
        <Show when={m.error || slow()} fallback={inline ? <p class="muted small late">Loading…</p> : <div class="card late">Loading…</div>}>{inline ? out() : <div class="card">{out()}</div>}</Show>
      }>{x => untrack(() => x()(p))}</Show>
    );
  };
};
const BotGame = onDemand(() => import('./BotGame').then(m => ({ default: m.BotGame })));
const Qr = onDemand(() => import('./Qr').then(m => ({ default: m.Qr })), true);
const About = onDemand(() => import('./About').then(m => ({ default: m.About })));
const Words = onDemand(() => import('./Words').then(m => ({ default: m.Words })));
const Puzzle = onDemand(() => import('./Puzzle'));

/** Where to allow notifications again, for this kind of browser. */
const BLOCKED = (() => {
  const ua = navigator.userAgent;
  if (IOS) return 'They are blocked. To allow them: iPhone or iPad Settings › Notifications › Rejoinder › Allow Notifications.';
  if (/Firefox\//.test(ua)) return 'They are blocked for this site. To allow them: the icon left of the address › Permissions › Notifications.';
  // (An installed app has no address bar.)
  if (installed()) return /Android/.test(ua) ? 'They are blocked. To allow them: hold Rejoinder’s icon on your Home screen › App info › Notifications.' : 'They are blocked. To allow them: ⋮ at the top of this window › App info › Notifications.';
  if (/Android/.test(ua)) return 'They are blocked for this site. To allow them: tap the icon left of the address (or ⋮ › Settings › Site settings), then Notifications › Allow.';
  return 'They are blocked for this site. To allow them: click the icon left of the address, then allow Notifications.';
})();
/** Browsers without the Notification API: iOS Safari needs Home Screen install (DESIGN §7b); others simply lack it. */
const NO_API = IOS
  ? 'On an iPhone or iPad they need Rejoinder on your Home Screen, which starts empty there. First write down your recovery phrase (Settings), then Share › Add to Home Screen, open it from there and enter the six words in its Settings: your games with friends come along.'
  : 'This browser can’t show notifications: moves reach you when you open the app.';
const blockedText = () => 'Notification' in window ? BLOCKED : NO_API;

const [hash, setHash] = createSignal(location.hash);
// (A screen opens at its top: the browser would keep the last one's scroll.)
addEventListener('hashchange', () => { setHash(location.hash); scrollTo(0, 0); });
const go = (h: string) => { location.hash = h; };

// Countdowns tick once a second, and only while the page is visible (DESIGN §8: no background CPU).
const [tick, setTick] = createSignal(0);
setInterval(() => { if (document.visibilityState === 'visible') setTick(x => x + 1); }, 1000);

const ago = (t?: number) => {
  if (!t) return '—';
  const s = Math.max(0, Math.round((now() - t) / 1000));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 172800 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} days ago`;
};
/** Delays for players: "instantly" under a second (clocks differ by about that much). */
const delay = (n?: number) => n === undefined ? '' : n < 1000 ? 'instantly' : 'after ' + ms(n);
const ms = (n?: number) => n === undefined ? '—' : n < 0 ? '0 ms' : n < 1000 ? `${Math.round(n)} ms` : n < 120e3 ? `${(n / 1000).toFixed(1)} s` : n < 7200e3 ? `${Math.round(n / 60e3)} min` : `${Math.round(n / 3600e3)} h`;
/** An invite by whom it's for, as I named them (or the friend whose finished game it came from), else `none`. */
const inviteFor = (name: string | undefined, none: string) => name ? `Invite for ${name}` : none;
/** A pace in words ("3 days", "1 hour"). */
const paceText = (ms: number) => { const h = Math.round(ms / 3600e3); return h >= 48 || h % 24 === 0 && h >= 24 ? `${Math.round(h / 24)} day${Math.round(h / 24) === 1 ? '' : 's'}` : h >= 1 ? `${h} hour${h === 1 ? '' : 's'}` : `${Math.round(ms / 60e3)} minutes`; };

/** Time left in words, rounded down to two units ("2 days 23 hours": never more time than there is, nor a day less). */
const span = (n: number) => {
  const d = Math.floor(n / 864e5), h = Math.floor(n % 864e5 / 3600e3), m = Math.max(0, Math.floor(n % 3600e3 / 60e3));
  const u = (k: number, one: string) => `${k} ${one}${k === 1 ? '' : 's'}`;
  return d ? u(d, 'day') + (h ? ' ' + u(h, 'hour') : '') : h ? u(h, 'hour') + (m ? ' ' + u(m, 'minute') : '') : u(m, 'minute');
};
/** About how long, in one unit (an invite's expiry). */
const about = (n: number) => n >= 2 * 864e5 ? `${Math.round(n / 864e5)} days` : n >= 2 * 3600e3 ? `${Math.round(n / 3600e3)} hours` : `${Math.max(0, Math.round(n / 60e3))} minutes`;
const paceLabel = (g: Game) => { const p = g.tc && PACES.find(x => x.tc.limit === g.tc!.limit && x.tc.bank === g.tc!.bank); return p ? p.label + ' · ' : ''; };
const perm = () => { tick(); return 'Notification' in window ? Notification.permission : 'denied'; };
/** Whether this device holds no games and no invites of its own still taking Accepts (a week past expiry, as sync.ts
 *  listens): only then may it switch players (DESIGN §7b). */
const holdsNothing = async () => !(await db.count('games')) && !(await db.all<Offer>('offers')).some(o => o.expires + 7 * 864e5 > now());
/** A player just brought to this device: the name it last played under, for the name fields here (none typed yet). */
const bringName = async () => {
  const last = (await db.all<Game>('games')).filter(g => g.kind === 'friend' && g.myName !== DEFAULT_NAME).sort((a, b) => b.created - a.created)[0];
  if (last && !localStorage.getItem('name')) localStorage.setItem('name', last.myName);
};

const stuck = (e: unknown, reset: () => void) => {
  reportError(e);
  const again = () => { removeEventListener('hashchange', again); reset(); };
  addEventListener('hashchange', again, { once: true });
  return <div class="card"><p>Something went wrong on this screen.</p><div class="row gap-top"><button class="primary" onClick={again}>Try again</button><a class="button" href="#/">Games</a><a class="button" href="#/debug">Report a problem</a></div></div>;
};

export function App(): JSX.Element {
  const [unsaved, setUnsaved] = createSignal(false);
  db.onStorage(setUnsaved);
  return (
    <main>
      <header>
        <h1><a class="plain" href="#/">Rejoinder</a></h1>
        <nav><a href="#/settings" classList={{ here: hash().startsWith('#/settings') }}>Settings</a></nav>
      </header>
      <Show when={unsaved()}><div class="card banner" role="alert"><b class="warn">Nothing can be saved on this device just now.</b> <span class="muted">Until it can, no move gets through, yours or your friends’. Free up some space; if there is plenty, close Rejoinder and open it again.</span></div></Show>
      {/* (Not on a board's screen: it gets the room.) */}
      <Show when={NETWORK && !hash().startsWith('#/g/') && !hash().startsWith('#/b/') && hash() !== '#/puzzle'}><NotifBanner /></Show>
      <Show when={toast()}><p class="toast" role="status">{toast()}</p></Show>
      <ErrorBoundary fallback={stuck}>
        <Switch fallback={<Home />}>
          <Match when={NETWORK && hash().startsWith('#j=') && hash().slice(3)} keyed>{s => <JoinLink s={s} />}</Match>
          <Match when={hash().startsWith('#/g/') && hash().slice(4)} keyed>{id => <GameView id={id} />}</Match>
          <Match when={hash().startsWith('#/o/') && hash().slice(4)} keyed>{id => <OfferView id={id} />}</Match>
          <Match when={hash() === '#/debug'}><Debug /></Match>
          <Match when={hash().startsWith('#/b/') && hash().slice(4)} keyed>{id => <BotGame id={id} go={go} />}</Match>
          <Match when={hash().startsWith('#/settings')}><Settings /></Match>
          <Match when={hash() === '#/crossplay'}><Crossplay /></Match>
          <Match when={hash() === '#/about'}><About /></Match>
          <Match when={hash() === '#/privacy'}><Privacy /></Match>
          <Match when={hash() === '#/words'}><Words /></Match>
          <Match when={hash() === '#/puzzle'}><Puzzle share={share} /></Match>
          <Match when={hash().startsWith('#/words/') && hash().slice(8)} keyed>{h => <Words hash={h.split('/')[0]} word={h.split('/')[1]} />}</Match>
          <Match when={NETWORK && hash().startsWith('#/shared/') && hash().slice(9)} keyed>{why => <SharedElsewhere why={why} />}</Match>
        </Switch>
      </ErrorBoundary>
    </main>
  );
}

/** Whether a push subscription is being made or registered now (register.ts: a fresh profile's first takes ~25 s). */
const registering = async () => ((await navigator.locks?.query())?.held ?? []).some(l => l.name === 'subscribe' || l.name === 'register');

/** "Set up notifications again" (the banner's, Debug's "Re-register"): registered afresh in the service worker where one
 *  controls this page and notifications are allowed — it outlives the page for a slow subscription (register.ts) — else
 *  here; moves that came late before it no longer count against notifications (NotifBanner). */
async function setUpAgain() {
  await db.kv.set('notifReset', Date.now());
  const sw = navigator.serviceWorker?.controller;
  if (sw && perm() === 'granted') sw.postMessage({ t: 'register', force: true, fresh: true, retry: true });
  else await registerNow({ fresh: true, tapped: true }).catch(() => null);
  send({ t: 'changed' });
}

/** This device: no permission, a failed registration, or opponent moves that only reached it late on opening the app
 *  ("notifications may be off", DESIGN §5). */
function NotifBanner() {
  const state = live(async () => {
    const raw = await (async () => {
      // (Nothing under way, nothing to be told of — and after Forget me nothing registered: no "set up again" to offer.)
      if (!(await underWay())) return null;
      if (noPushHere(navigator.userAgent)) return 'firefox' as const;
      if (!('Notification' in window) && iosBrowser() && !(await exported() || await isForgotten())) return 'ios-phrase' as const;
      if (perm() !== 'granted') return perm() === 'default' ? 'ask' as const : 'denied' as const;
      // (A subscription made, which the Worker refused: it doesn't send to this browser's push service.)
      if (await noSubscription()) return (await db.kv.get<RegState>('reg'))?.endpoint ? 'pushhost' as const : 'nosub' as const;
      // (Not while a subscription is being made or registered: a fresh profile's first takes ~25 s.)
      if (!(await db.kv.get<RegState>('reg'))?.ok && !(await registering())) return 'reg' as const;
      const week = Date.now() - 7 * 864e5, reset = (await db.kv.get<number>('notifReset')) ?? 0;
      // Her moves that first came by a catch-up more than 15 min after she signed them, since the newest of her moves a push
      // brought (by itself, ntfy's cache or the worker's catch-up it woke: notifications working again clear it) and since
      // they were set up again here — the log's arrivals. (The newest 2,000 rows: the whole log, up to 20,000, was read on
      // every change.)
      const rows = (await db.latest<{ t: number; ev: string; kind?: number; mine?: boolean; path?: Path; dl?: number; hash?: string; result?: string }>('log', 2000)).filter(r => r.ev === 'arrival' && !r.mine && r.kind === RF.Type.turn && r.t > week);
      const byPush = Math.max(0, ...rows.filter(r => r.path === 'push' || r.path === 'cache' || r.path === 'bg').map(r => r.t));
      const late = rows.filter(r => r.t > Math.max(byPush, reset) && r.result === 'applied' && r.path === 'catchup' && (r.dl ?? 0) > 15 * 60e3);
      // Two such moves at least (one late publish from her offline outbox looks the same).
      return late.length >= 2 ? 'late' as const : null;
    })();
    return raw && raw !== 'reg' && raw !== 'late' && await db.kv.get('notifDismiss:' + raw) ? null : raw;
  });
  // (Chrome's "Unrestricted" battery offer waits for the Worker's send time, after the iPhone test: DESIGN §5.)
  const text = {
    ask: 'You won’t hear about new moves while the app is closed.', denied: blockedText(), 'ios-phrase': NO_API, reg: 'The notification service hasn’t confirmed this device yet.',
    // (Brave turns its push service off by default: keys.ts noSubscription.)
    nosub: 'This browser didn’t let the app subscribe: moves reach you when you open it. In Brave, turn on “Use Google services for push messaging” in its privacy settings, then set notifications up again.',
    pushhost: 'Rejoinder’s notification service can’t reach this browser’s push service: moves reach you when you open the app. Chrome, Edge, Firefox and Safari get notifications.',
    late: 'Recent moves only reached you when you opened the app.',
    firefox: 'Firefox for Android can’t get this app’s notifications: moves reach you when you open it, and your opponent can send them by message. Chrome gets notifications.',
  } as const;
  // On Home, iOS Safari's own recovery-phrase card already covers Home Screen setup + phrase in one dismissible card.
  const onHome = () => !hash() || hash() === '#/';
  const canDismiss = () => state() !== 'reg' && state() !== 'late';
  const canAct = () => state() !== 'denied' && state() !== 'ios-phrase' && state() !== 'firefox' && state() !== 'pushhost';
  return (
    <Show when={state() && !(state() === 'ios-phrase' && onHome())}>
      <div class="card banner">
        <b class="warn">{state() === 'firefox' ? 'No notifications in Firefox for Android.' : state() === 'pushhost' || (state() === 'denied' && !('Notification' in window) && !IOS) ? 'No notifications in this browser.' : 'Notifications may be off.'}</b> <span class="muted">{text[state()!]}</span>
        {/* (Nothing to set up again where the browser or the service can't: a retry would only be refused again.) */}
        <div class="row gap-top">
          <Show when={canAct()}><button class="primary" onClick={() => perm() === 'granted' ? setUpAgain() : askNotifications().then(() => send({ t: 'changed' }))}>{perm() === 'granted' ? 'Set up notifications again' : 'Turn on notifications'}</button></Show>
          <Show when={canDismiss()}><button onClick={() => db.kv.set('notifDismiss:' + state()!, true).then(() => send({ t: 'changed' }))}>Don’t show this again</button></Show>
        </div>
      </div>
    </Show>
  );
}

/** A list's rows, each made once and kept with its item by id: every re-read of the database (several as the app opens, then
 *  with each arrival and receipt) gives new objects of the same games, and a card made anew between the mouse's press and
 *  release loses the click. (A row reads its item as it is now.) */
function Rows<T extends { id: string }>(props: { each: T[]; children: (x: T) => JSX.Element }) {
  const each = createMemo(() => props.each);
  return <For each={each().map(x => x.id)}>{id => {
    let last = each().find(x => x.id === id)!;
    return <ErrorBoundary fallback={e => { reportError(e); return <p class="card muted">A game this version of Rejoinder can’t show.</p>; }}>{props.children(new Proxy({} as T, { get: (_, k) => Reflect.get((last = each().find(x => x.id === id) ?? last), k) }))}</ErrorBoundary>;
  }}</For>;
}

function Home() {
  const data = live(async () => ({
    // Declined Accepts show in their invite's view (inviter) or as "already taken" (taker).
    games: (await db.all<Game>('games')).filter(g => !(g.declined && g.host)),
    // Games where my last move reached the opponent's device (DESIGN §5's tick on the game list: the view's acked).
    delivered: new Set((await db.all<Game>('games')).filter(g => g.turn === 'opp' && g.acked != null).map(g => g.id)),
    // My events not on the relays yet, nor in the Worker's mailbox: a game whose head is one says "sending", not "sent"
    // (as GameView).
    sending: new Set((await db.all<OutEntry>('outbox')).filter(e => !e.done && !e.worker).map(e => e.id)),
    offers: await (async () => {
      const offers = await db.all<Offer>('offers'), crossed = new Set<string>();
      // (Not a rematch invite of mine that hers for the same game wins over: apply.ts nextGame.)
      for (const g of await db.all<Game>('games')) if (g.rematch && (await nextGame(g, offers, []))?.hers) crossed.add(g.id);
      return offers.filter(o => o.expires > now() && o.kind === 'friend' && !o.superseded && !crossed.has(o.sentIn ?? o.rematchIn ?? ''));
    })(),
    local: await allGames(),
    // Games with chat lines of hers not seen yet (chat.ts).
    // (Not a declined game's: its chat isn't shown.)
    chats: new Set((await Promise.all((await db.all<Game>('games')).filter(g => g.kind === 'friend' && !g.declined).map(async g => unread(await chatOf(g.id)).length && !(await db.kv.get(muteKey(g.oppIdentity ?? g.id))) ? g.id : ''))).filter(Boolean)),
    // Finished games whose rematch invite from her is the one to take (apply.ts nextGame).
    herInvite: await (async () => {
      const offers = await db.all<Offer>('offers'), games = await db.all<Game>('games'), out = new Set<string>();
      for (const g of games) if (g.rematch && (await nextGame(g, offers, games))?.hers) out.add(g.id);
      return out;
    })(),
    // The daily puzzle (DESIGN §10): today's, if this build's packs cover the date (re-read with the rest: past midnight,
    // the next day's).
    puzzle: await (async () => { const day = today(), p = packFor(day); return p ? { prog: (await progress(puzzleId(day, p))) ?? null } : null; })(),
    phraseSeen: (await db.kv.get<number>('phraseSeen')) ?? 0,
  }));
  const [name, setName] = createSignal(localStorage.getItem('name') ?? '');
  const [err, setErr] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [friend, setFriend] = createSignal(false);
  // (Apart from the read above: for a player whose phrase was shown it waits for the referee.)
  const shownFor = live(async () => await exported() || await isForgotten());
  const openOffers = () => (data()?.offers ?? []).filter(o => !(data()?.games ?? []).some(g => g.offer === o.id));
  /** A friend to hear from: a game under way, or an open invite. */
  const waiting = () => sorted().some(g => !over(g) && !g.declined) || openOffers().length > 0;
  // Offered without blocking: on install, and at once in iOS Safari outside an installed app (DESIGN §7b).
  // Offered after the first finished game too (DESIGN §14).
  // (After a first finished game, bot or friend; "Later" snoozes it a week.)
  const phraseDue = () => { const d = data(); return NETWORK && !inApp && !!d && any() && d.phraseSeen <= Date.now() - 7 * 864e5 && shownFor() === false && (installed() || iosBrowser() || bots().some(b => b.over) || d.games.some(g => g.terminal && !g.terminal.provisional)); };
  // (By the last move, not the last write — her acks and my receipts bump `updated`; a finished game by its end, which may
  // be no move.)
  const moved = (g: Game) => over(g) ? g.endedAt ?? g.updated : (g.headAt ?? 0) * 1000 || g.created;
  const sorted = () => [...(data()?.games ?? [])].sort((a, b) => Number(b.turn === 'me') - Number(a.turn === 'me') || Number(over(a)) - Number(over(b)) || moved(b) - moved(a));
  /** Finished games with friends: the newest three, and any with something new in it, till the rest are asked for — else every
   *  game played pushes the puzzle and "New game" further down. */
  const [allDone, setAllDone] = createSignal(false);
  const done = () => sorted().filter(over);
  const doneShown = () => done().filter((g, i) => allDone() || i < 3 || data()?.herInvite.has(g.id) || data()?.chats.has(g.id));
  const bots = () => [...(data()?.local ?? [])].sort((a, b) => Number(!!a.broken) - Number(!!b.broken) || Number(b.myTurn && !b.over) - Number(a.myTurn && !a.over) || Number(a.over) - Number(b.over) || b.updated - a.updated);
  /** A bot game's score line, the second player's start included. */
  const line = (b: LocalGame) => {
    const k = Math.floor(b.komi / 2), mine = b.scores[b.me] + (b.me === 1 ? k : 0), its = b.scores[1 - b.me] + (b.me === 0 ? k : 0);
    // Only the human resigns in bot games, and a resignation decides whatever the scores (ties stand).
    return `${mine}–${its}` + (!b.over ? '' : b.end === 'resigned' ? ' · you resigned' : mine > its ? ' · you won' : mine < its ? ' · the bot won' : ' · a tie');
  };
  // DESIGN §6b: a head start settable by hand on any invite, the first included (suggested from the second game, once
  // the head-to-head record exists).
  const [head, setHead] = createSignal(0);
  const [headTo, setHeadTo] = createSignal<'inviter' | 'taker'>('taker');
  // DESIGN §6b: even luck on by default, the Offer's own toggle.
  const [even, setEven] = createSignal(true);
  // DESIGN §5: my own name for the friend, for my notifications (never sent).
  const [forWhom, setForWhom] = createSignal('');
  const create = async (tc: Tc) => {
    setBusy(true); setErr('');
    // Asked in context, inside the click (Firefox and Safari need the user activation).
    const p = perm() === 'default' ? askNotifications() : null;
    keepStorage();
    try {
      localStorage.setItem('name', name());
      // Not awaited: the invite names this player's endpoints either way (Android's prompt may stay pending).
      void p;
      const o = await createOffer(name().trim() || DEFAULT_NAME, tc, 'friend', 1, head() > 0 ? { pts: head(), to: headTo() } : undefined, even(), forWhom().trim() || undefined);
      go('#/o/' + o.id);
    } catch (e) { setErr(String((e as Error)?.message ?? e)); } finally { setBusy(false); }
  };
  // DESIGN §14: the bots' levels 1–8 (engine.ts BOTS); even luck the default (DESIGN §6b). (A new player starts at
  // level 5: the strongest bot averages ~450 against players' 320–370, DESIGN §14.)
  const [level, setLevel] = createSignal<Level>(lastLevel());
  const [botEven, setBotEven] = createSignal(localStorage.getItem('botEven') !== '0');
  const playBot = async () => {
    setBusy(true); setErr('');
    localStorage.setItem('botLevel', level()); localStorage.setItem('botEven', botEven() ? '1' : '0');
    try { go('#/b/' + await newBotGame(level(), undefined, botEven())); }
    catch (e) { const m = String((e as Error)?.message ?? e); setErr(m.includes('unavailable') ? 'The bot isn’t available in this build.' : 'The bot couldn’t start: ' + m); }
    finally { setBusy(false); }
  };
  const any = () => !!(sorted().length || bots().length || data()?.offers.length);
  const seal = live(nextSeal);
  // The engine and the chosen bot's word graphs warm while Home is shown, so "Play the bot" opens at once.
  createEffect(() => warm(level()));
  // Network builds: the engine and its lists into the offline cache now, not at install (sw.ts __PRECACHE_LATER__).
  if (NETWORK) Promise.all([navigator.serviceWorker?.ready, ownTables()]).then(([r, also]) => r?.active?.postMessage({ t: 'precache-later', also })).catch(() => {});
  const [installBump, setInstallBump] = createSignal(0);
  const [updBump, setUpdBump] = createSignal(0);
  onCleanup(onUpdate(() => setUpdBump(x => x + 1)));
  onCleanup(onInstallChange(() => setInstallBump(x => x + 1)));
  const friendCard = (g: Game) => (
          <a class="card" href={'#/g/' + g.id}>
            <b>{g.kind === 'soak' ? 'Delivery test with ' + g.oppName : 'vs ' + g.oppName}</b>
            <div class="muted">
              <Show when={g.kind === 'friend' && g.turn === 'me'} fallback={g.kind === 'soak' ? 'delivery test' : g.declined ? (g.terminal?.end === 5 ? 'played in your other browser' : 'already taken') : g.terminal ? (g.terminal.provisional ? 'claimed on time' : ({ won: 'you won', lost: `${g.oppName} won`, tie: 'a tie', none: 'called off' } as Record<string, string>)[outcome(g) ?? 'none']) : `${g.oppName}’s turn${g.turn === 'opp' && g.lastMine && g.withheld?.id !== g.head ? data()?.delivered.has(g.id) ? ' · delivered ✓' : data()?.sending.has(g.head) ? ' · sending…' : ` · sent, not on ${g.oppName}’s device yet` : ''}`}><span class="turn">Your turn{g.terminal?.provisional ? ` · ${g.oppName} claims the game on time` : ''}</span></Show>
              {' · '}{over(g) ? '' : paceLabel(g)}{ago(moved(g))}
            </div>
            <Show when={data()?.herInvite.has(g.id) && g.terminal && !g.terminal.provisional}><div class="turn">{g.oppName} invites you to a new game</div></Show>
            <Show when={data()?.chats.has(g.id)}><div class="turn">New message from {g.oppName}</div></Show>
          </a>
        );
  // (Nothing before the first read: the list would push the rest down under a thumb already on its way. Said if it lasts.)
  return (
    <Show when={data() || data.error} fallback={<p class="card late">Opening your games… If this takes long, close the app and its other tabs, then open it again.</p>}>
      <Show when={phraseDue()}>
        <div class="card banner"><Show when={iosBrowser() && waiting()} fallback={<><b>Keep your recovery phrase.</b> <span class="muted">{iosBrowser() ? 'Safari may clear this site’s data after a week without a visit; the six words bring your player and your games with friends back (not the ones against the bot).' : 'Six words that bring your player and your games with friends back on another device.'}</span></>}><b class="warn">Notifications are off.</b> <span class="muted">On an iPhone or iPad they need Rejoinder on your Home Screen, which starts empty: save your recovery phrase first, then Share › Add to Home Screen and enter its six words there. Games against the bot stay here.</span></Show>
          <div class="row gap-top"><a class="button" href="#/settings">Show it</a><button onClick={() => db.kv.set('phraseSeen', Date.now()).then(() => send({ t: 'changed' }))}>Later</button></div>
        </div>
      </Show>
      <Show when={(updBump(), updated())}>
        <div class="card banner"><b>A new version is ready.</b> <button class="primary" onClick={() => location.reload()}>Reload</button></div>
      </Show>
      {/* DESIGN §14 P0a: your games, the daily puzzle, a new game. */}
      <Show when={data.error}><div class="card"><p>Couldn’t read your games ({String(data.error?.message ?? data.error)}).</p><div class="row gap-top"><button class="primary" disabled={data.loading} onClick={() => send({ t: 'changed' })}>Try again</button></div></div></Show>
      <Show when={any()}><h2 class="section">Your games</h2></Show>
      <div class="list">
        {/* Your turn first (DESIGN §7c): a friend waiting on me before unfinished bot games. */}
        <Rows each={sorted().filter(g => g.kind === 'friend' && g.turn === 'me')}>{friendCard}</Rows>
        <Rows each={bots().filter(b => !b.over)}>{b => (
          <a class="card" href={'#/b/' + b.id}><b>vs the bot · {botOf(b).name}</b>
            <div class="muted"><Show when={!b.broken} fallback="made by an earlier version: can’t be opened"><Show when={b.myTurn} fallback="Bot’s turn"><span class="turn">Your turn</span></Show> · {line(b)}</Show> · {ago(b.updated)}</div></a>
        )}</Rows>
        <Rows each={sorted().filter(g => !over(g) && !(g.kind === 'friend' && g.turn === 'me'))}>{friendCard}</Rows>
        <Rows each={openOffers()}>{o => (
          <a class="card" href={'#/o/' + o.id}><b>{inviteFor(o.nick ?? data()?.games.find(g => g.id === (o.sentIn ?? o.rematchIn))?.oppName, 'Invite')}</b>
            <div class="muted">Waiting for someone to accept · expires in {about(o.expires - now())}</div></a>
        )}</Rows>
        <Rows each={doneShown()}>{friendCard}</Rows>
        <Show when={doneShown().length < done().length}><p><button class="link" onClick={() => setAllDone(true)}>All {done().length} finished games</button></p></Show>
        <Rows each={bots().filter(b => b.over).slice(0, 3)}>{b => (
          <a class="card" href={'#/b/' + b.id}><b>vs the bot · {botOf(b).name}</b><div class="muted">Finished {line(b)} · {ago(b.updated)}</div></a>
        )}</Rows>
      </div>
      <Show when={NETWORK && !any()}><p class="muted small"><a href="#/settings/restore">Already playing on another device?</a></p></Show>
      <Show when={data()?.puzzle}>{z =>
        <a class="card" href="#/puzzle"><b>Daily puzzle</b>
          <div class="muted">{(p => !p?.played.length ? 'Five turns, the same racks for everyone today' : p.played.length === p.tops.length ? `Today: ${percent(p)}% of the top scores` : `Turn ${p.played.length + 1} of ${p.tops.length} waiting`)(z().prog)}</div></a>}
      </Show>
      <div class="card">
        <h2>New game</h2>
        <div class="row">
          <button class="primary" disabled={busy()} onClick={() => playBot()}>Play the bot</button>
          <select aria-label="Bot strength" value={level()} onChange={e => setLevel(e.currentTarget.value as Level)}>
            <For each={BOTS}>{(b, i) => <option value={b.level}>{b.name}{i() === 0 ? ' (easiest)' : i() === BOTS.length - 1 ? ' (strongest)' : ''}</option>}</For>
          </select>
          <Show when={NETWORK && !inApp}><button disabled={busy()} aria-expanded={friend()} onClick={() => setFriend(f => !f)}>Invite a friend</button></Show>
          <Show when={NETWORK && IOS && installed()}><button onClick={async () => { const t = await navigator.clipboard?.readText().catch(() => ''); const m = /#j=([A-Za-z0-9_-]+)/.exec(t ?? ''); if (m) go('#j=' + m[1]); else setErr('No invite on the clipboard: copy the invite link first.'); }}>Paste invite</button></Show>
        </div>
        <label class="check"><input type="checkbox" checked={botEven()} onChange={e => setBotEven(e.currentTarget.checked)} /> Even luck against the bot</label>
        {/* DESIGN §7c: the bot's next deal, committed before the tap that cuts it. */}
        <Show when={seal()}>{s => <details class="muted small"><summary>The bot’s deal is sealed before you play</summary><p>Your tap on “Play the bot” cuts it, and when the game ends you can check every draw against it. Its commitment: <code class="wrap">{s().commit}</code></p></details>}</Show>
        <Show when={NETWORK && inApp}><p class="muted">To play a friend, open Rejoinder in {IOS ? 'Safari' : 'Chrome'}: this app’s browser would keep the game to itself.</p></Show>
        <Show when={NETWORK && friend()}>
          <label class="field gap-top" for="name">Your name, as your friend will see it</label>
          <input id="name" placeholder="Your name" value={name()} onInput={e => setName(e.currentTarget.value)} maxLength={NAME_MAX} />
          <label class="field gap-top" for="for">Who it’s for (optional: only you see it)</label>
          <input id="for" placeholder="e.g. Mom" value={forWhom()} onInput={e => setForWhom(e.currentTarget.value)} maxLength={NAME_MAX} />
          <label class="field gap-top">Head start (optional)</label>
          <div class="row">
            <input type="number" min="0" max="200" step="5" value={head() || ''} placeholder="0" aria-label="Head start points" class="narrow"
              onInput={e => setHead(Math.max(0, Math.min(200, Math.round(Number(e.currentTarget.value) || 0))))} />
            <span class="muted">points to</span>
            <select aria-label="Head start goes to" value={headTo()} onChange={e => setHeadTo(e.currentTarget.value as 'inviter' | 'taker')}>
              <option value="taker">my friend</option><option value="inviter">me</option>
            </select>
          </div>
          <label class="check gap-top"><input type="checkbox" checked={even()} onChange={e => setEven(e.currentTarget.checked)} /> Even luck: the draws are balanced, so neither of you ends up with much luckier tiles</label>
          <label class="field gap-top">How long each of you has per move</label>
          <div class="row paces">
            <button class="primary" disabled={busy()} onClick={() => create(PACES[0].tc)}>{PACES[0].label}</button>
            <button disabled={busy()} onClick={() => create(PACES[1].tc)}>{PACES[1].label}</button>
            <select disabled={busy()} aria-label="Other paces" onChange={e => { const i = Number(e.currentTarget.value); if (i) create(PACES[i].tc); }}>
              <option value="0">Other paces…</option>
              <For each={PACES.map((p, i) => [p, i] as const).filter(([p]) => p.more)}>{([p, i]) => <option value={i}>{p.label}{p.together ? ' (for when you’re both around)' : ''}</option>}</For>
            </select>
          </div>
          <p class="muted">You get a link to send to your friend.</p>
        </Show>
        <Show when={busy()}><p class="muted">Setting up…</p></Show>
        <Show when={err()}><p class="bad">{err()}</p></Show>
      </div>
      <Show when={(installBump(), canInstall() && !installed())}>
        <div class="card"><b>Install Rejoinder</b><p class="muted">It opens like an app, works offline, and keeps your games.</p>
          <button onClick={() => install()}>Install</button></div>
      </Show>
      <p class="center"><a class="muted" href="#/words">Look up a word</a> · <a class="muted" href="#/about">About</a> · <a class="muted" href="#/privacy">Privacy</a> · <a class="muted" href="#/debug">Report a problem</a></p>
    </Show>
  );
}

/** DESIGN §7b: the identity is a local key — asked not to be evicted when the player first commits to a game (inside
 *  the click). Not in Firefox, which asks the player (the notification grant asks there, app.ts). */
function keepStorage() {
  if (!/Firefox\//.test(navigator.userAgent)) navigator.storage?.persist?.().catch(() => {});
}

/** Notifications name the opponent only as the player names them (DESIGN §5: never by the name the opponent typed, which
 *  reaches the lock screen unchecked): offered pre-filled once, then editable. */
function Nick(props: { g: Game }) {
  const [edit, setEdit] = createSignal(false);
  // Empty, not their own name: nothing peer-typed reaches the lock screen unless the receiver chooses it — typing, or the
  // explicit "Use 'Ana'" (DESIGN §5: the receiver's own name for them).
  const [v, setV] = createSignal(props.g.nick ?? '');
  const save = async () => {
    // (Nothing typed: nothing saved — the prompt stays.)
    if (!v().trim()) return;
    const nick = cleanName(v()) || undefined;
    // Every game with this person (the same identity) goes by it.
    for (const g of await db.all<Game>('games')) if (g.id === props.g.id || (props.g.oppIdentity && g.oppIdentity === props.g.oppIdentity)) await db.update<Game>('games', g.id, c => c && { ...c, nick });
    setEdit(false);
    send({ t: 'changed', game: props.g.id });
  };
  return (
    <Show when={!props.g.nick || edit()} fallback={<p class="muted small">Notifications call them “{props.g.nick}” · <button class="link" onClick={() => setEdit(true)}>change</button></p>}>
      <form class="row small" onSubmit={e => { e.preventDefault(); save(); }}><span class="muted">Name in your notifications:</span>
        <input value={v()} placeholder={props.g.oppName} onInput={e => setV(e.currentTarget.value)} maxLength={NAME_MAX} aria-label="Name in your notifications" />
        <button type="submit">Save</button>
        <Show when={!props.g.nick && !v().trim() && props.g.oppName && props.g.oppName !== DEFAULT_NAME}><button type="button" class="link" onClick={() => { setV(props.g.oppName); save(); }}>Use “{props.g.oppName}”</button></Show></form>
      <Show when={!props.g.nick}><p class="muted small">Until you save one they say “your opponent”.</p></Show>
    </Show>
  );
}

/** The privacy page (DESIGN §1, GDPR): every third party this build talks to, what they see, and what forgetting means. */
function Privacy() {
  return (
    <div class="card about">
      <h2>Privacy</h2>
      <p>Rejoinder has no accounts and no game server: your player, your games and your settings live in this browser.
        This site's host serves the app's files and sees your IP address, as any website's does.</p>
      <Show when={NETWORK} fallback={<p>This version plays the bot on this device only: it talks to nothing but this site.</p>}>
        <h3 class="section">Who else your app talks to</h3>
        <ul>
          <li><b>Nostr relays</b> carry games between players: {BUILD_RELAYS.map(r => new URL(r.url).host).join(', ')}, and those an invite or an earlier version names. They see your IP address and store your game's messages, encrypted end to end under keys made for that game alone (not your player). Once your recovery phrase is shown or saved to a passkey, they also keep an encrypted copy of each of your games for your other devices, all signed by one key of yours: a relay can count your games and see when they change, not what they hold.</li>
          <Show when={PUSH.worker} fallback={<li><b>{new URL(PUSH.base).host}</b> (an ntfy service) delivers notifications: it sees your IP address, this browser’s push address and your notification topics.</li>}>
            <li><b>{new URL(PUSH.base).host}</b> (Rejoinder’s own notification service, run by the people looking after Rejoinder on Cloudflare) delivers notifications: it sees your IP address, this browser’s push address and your notification topics. It also keeps your games’ latest moves for you, encrypted, for up to 60 days — so a move reaches you even if relays lose it — and your invites’ short links, encrypted and unsigned by you, until they expire (a week at most). “Forget me” in Settings deletes your push address, topics and the moves kept there at once; a game in progress or an open invite puts the address and topics back, to go on notifying you.</li>
          </Show>
          <li><b>Your opponent's notification service</b> (the one their app names) receives your moves, encrypted, so they reach their phone.</li>
          <li>Anyone holding one of your invite links knows that invite’s notification topic (that’s how its first answer reaches you); it changes if it is flooded. Anyone who has played you knows your topic, so {PUSH.worker ? 'they could send to it — only your app can read what it keeps' : 'they could read the games’ messages it carries (encrypted, under keys only you two hold) and when they were sent'}.</li>
          <li><b>Your passkey provider</b> (Google Password Manager, iCloud Keychain…), if you save your player to a passkey: the passkey holds your recovery phrase’s seed.</li>
          <li><b>Your browser's push service</b> (Google's for Chrome, Mozilla's for Firefox, Apple's on iPhone) carries notifications to this device.</li>
        </ul>
        <h3 class="section">What isn't sent</h3>
        <p>No analytics or advertising. "Report a problem" only copies a log, encrypted for the people looking after Rejoinder, for you to send yourself.</p>
        <h3 class="section">Forgetting</h3>
        <p>Clearing this site's data in your browser removes your player and games from this device — press “Forget me” first: nothing can ask for the rest afterwards. “Forget me” in Settings asks the relays to delete the copies kept for your other devices and your moves in finished games{PUSH.worker ? ' — Rejoinder’s notification service deletes those from your opponents’ mailboxes too — and deletes what that service keeps for you' : ''}. Copies of your games' encrypted messages may stay on relays.</p>
      </Show>
      <p><a href="#/">Back to your games</a></p>
    </div>
  );
}

/** A "share move" link for a game this browser doesn't hold (DESIGN §5): the move was meant for the app where its game
 *  lives. */
function SharedElsewhere(props: { why: string }) {
  return (
    <div class="card">
      <Show when={props.why !== 'mine'} fallback={<><h2>This is your own move’s link</h2><p>Send it to your opponent: it brings them your move.</p></>}>
      <Show when={props.why !== 'newer'} fallback={<><h2>This move needs a newer Rejoinder</h2><p>Reload the page to update, then open the link again.</p></>}>
      <Show when={props.why !== 'damaged'} fallback={<><h2>This move’s link is incomplete</h2><p>Part of it was lost on the way (some apps cut long links). Ask for it to be sent again — or open Rejoinder: the move reaches your game there too.</p></>}>
        <h2>This move is for a game in another browser or app</h2>
        <p>Open Rejoinder where you play this game{IOS ? ' — if that’s the app on your Home Screen, open it from there' : ''}. The move reaches it there too.</p>
        <Show when={inApp}><p class="muted">This link opened inside another app. Open it in {IOS ? 'Safari' : 'Chrome'} if that’s where you play.</p></Show>
      </Show>
      </Show>
      </Show>
      <div class="row gap-top"><a class="button" href="#/">Home</a></div>
    </div>
  );
}

const [toast, setToast] = createSignal('');
const sayToast = (m: string) => { setToast(m); setTimeout(() => setToast(t => t === m ? '' : t), 5000); };

/** The share sheet; else the clipboard, saying so. `url` absent: text only (standalone iOS nudges). */
function share(text: string, url?: string) {
  const all = url ? `${text} ${url}` : text;
  // Where copying isn't allowed either, the text to copy by hand.
  const byHand = () => { window.prompt('Copy this and paste it into your chat:', all); };
  const copy = () => { if (!navigator.clipboard) byHand(); else navigator.clipboard.writeText(all).then(() => sayToast('Copied — paste it into your chat.'), byHand); };
  // A cancelled sheet is the player's choice; any other refusal falls back to copying.
  if (navigator.share) navigator.share(url ? { text, url } : { text }).catch(e => { if ((e as Error)?.name !== 'AbortError') copy(); });
  else copy();
}

function OfferView(props: { id: string }) {
  const data = live(async () => {
    const o = await db.get<Offer>('offers', props.id), sentIn = o?.sentIn ?? o?.rematchIn;
    const last = sentIn ? await db.get<Game>('games', sentIn) : undefined;
    const after = last && await nextGame(last, await db.all<Offer>('offers'), await db.all<Game>('games'));
    return {
      o,
      games: (await db.all<Game>('games')).filter(g => g.offer === props.id),
      // The finished game a rematch invite goes in: sent, or waiting for its short link (games.ts noteRematch).
      sentTo: sentIn ? { name: last?.oppName, sent: !!o?.sentIn } : undefined,
      // (We invited each other at once, and hers is the one to take — else both would wait here for the other — or was taken.)
      hers: after?.hers, later: o?.superseded ? after?.later : undefined,
    };
  });
  const [link] = createResource(() => data()?.o, o => inviteLink(o));
  const [qrOn, setQrOn] = createSignal(false);
  // Offline when it was made: the short link's record goes up when the page opens again or the network returns (and
  // again every 12 h while open).
  createEffect(() => { const o = data()?.o; if (o) shorten(o.id).catch(() => {}); });
  const online = () => { const o = data()?.o; if (o) shorten(o.id).catch(() => {}); };
  window.addEventListener('online', online);
  onCleanup(() => window.removeEventListener('online', online));
  // A few seconds for the short link before the long one shows (DESIGN §5: ~450 characters read as spam).
  const [waited, setWaited] = createSignal(false);
  const wt = setTimeout(() => setWaited(true), 3000);
  onCleanup(() => clearTimeout(wt));
  const accepts = () => [...(data()?.games ?? [])].sort((a, b) => Number(!!a.declined) - Number(!!b.declined) || (a.acceptKey?.[0] ?? 0) - (b.acceptKey?.[0] ?? 0));
  /** As many takers as the invite allows. */
  const used = () => !!data()?.o?.max && accepts().filter(g => !g.declined).length >= data()!.o!.max!;
  const sentTo = () => data()?.sentTo;
  /** Withdrawn once the relays were asked whether someone accepted while this device was away (4 s at most; the first to
   *  answer, the others a moment more): then the invite is used, and stays. */
  const [cancelling, setCancelling] = createSignal(false);
  const cancelIt = async () => {
    const h = location.hash;
    if (!confirm('Cancel this invite? Whoever has it already can still accept it, and would wait for you in a game you won’t see: tell them.')) return;
    setCancelling(true);
    // (The app just opened: its relays are still being set up. Connected anew: a connection that died unnoticed answers
    // nothing.)
    const asked = (async () => { for (let i = 0; !pool && i < 40; i++) await sleep(100); pool?.revive(61e3); await pool?.resync(false, props.id); await sleep(500); })();
    await Promise.race([asked, sleep(4000)]).catch(() => {});
    if (await cancelOffer(props.id).finally(() => setCancelling(false)) && location.hash === h) go('#/');
  };
  /** Extra Accepts are loud (DESIGN §6): by name (normalised as apply.ts's sameFriend), whose same-name Accepts the
   *  inviter chooses between in the game screen. */
  const extras = () => {
    const l = accepts();
    if (l.length < 2) return '';
    const norm = (n: string) => n.trim().replace(/\s+/g, ' ').toLowerCase();
    const names = [...new Set(l.map(g => norm(g.oppName)))];
    const one = names.length === 1 && names[0] !== DEFAULT_NAME.toLowerCase();
    return one
      ? `${l.length} accepts from ${l[0].oppName}: probably another browser or app on their phone (or someone trying for a better start). You keep the one they play in; the other counts for nothing.`
      : `${l.length} accepts — the first is played${data()!.o!.max ? '; the others were declined automatically, and nobody loses anything' : ''}.`;
  };
  return (
    <Show when={data()?.o} fallback={<div class="card">{data.error ? <><p>Couldn’t load this invite ({String(data.error?.message ?? data.error)}).</p><div class="row gap-top"><button class="primary" disabled={data.loading} onClick={() => data.refresh()}>Try again</button></div></> : !data() ? 'Loading…' : 'This invite is gone.'}</div>}>
      <Show when={!data()!.hers} fallback={<div class="card"><b>{sentTo()?.name} invites you to a new game</b><p class="muted">You invited each other at the same moment: take this one.</p><div class="row gap-top"><a class="button primary" href={'/' + data()!.hers}>Open the invite</a></div></div>}>
      <Show when={!data()!.later || accepts().length} fallback={<div class="card"><b>Your next game with {sentTo()?.name}</b><div class="row gap-top"><a class="button primary" href={'#/g/' + data()!.later!.id}>Open it</a></div></div>}>
      <div class="card">
        <h2>{inviteFor(data()!.o!.nick ?? sentTo()?.name, 'Invite a friend')}</h2>
        <Show when={!used()} fallback={<Show when={accepts().find(g => !g.declined)}>{g => <><p>{g().oppName} accepted.</p><p><a class="button primary" href={'#/g/' + g().id}>Open the game</a></p></>}</Show>}>
          {/* (Expired unanswered: nothing to share — a new invite instead.) */}
          <Show when={data()!.o!.expires > (tick(), now()) || accepts().length} fallback={<><p>This invite expired before anyone accepted it.</p><p><a class="button primary" href={(id => id ? '#/g/' + id : '#/')(data()!.o!.sentIn ?? data()!.o!.rematchIn)}>Make a new one</a></p></>}>
          <Show when={sentTo()?.name}><p class={sentTo()!.sent ? 'ok' : 'muted'}>{sentTo()!.sent ? `Sent to ${sentTo()!.name} in your game ✓` : `It goes to ${sentTo()!.name} in your game once its short link is up`} — or send the link another way.</p></Show>
          <p>Send this link to the person you want to play. {data()!.o!.max === 1 ? 'The first to accept plays. ' : ''}The invite expires in {about(data()!.o!.expires - now())}.</p>
          <Show when={data()!.o!.short || waited()} fallback={<p class="muted">Making a short link…</p>}>
            <input class="wide" readonly aria-label="The invite’s link" value={link()} onFocus={e => e.currentTarget.select()} />
            <div class="row gap-top"><button class="primary" onClick={() => share('Play Rejoinder with me — a free word game, no account or ads', link() ?? '')}>Share</button>
              <button onClick={() => setQrOn(v => !v)} aria-expanded={qrOn()}>QR code</button></div>
            <Show when={qrOn() && link()} keyed>{l => <div class="gap-top"><Qr text={l} label="QR code of the invite link" /><p class="muted small">Your friend scans it with their phone’s camera.</p></div>}</Show>
          </Show>
          <Show when={!accepts().length}><p class="muted small"><button class="link" disabled={cancelling()} onClick={cancelIt}>{cancelling() ? 'Cancelling…' : 'Cancel this invite'}</button></p></Show>
          </Show>
        </Show>
      </div>
      </Show>
      </Show>
      <Show when={extras()}><div class="card banner"><b class="warn">{extras()}</b></div></Show>
      {/* (One accept and the invite used by it: its game is the button above.) */}
      <Rows each={used() && accepts().length === 1 ? [] : accepts()}>{g => <a class="card" href={'#/g/' + g.id}><b>{g.oppName} accepted</b><div class="muted">{ago((g.acceptKey?.[0] ?? 0) * 1000 || g.created)}{g.declined ? ' · declined automatically' : ''}</div></a>}</Rows>
    </Show>
  );
}

function JoinLink(props: { s: string }) {
  // Match locally against stored games first (both seats, existing/restored, works offline without hitting relays),
  // redirecting via location.replace so browser Back exits cleanly in one tap.
  const [inv, { refetch }] = createResource(() => props.s, async s => {
    try {
      const existing = await findGameByInvite(s);
      // (Left for another screen meanwhile: no redirect.)
      if (existing) { if (location.hash === '#j=' + s) location.replace('#/g/' + existing); return 'redirect' as const; }
      return await (s.length === 22 ? fetchShort(s) : parseInvite(s));
    } catch { return 'offline' as const; }   // (the referee module didn't load: once its timeout, not twice)
  });
  return <Show when={!inv.loading && inv() !== 'redirect'} fallback={<div class="card">Opening the invite…</div>}>
    <Show when={inv() !== 'unknown-list'} fallback={<div class="card">This invite was made with a newer version of Rejoinder. Reload the page to update, then open the link again.</div>}>
      <Show when={inv() !== 'offline'} fallback={<div class="card"><p>This invite needs the network to open. Check your connection.</p><div class="row gap-top"><button class="primary" onClick={() => refetch()}>Try again</button></div></div>}>
        <Show when={inv() !== 'newer'} fallback={<div class="card">This invite was made with another version of Rejoinder. Reload the page to update and open the link again; if that doesn’t help, ask for a new invite.</div>}>
        <Show when={inv() !== 'gone'} fallback={<div class="card">This invite has expired or can’t be found. Ask for a new one.</div>}>
          <Join invite={(inv() as Invite | null) ?? null} />
        </Show>
      </Show>
    </Show>
    </Show>
  </Show>;
}

/** In-app browsers keep their own storage, so an Accept there would strand the game (DESIGN §6's honest double Accept):
 *  routed to the system browser before any identity exists (app.ts makes none there). */
const inApp = IN_APP(navigator.userAgent);

function Join(props: { invite: Invite | null }) {
  const [name, setName] = createSignal(localStorage.getItem('name') ?? '');
  const [err, setErr] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [back, setBack] = createSignal(false);
  const [callThem, setCallThem] = createSignal(false);
  const i = props.invite;
  // (A way back to an invite left for Settings is offered once, for the invite last left: this one is showing again.)
  try { sessionStorage.removeItem('afterRestore'); } catch { /* storage blocked */ }
  // A returning player on a new device or browser: their passkey in the name field's autofill restores them in one tap
  // before accepting (DESIGN §7b) — only while this device holds no games or invites of its own.
  const ac = new AbortController();
  onCleanup(() => ac.abort());
  if (i && !inApp) (async () => {
    if (!(await holdsNothing())) return;
    const seed = await seedFromAutofill(ac.signal);
    if (!seed || !(await holdsNothing())) return;
    const { sk } = await derive(seed);
    // (The identity this page made at load holds nothing: no switching back to it.)
    await restore(seed, sk, null);
    // That passkey holds this player now (as Settings' "Continue with passkey" records).
    await db.kv.set('passkey', { at: Date.now(), seed: hex(seed) });
    setBack(true);
    send({ t: 'changed' });
    // Its games come in from the self-index (an Accept made elsewhere is adopted by accept() itself), its name with them.
    indexSync().then(bringName).then(() => setName(n => n || (localStorage.getItem('name') ?? ''))).catch(() => 0);
  })().catch(e => setErr(String((e as Error)?.message ?? e)));
  const go2 = async () => {
    if (!i || busy()) return;
    const tapAt = Date.now();
    setBusy(true);
    const p = perm() === 'default' ? askNotifications() : null;
    keepStorage();
    try {
      localStorage.setItem('name', name());
      // Not awaited: the invite names this player's endpoints either way (Android's prompt may stay pending).
      void p;
      const g = await accept(i, name().trim() || (i.s ? deviceLabel() : DEFAULT_NAME));
      if (callThem() && cleanName(i.n)) await db.update<Game>('games', g.id, c => c && { ...c, nick: cleanName(i.n) });
      // Tap-to-rack (DESIGN §14: the soak measures it): from this tap to the game showing (GameView).
      await db.kv.set('tapAt:' + g.id, tapAt);
      location.replace('#/g/' + g.id);
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); setBusy(false); }
  };
  // Said before the Accept tap: an expired invite, or one's own.
  // (Mine from another device too: the offer key follows from my identity.)
  const [mine] = createResource(() => i?.o, async () => !inApp && !!i && await ownInvite(i));
  /** What only a first visit needs: a way to the player's other device, a name for the friend. */
  const [first] = createResource(() => i, async i => ({ device: await holdsNothing(), friend: !(await knownNick(i.inviter)) }));
  return (
    <Show when={i} fallback={<div class="card">This link is damaged. Ask for a new one.</div>}>
    <Show when={i!.x * 1000 > now()} fallback={<div class="card">This invite has expired. Ask {i!.n} for a new one.</div>}>
    <Show when={!mine()} fallback={<div class="card">This is your own invite (made on this device or another of yours): send it to the person you want to play.</div>}>
      <div class="card">
        <h2>{i!.s ? `Delivery test for ${i!.n}` : `${i!.n} invited you to a game`}</h2>
        <Show when={i!.h}><p>Head start: +{i!.h!.pts} to {i!.h!.to === 'taker' ? 'you' : i!.n}.</p></Show>
        <Show when={!i!.s && i!.t[0] > 0}><p>{paceText(i!.t[0] * 1000)} per move{i!.t[1] ? `, with ${paceText(i!.t[1] * 1000)} in the bank` : ''}.</p></Show>
        <Show when={!i!.s}><p class="muted">{i!.even ? 'Even luck is on: the draws are balanced, so neither of you ends up with much luckier tiles.' : 'Even luck is off: tiles are drawn at random.'}</p></Show>
        <Show when={!inApp && (i!.s || perm() === 'default' || noPushHere(navigator.userAgent) || (IOS && !installed()))}><p class="muted">{i!.s ? 'This device will receive a silent test move now and then and confirm it. Install the app and allow notifications, then leave it be.' : noPushHere(navigator.userAgent) ? 'Firefox for Android can’t get this app’s notifications; Chrome can.' : IOS && !installed() ? 'To hear when it’s your turn, an iPhone or iPad needs Rejoinder on your Home Screen (Share › Add to Home Screen): best before you accept.' : 'Allow notifications when asked, so you hear when it’s your turn.'}</p></Show>
        <Show when={!inApp} fallback={<p class="warn">This link opened inside another app, which would keep the game to itself. Open it in {IOS ? 'Safari' : 'Chrome'} instead (⋮ or Share › Open in browser), then accept there.</p>}>
          <form class="row" onSubmit={e => { e.preventDefault(); go2(); }}>
            <input placeholder={i!.s ? 'Name this device (e.g. Mum’s phone)' : 'Your name'} autocomplete="username webauthn" value={name()} onInput={e => setName(e.currentTarget.value)} maxLength={NAME_MAX} />
            <button type="submit" class="primary" disabled={busy()}>{i!.s ? 'Start' : 'Accept'}</button>
          </form>
          {/* DESIGN §5: notifications name her only as the receiver chooses — this one tap, or later in the game. */}
          <Show when={!i!.s && cleanName(i!.n) !== DEFAULT_NAME && first()?.friend}>
            <label class="check small"><input type="checkbox" checked={callThem()} onChange={e => setCallThem(e.currentTarget.checked)} /> Call them “{cleanName(i!.n)}” in your notifications</label>
          </Show>
        </Show>
        <Show when={back()}><p class="ok">Welcome back: you’ll play as the player from your passkey.</p></Show>
        <Show when={err()}><p class="bad">{err()}</p></Show>
        <Show when={IOS && !installed()}>
          <p class="muted">Installed Rejoinder? <button class="link" onClick={() => { const p = () => window.prompt('Copy this invite:', location.href); navigator.clipboard ? navigator.clipboard.writeText(location.href).then(() => sayToast('Copied — open Rejoinder and tap Paste invite.'), p) : p(); }}>Copy the invite</button>, open the app, and paste it there.</p>
        </Show>
        {/* (The invite kept: once the player is carried on, Settings leads back to it.) */}
        <Show when={!inApp && first()?.device}><p class="muted small"><a href="#/settings/restore" onClick={() => { try { sessionStorage.setItem('afterRestore', location.hash); } catch { /* storage blocked */ } }}>Already playing on another device?</a></p></Show>
      </div>
    </Show>
    </Show>
    </Show>
  );
}

function deviceLabel() {
  const ua = navigator.userAgent;
  const os = /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'Device';
  const br = /Firefox\//.test(ua) ? 'Firefox' : /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  return `${br} on ${os}`;
}

/** DESIGN §14: on a computer, what pushes need — a browser window open (Windows and Linux Chrome quit with their last
 *  window); a Mac's keeps running with none until quit. (iPadOS reports a Mac: IOS tells it apart.) */
const DESKTOP = !/Android|iPhone|iPad|Mobile/.test(navigator.userAgent) && !IOS;
const DESKTOP_PUSH = /Macintosh/.test(navigator.userAgent)
  ? 'On a Mac, notifications come while the browser is running — its windows can be closed, but quitting it (⌘Q) stops them until it opens again.'
  : 'On a computer, notifications come only while a browser window is open (minimised is fine): closing the last one stops them until it opens again.';

/** Permission in context; install (Chrome exempts installed apps from revoking notification permission); for the
 *  delivery test, the registration state at a glance. */
function DeviceSetup(props: { game: Game }) {
  const [bump, setBump] = createSignal(0);
  const off = onInstallChange(() => setBump(x => x + 1));
  onCleanup(() => { off(); });
  const reg = live(() => db.kv.get<RegState>('reg'));
  const soak = props.game.kind === 'soak';
  return (
    <div class="card">
      <Show when={perm() !== 'granted'} fallback={<Show when={soak}><p class="ok">Notifications on{reg()?.ok ? ' and confirmed by the notification service.' : ' — confirming with the notification service…'}</p></Show>}>
        <p>{soak ? 'Allow notifications so test moves can be confirmed while the app is closed.' : `Get notified when ${props.game.oppName} moves.`}</p>
        <Show when={perm() !== 'denied'} fallback={<p class="warn">Notifications are off. {blockedText()}</p>}>
          <button class="primary" onClick={() => askNotifications().then(() => setBump(x => x + 1))}>Turn on notifications</button>
        </Show>
      </Show>
      <Show when={DESKTOP && !soak}><p class="muted small">{DESKTOP_PUSH}</p></Show>
      <Show when={(bump(), perm() !== 'denied' && (!installed() && /Android/.test(navigator.userAgent) || soak && !installed()))}>
        <p>{canInstall() ? 'Install the app so notifications keep working.' : 'Install the app from the browser menu (“Install app” or “Add to Home screen”) so notifications keep working.'}</p>
        <Show when={canInstall()}><button onClick={() => install()}>Install</button></Show>
      </Show>
    </div>
  );
}

/** DESIGN §5: when her acks show my pushed moves reach her only when she opens the app, I'm told, with a nudge. */
function brokenForThem(mine: StoredEvent[]): boolean {
  // Measured from when the push went out (a move published late from an offline outbox must not count).
  const sentAt = (e: StoredEvent) => Math.min(...(e.push?.tries ?? []).filter(tryOk).map(t => t.at));
  const pushed = mine.filter(e => e.kind === 'move' && e.ack && Number.isFinite(sentAt(e))).slice(0, 3);
  // Her receipt time (the ack's rt, her corrected clock) against when the push went out.
  return pushed.length >= 2 && pushed.every(e => e.ack!.path === 'catchup' && (e.ack!.rt ?? e.ack!.at) - sentAt(e) > 15 * 60e3);
}

/** The game's state in a sentence (DESIGN §6b: the score only — no skill line for friend games yet). */
function resultLine(g: Game): string {
  const o = outcome(g);
  const t = g.terminal;
  if (t?.provisional) return g.turn === 'opp' ? `The win is claimed: ${g.oppName}’s time ran out.` : `${g.oppName} claims the game on time.`;
  if (!o || !t) return '';
  // The winner's first ("Ana won, 368–351"), each with its start (the second player's, any head start), as the board's scores
  // show them. (Game.scores is mine first; starts are by seat.)
  const me_ = seat(g), st = g.starts ?? [0, 0];
  const mine = g.scores[0] + st[me_], hers = g.scores[1] + st[1 - me_];
  const sc = o === 'lost' ? `${hers}–${mine}` : `${mine}–${hers}`;
  // An abort: both agreed (seat 2: nothing counts), or one side declined (the taker) or withdrew (the inviter) before
  // the inviter's first move — a loss for that side (DESIGN §6).
  const quit = t.seat === seat(g) ? (g.host ? 'You withdrew the game' : 'You declined the game') : (g.host ? `${g.oppName} declined the game` : `${g.oppName} withdrew the game`);
  const how = ({ 1: o === 'won' ? `${g.oppName} resigned` : 'You resigned', 2: o === 'won' ? `${g.oppName}’s time ran out` : 'Your time ran out',
    3: quit, 6: 'Ended after the scoreless turns', 7: 'Ended by agreement', 8: 'The game reached its turn limit' } as Record<number, string>)[t.end];
  if (t.end === 3 && t.seat === 2) return 'You both agreed to call the game off: nothing counts.';
  if (t.end === 3) return `${how}: ${o === 'won' ? 'you win' : `${g.oppName} wins`}.`;
  // (A resignation or a timeout decides whatever the scores: they're said as they stood.)
  if (t.end === 1 || t.end === 2) return `${how}: ${o === 'won' ? 'you won' : `${g.oppName} won`}. The score stood at ${sc}${st[0] || st[1] ? ' with the starts' : ''}.`;
  return `${how ? how + '. ' : ''}${o === 'won' ? 'You won' : o === 'lost' ? `${g.oppName} won` : 'A tie'}, ${sc}${st[0] || st[1] ? ' (with the starts)' : ''}.`;
}


function GameView(props: { id: string }) {
  // Its notifications closed whenever it's in sight (not by a page loaded out of it, which would take back a push's alert).
  const seen = () => { if (document.visibilityState === 'visible') closeNotifications(props.id).catch(() => {}); };
  seen();
  document.addEventListener('visibilitychange', seen);
  onCleanup(() => document.removeEventListener('visibilitychange', seen));
  const data = live(async () => {
    const g = await db.get<Game>('games', props.id);
    // My own moves (and Accept), newest first: the delivered tick reads their receipts.
    const evs = (await db.all<StoredEvent>('events', 'game', props.id)).filter(e => e.kind === 'move' || e.kind === 'join').sort((a, b) => b.created - a.created || b.at - a.at);
    const out = await db.all<OutEntry>('outbox', 'game', props.id);
    // A locally refused event (an Accept too late, an event at an applied place in the chain): no dispute states,
    // just "refused" and a way to report it (DESIGN §5).
    const refused = g?.refused ?? 0;
    // What comes after it (apply.ts nextGame): a later game with her, her invite to take, or mine.
    const after = g ? await nextGame(g, await db.all<Offer>('offers'), await db.all<Game>('games')) : null;
    const next = after?.later ? { text: `Your next game with ${g!.oppName}`, href: '#/g/' + after.later.id } : after?.mine ? { text: `You invited ${g!.oppName} to a new game`, href: '#/o/' + after.mine.id } : null;
    const hers = after?.hers;
    // (The same friend's other Accepts, while neither game has started: chosen between below, before the board shows.)
    return { g, evs, out, refused, next, hers, twins: g ? await twinsOf(g) : [] };
  });
  const g = () => data()?.g;
  const next = () => data()?.next;
  const hers = () => data()?.hers;
  // The taker's tap-to-rack: the Accept tap to the game showing (its rack, in real games), kept for the next ack (soak
  // games report it) and the log.
  createEffect(() => {
    const x = g();
    if (!x || x.host || joining()) return;
    db.kv.get<number>('tapAt:' + x.id).then(async t => {
      if (!t) return;
      await db.kv.del('tapAt:' + x.id);
      await db.kv.set('tapToRack:' + x.id, Date.now() - t);
      await db.log({ game: x.id, ev: 'tap-to-rack', ms: Date.now() - t });
    }).catch(() => {});
  });
  // Once a friend game shows (never before the taker's rack: tap-to-rack), the engine and its lists into the offline
  // cache (sw.ts __PRECACHE_LATER__).
  let precached = false;
  createEffect(() => { if (!precached && g()?.kind === 'friend' && !joining()) { precached = true; navigator.serviceWorker?.ready.then(r => r.active?.postMessage({ t: 'precache-later' })).catch(() => {}); } });
  const twins = () => data()?.twins ?? [];
  // The board shown (no twin to choose between): marked — the same friend's Accept arriving later is set aside, the rack
  // having shown (DESIGN §6; device-local, so only twins go by it).
  createEffect(() => {
    const x = g();
    if (x?.host && x.kind === 'friend' && !x.declined && !x.shown && !twins().length)
      db.update<Game>('games', x.id, c => c && !c.declined && !c.shown ? { ...c, shown: true } : undefined).catch(() => {});
  });
  // (A twin whose friend moved by a path that settles nothing — a rebuild, a self-index merge — is set aside on open.)
  let settled = false;
  createEffect(() => { const x = g(); if (!settled && x?.host && x.offer && !x.declined && x.seq > 2) { settled = true; settleOffer(x.offer).catch(() => {}); } });
  const [moveErr, setMoveErr] = createSignal('');
  const [acting, setActing] = createSignal(false);
  /** One thing at a time, the game read again before the next: a second tap mustn't act on what the first has changed. */
  const act = async (f: () => Promise<unknown>, refused = 'That can’t be done any more: the game has moved on.') => {
    if (acting()) return;
    setMoveErr(''); setActing(true);
    try { await f(); await data.refresh(); }
    catch (e) { setMoveErr(e instanceof RF.RefereeError && e.status === 8 ? refused : String((e as Error)?.message ?? e)); }
    finally { setActing(false); }
  };
  const outOf = (id: string) => data()?.out.find(o => o.id === id);
  /** Keeps one of the same friend's Accepts: the others declared `switched` (each after its game's fetch). */
  const keepTwin = (id: string) => act(async () => {
    // (My other device may have chosen already, or the friend moved meanwhile: every one is fetched first, and the
    // choice stands only if nothing changed — else the screen shows what's there now.)
    const all = [g()!, ...twins()];
    for (const x of all) await pool?.resync(false, x.id);
    const now_ = await Promise.all(all.map(x => db.get<Game>('games', x.id)));
    if (now_.some(x => !x || x.declined || x.seq > 2)) throw new Error('Something changed meanwhile (a move, or your other device chose): look again.');
    for (const o of all.filter(x => x.id !== id)) await declare(o.id, RF.Declare.switched, async () => {
      if (((await db.get<Game>('games', o.id))?.seq ?? 0) > 2) throw new Error(`${o.oppName} has just moved in that one: look again.`);
    });
    if (id !== props.id) go('#/g/' + id);
  });
  /** DESIGN §5: a "delivered to Ana" tick on my latest chain event while she is to move — the view's acked (her stated
   *  receipt, whichever device of mine made it) — delivered only, never "seen" (no social pressure); its absence
   *  explained, never left to read as the app failing; how and when are in Report a problem's view. */
  const delivery = () => {
    const x = g();
    if (!x || x.kind !== 'friend' || x.turn !== 'opp' || !x.lastMine || x.withheld?.id === x.head) return '';
    if (x.acked != null) return `Delivered to ${x.oppName} ✓`;
    if (outOf(x.head) && !outOf(x.head)!.done && !outOf(x.head)!.worker) return 'Sending…';
    // (How many relays or which software took it is Report a problem's: DESIGN §5.)
    return `Sent — not on ${x.oppName}’s device yet (usual while it’s asleep or closed)`;
  };
  /** My latest move waits for her receipt (share move and the nudges are offered then) — not one held for a catch-up (made
   *  offline: my other device may have played there), nor under my claim. */
  const unreceived = () => {
    const x = g(), o = x && outOf(x.head);
    return !!x && x.kind === 'friend' && x.turn === 'opp' && !x.terminal && !!x.lastMine && x.acked == null && x.withheld?.id !== x.head && !(o?.offlineAt && !o.done && !o.worker);
  };

  /** DESIGN §7 clock text, from the referee's deadline (as this device sees it): mine while I am to move; hers while she
   *  is — none until my move is known on a relay (no claim then). Whole sentences (DESIGN §0.1). `x`: the game as the board
   *  shows it (this screen's own copy is read again a moment after the board's). */
  const left = (x: Game) => {
    tick();
    // (Under her claim too, while my own count runs: a move within it beats the claim.)
    const mineRuns = !!x.terminal?.provisional && x.turn === 'me' && x.deadline > now();
    if (x.kind !== 'friend' || (x.terminal && !mineRuns) || !x.deadline) return x.turn === 'opp' && !x.terminal && x.kind === 'friend' && now() - x.headAt * 1000 > 3000 ? `Your ${x.seq <= 2 && !x.host ? 'acceptance' : 'move'} hasn’t gone out yet: ${x.oppName}’s clock starts when it does` : '';
    const d = x.deadline - now(), bank = Math.max(0, x.banks?.[x.turn === 'me' ? 0 : 1] ?? 0), l = d - bank;
    const has = x.turn === 'me' ? 'You have' : `${x.oppName} has`;
    if (l > 0) return `${has} ${span(l)} left` + (bank > 0 ? ` · time bank ${span(bank)}` : '');
    if (d > 0) return `${has} ${span(d)} left in the time bank`;
    // (Not under her promise of more time, said above the board.)
    return x.turn === 'me' ? 'Your time is up' + ((x.given ?? 0) > now() ? '' : `: play before ${x.oppName} claims the win`) : `${x.oppName}’s time is up`;
  };
  const mine = () => data()?.evs ?? [];
  // The taker's game starts (its rack and the coin, in real games) once the Accept is first stored where the inviter will
  // look — the first OK from a relay on the Offer's list, or the Worker's mailbox (DESIGN §6: else the link could be
  // loaded offline, the deal seen, site data cleared and the link loaded again, with nothing published).
  const joining = () => !g()?.host && !!data()?.out.some(e => e.kind === 'join' && !e.list.some(u => e.relays[u]?.ok) && !e.worker);
  /** A "share move" link of my events she lacks (the referee's Share). */
  const shareMove = async () => { const l = await shareLink(props.id); if (l) share('Your move in Rejoinder', l); };
  /** What of mine she lacks, as these controls call it (never "this move": the next one may lie drafted on the board). */
  const lacks = (x: Game) => x.lastMine === 'join' ? 'acceptance' : 'last move';
  /** DESIGN §5 no-push fallback: a standalone iOS opponent gets a text-only nudge (a link would open Safari, without the
   *  installed app's identity); one with no push endpoint, or whose acks show moves reach her only on opening the app,
   *  gets "share move" as the default after-move action — in Play's place while she is to move (NetBoard). */
  const nudge = () => {
    const x = g();
    // Only while my last move is unacknowledged: once her device has it, there is nothing to send. (Nor in its first
    // seconds: her app, open, answers in one or two.)
    if (!x || !unreceived() || (tick(), now() - x.headAt * 1000 < 5000)) return undefined;
    const her = x.oppName;
    if (x.oppIos) return { label: `Remind ${her}`, note: `${her} plays from the Home Screen app: send a reminder to open it.`, go: () => share('Your turn in Rejoinder — open the app.') };
    // (What her Accept or invite said is from before her answer to the notification prompt: only an ack of hers says.)
    const it = lacks(x);
    const why = !x.oppEps?.length || x.oppNoPush ? (x.oppHeard ? `${her} doesn’t get notifications here: send your ${it} as a message` : `${her} may not have notifications on yet: if your ${it} doesn’t arrive, send it as a message`) + ` — it opens straight in ${her}’s browser.`
      : brokenForThem(mine()) ? `${her}’s notifications look broken: your moves only reach ${her} when the app is opened. Send your ${it} as a message.` : '';
    return why ? { label: `Share ${it} with ${her}`, note: why, go: shareMove } : undefined;
  };
  return (
    <Show when={!data.error} fallback={<div class="card"><p>Couldn’t load this game ({String(data.error?.message ?? data.error)}).</p><div class="row gap-top"><button class="primary" disabled={data.loading} onClick={() => data.refresh()}>Try again</button><a class="button" href="#/">Games</a></div></div>}>
    <Show when={g()} fallback={<div class="card">{!data() ? 'Loading…' : <>This game isn’t on this device. <a href="#/">Back to your games</a></>}</div>}>
      <div class="back-bar"><a class="back muted" href="#/">‹ Games</a></div>
      {/* (Shown only with something in it: a result, a claim, a warning — :empty hides it.) */}
      <div class="card status-card">
        {/* (A friend game's names are on its scorebar: the board gets the room.) */}
        <Show when={g()!.kind === 'soak'}><h2>Delivery test</h2></Show>
        <Show when={g()!.declined}>
          {/* Beyond the invite's max takers (DESIGN §5): nobody loses anything. */}
          <p class="big">{g()!.host ? (g()!.terminal?.end === 5 ? `${g()!.oppName}’s other accept is the game.` : `${g()!.oppName}’s accept came after the invite was taken.`) : g()!.terminal?.end === 5 ? 'Your game with this invite is in another browser or on another device.' : 'This game was already taken.'}</p>
          <p class="muted">{g()!.host ? (g()!.terminal?.end === 5 ? 'This one was set aside; nobody loses anything.' : 'It was declined automatically; nobody loses anything.') : g()!.terminal?.end === 5 ? `If you accepted it in another browser or on another device too, ${g()!.oppName} kept that game: play there. Nothing counts against you.` : `Someone accepted ${g()!.oppName}’s invite first. Nothing counts against you — ask ${g()!.oppName} for a new invite.`}</p>
        </Show>
        <Show when={joining() && !g()!.declined}>
          <p class="big">Joining {g()!.oppName}’s game…</p>
          <p class="muted late">Waiting for the network.</p>
        </Show>
        <Show when={g()!.rolledBack && g()!.seq <= g()!.rolledBack!.seq + 1}>
          <p class="warn">Your other device played here first, so the move this device made instead was undone.</p>
        </Show>
        {/* DESIGN §6b: a confirmed move left unsigned (its page closed or stuck), which the game had moved on from. */}
        <Show when={g()!.unsent && g()!.seq <= g()!.unsent!.seq + 1}>
          <p class="warn">The move you confirmed wasn’t sent: the game had moved on before it could go.</p>
        </Show>
        <Show when={g()!.withheld && g()!.seq <= g()!.withheld!.seq + 2 && !(g()!.rolledBack && g()!.seq <= g()!.rolledBack!.seq + 1)}>
          <p class="warn">Your other device played here first while this one was offline, so the move made here wasn’t sent{g()!.withheld!.id === g()!.head && g()!.turn === 'opp' ? `; this screen shows it until ${g()!.oppName} answers` : ''}.</p>
        </Show>
        <Show when={g()!.kind === 'friend' && !joining() && !g()!.declined}>
          {/* (Whose turn the board's scores say: the line only for an end or a claim.) */}
          <Show when={g()!.terminal}><p class="big">{resultLine(g()!)}</p></Show>
          {/* DESIGN §7: a claim stands with the opponent's concession; until then the game shows the claim, not a result. */}
          <Show when={g()!.terminal?.provisional}><p class="muted">{g()!.turn === 'opp' ? `${g()!.oppName}’s app hasn’t confirmed yet; if a move of ${g()!.oppName}’s made in time arrives, the game goes on.` : g()!.deadline && g()!.deadline! <= (tick(), now()) ? 'Your time is up by your own count too: your app concedes the game.' : 'Your time isn’t up by your own count: play on, and your move beats the claim.'}</p></Show>
          <Show when={g()!.turn === 'me' && (g()!.given ?? 0) > Math.max((tick(), now()), g()!.deadline)}><p class="muted">{g()!.oppName} gave you more time: {g()!.oppName}’s app won’t claim the game before {new Date(g()!.given!).toLocaleString('en', { weekday: 'long', hour: 'numeric', minute: '2-digit' })} — a promise, not a rule.</p></Show>
          <Show when={g()!.turn === 'opp' && (g()!.snoozed ?? 0) > Math.max((tick(), now()), g()!.deadline)}><p class="muted small">You gave {g()!.oppName} time until {new Date(g()!.snoozed!).toLocaleString('en', { weekday: 'long', hour: 'numeric', minute: '2-digit' })}: no claim before then.</p></Show>
          {/* The referee says when a claim may be made (CLAIMABLE): offered as a claim, never as "time ran out". */}
          {/* (CLAIMABLE is the referee's at the time of the view; the stored deadline makes it live here: the same test.) */}
          {/* (On the whole second, as the referee judges a claim: a tap within the deadline's second would be refused.) */}
          <Show when={!g()!.terminal && g()!.turn === 'opp' && (tick(), g()!.deadline > 0 && Math.floor(now() / 1000) * 1000 > g()!.deadline && now() > (g()!.snoozed ?? 0))}>
            <div class="row gap-top">
              <button class="primary" disabled={acting()} onClick={() => confirm(`Claim the win? ${g()!.oppName}’s time is up, and the game ends there.`) && act(() => declare(g()!.id, RF.Declare.claim), 'Not yet: try again in a moment.')}>Claim the win</button>
              <button disabled={acting()} onClick={() => act(() => giveTime(g()!.id, 3 * 864e5))}>Give {g()!.oppName} 3 more days</button>
            </div>
            {/* (apply.ts settleClaims) */}
            <p class="muted small">If you do neither, your app claims the win by itself on {new Date(Math.max(g()!.deadline, g()!.snoozed ?? 0) + 7 * 864e5).toLocaleDateString('en', { weekday: 'long', day: 'numeric', month: 'long' })}.</p>
          </Show>
          <Show when={moveErr()}><p class="bad" role="alert">{moveErr()}</p></Show>
        </Show>
        <Show when={g()!.kind === 'soak'}><p>A delivery test with {g()!.oppName}. Leave the app installed; nothing else to do.</p></Show>
        <Show when={data()?.refused}><p class="warn">An event in this game was refused — <a href="#/debug">Report a problem</a></p></Show>
        {/* DESIGN §6: a choice of 1 her steering doesn't make (only a modified client's) offers a report, no accusation. */}
        <Show when={(data()?.g?.check?.ones ?? 0) > 0}><p class="muted small">Something in this game’s draws didn’t check out — <a href="#/debug">Report a problem</a></p></Show>
      </div>
      <Show when={twins().length}>
        {/* DESIGN §6: the same friend accepted twice (two browsers or devices); keeping one sets the other aside with no
            result — chosen before my rack shows. */}
        <div class="card"><b>{g()!.oppName} accepted twice</b>
          <p class="muted">Probably from two browsers or devices. Keep the game {g()!.oppName} is playing in; the other is set aside and counts for nothing.</p>
          {/* Newest first: the honest case is an in-app browser, then Safari or Chrome (DESIGN §6). */}
          <For each={[g()!, ...twins()].sort((a, b) => ((b.acceptKey?.[0] ?? 0) * 1000 || b.created) - ((a.acceptKey?.[0] ?? 0) * 1000 || a.created) || b.created - a.created)}>{(x, i) => (
            <div class="row gap-top"><span>Accepted {ago((x.acceptKey?.[0] ?? 0) * 1000 || x.created)}{i() === 0 ? ' (the newer)' : ''}{x.id === g()!.id ? ' (this one)' : ''}
              {/* (Where, as its Accept says — not whether it has notifications: it is signed before the prompt is answered.) */}
              <span class="muted">{x.oppIos ? ' · in an iPhone app' : x.oppFcm ? ' · in a Chrome-based browser' : ''}</span></span>
              <button disabled={acting()} onClick={() => keepTwin(x.id)}>Keep this one</button></div>
          )}</For>
          <Show when={moveErr()}><p class="bad">{moveErr()}</p></Show>
        </div>
      </Show>
      {/* Once it's over, the next game first (DESIGN §6b): her invite to one, else mine to make. */}
      <Show when={g()!.kind === 'friend' && !g()!.declined && g()!.terminal && !g()!.terminal!.provisional}>
        {/* (A next game already arranged — my invite sent in this game, or a later game with her — is linked, not made
            again: a second invite would alert her twice.) */}
        <Show when={!next()} fallback={<div class="card"><b>{next()!.text}</b><div class="row gap-top"><a class="button" href={next()!.href}>Open it</a></div></div>}>
          <Show when={hers()} fallback={<Rematch g={g()!} />}>
            <div class="card"><b>{g()!.oppName} invites you to a new game</b><div class="row gap-top"><a class="button primary" href={'/' + hers()}>Open the invite</a></div></div>
          </Show>
        </Show>
      </Show>
      <Show when={g()!.kind === 'friend' && !joining() && !g()!.declined && !twins().length}>
        {/* Under its scores, two fixed lines (the board keeps its size from turn to turn): my last move's delivery (her
            last move, NetBoard's own), the clock. */}
        <NetBoard id={props.id} clock={left} meanwhile={nudge()}
          delivery={delivery() ? <p class="muted small lastmove last" data-id={g()!.head}>{g()!.lastMine === 'join' ? 'Your acceptance' : 'Your last move'}: {(tick(), delivery())}</p> : undefined} />
      </Show>
      {/* Below the board (DESIGN §8: on a phone the board gets the screen): what to call her, the game's terms, walking
          away. */}
      <Show when={g()!.kind === 'friend' && !g()!.declined}>
        <div class="card">
          <Show when={!nudge() && unreceived()}>
            {/* Share move is always at hand (pushes can fail unseen until acks show it). */}
            <p class="muted small"><button class="link" onClick={shareMove}>Send your {lacks(g()!)} as a message</button></p>
          </Show>
          {/* (Not on a finished game without one: notifications are over.) */}
          <Show when={!g()!.terminal || g()!.nick}><Nick g={g()!} /></Show>
          <Show when={g()!.handicap}>{h => <p class="muted small">Head start: +{Math.abs(h()) / 2} to {(h() > 0) !== !!g()!.host ? 'you' : g()!.oppName}.</p>}</Show>
          <Show when={g()!.even}><p class="muted small">Even luck: the draws are balanced.</p></Show>
          {/* Before the inviter's first move either side may walk away: a loss for that side (DESIGN §6, §7c). */}
          <Show when={!joining() && !g()!.terminal && !g()!.inviterMoved}>
            <p class="muted small"><button class="link" disabled={acting()} onClick={() => confirm(g()!.host ? `Withdraw this game? It counts as a loss against ${g()!.oppName}.` : `Decline this game? It counts as a loss against ${g()!.oppName}.`) && act(() => declare(g()!.id, RF.Declare.abort).then(() => scrollTo({ top: 0, behavior: 'smooth' })))}>{g()!.host ? 'Withdraw the game' : 'Decline the game'}</button></p>
            {/* (Its failure here too: the status card is above the board, out of sight from this button.) */}
            <Show when={moveErr()}><p class="bad" role="alert">{moveErr()}</p></Show>
          </Show>
        </div>
      </Show>
      {/* (Not under a finished game: there are no more moves to hear of.) */}
      <Show when={over(g()!) || !noPushHere(navigator.userAgent)} fallback={<div class="card"><p class="muted">Firefox for Android can’t get this app’s notifications: open the app to see {g()!.oppName}’s moves, or play in Chrome.</p></div>}>
        <Show when={!over(g()!) && (g()!.kind === 'soak' || perm() !== 'granted')}><DeviceSetup game={g()!} /></Show>
      </Show>
    </Show>
    </Show>
  );
}


/** A new game against the same friend (DESIGN §6b): the head start suggested from the games with them (from the second
 *  game on), settable by hand, even luck and the pace as this game had them; the invite goes out as any invite does. */
function Rematch(props: { g: Game }) {
  const [sug] = createResource(() => props.g.oppIdentity, id => suggestHeadStart(id).catch(() => ({ pts: 0, n: 0 })));
  // (After the suggestion: both value games' luck in the one engine worker, and the invite waits for the suggestion.)
  const [h2h] = createResource(() => !sug.loading && props.g.oppIdentity, id => headToHead(id).catch(() => null));
  const rec = (w: number, l: number, t: number) => `${w}–${l}${t ? `–${t}` : ''}`;
  const [pts, setPts] = createSignal<number | null>(null);
  const [to, setTo] = createSignal<'inviter' | 'taker' | null>(null);
  const [even, setEven] = createSignal(props.g.even ?? true);
  const [busy, setBusy] = createSignal(false);
  const [err, setErr] = createSignal('');
  const shown = () => pts() ?? Math.abs(sug()?.pts ?? 0);
  const whom = () => to() ?? ((sug()?.pts ?? 0) < 0 ? 'inviter' : 'taker');
  const go2 = async () => {
    setBusy(true); setErr('');
    try {
      // (The suggestion first, if it's still being worked out — the button says so — unless one was typed.)
      if (pts() === null) for (let i = 0; i < 300 && sug.loading; i++) await new Promise(r => setTimeout(r, 100));
      const tc = props.g.tc ?? TC;
      // The other side starts this time (DESIGN §2: rematches alternate); the invite goes to her in this game too.
      const v = await viewOf(props.g);
      const o = await createOffer(props.g.myName, tc, 'friend', 1, shown() > 0 ? { pts: shown(), to: whom() } : undefined, even(), props.g.nick, v.starter === v.me ? 2 : 1);
      sendRematch(props.g.id, o.id).catch(e => db.log({ game: props.g.id, ev: 'rematch', msg: String(e).slice(0, 100) }));
      go('#/o/' + o.id);
    } catch (e) { setErr(String((e as Error)?.message ?? e)); setBusy(false); }
  };
  return (
    <div class="card">
      <b>Play {props.g.oppName} again</b>
      {/* DESIGN §6b: the head-to-head, and the luck-adjusted record beside it. */}
      <Show when={h2h()}>{r => <p class="muted small">You and <bdi>{props.g.oppName}</bdi>: {rec(r().w, r().l, r().t)}{r().adj ? ` · luck-adjusted ${rec(r().aw, r().al, r().at)}` : ''}</p>}</Show>
      <Show when={sug()?.n}><p class="muted small">Suggested from {sug()!.n === 1 ? 'your game' : `your last ${sug()!.n} games`} with {props.g.oppName}: {sug()!.pts ? `a head start of ${Math.abs(sug()!.pts)} to ${sug()!.pts > 0 ? props.g.oppName : 'you'}` : 'no head start'}.</p></Show>
      <div class="row gap-top">
        <span>Head start</span>
        <input type="number" min="0" max="200" step="1" value={shown() || ''} placeholder="0" aria-label="Head start points" class="narrow"
          onInput={e => setPts(Math.max(0, Math.min(200, Math.round(Number(e.currentTarget.value) || 0))))} />
        <span class="muted">points to</span>
        <select aria-label="Head start goes to" value={whom()} onChange={e => setTo(e.currentTarget.value as 'inviter' | 'taker')}>
          <option value="taker">{props.g.oppName}</option><option value="inviter">me</option>
        </select>
      </div>
      <label class="check"><input type="checkbox" checked={even()} onChange={e => setEven(e.currentTarget.checked)} /> Even luck</label>
      <div class="row gap-top"><button class="primary" disabled={busy()} onClick={go2}>{busy() && sug.loading && pts() === null ? 'Working out the head start…' : `Invite ${props.g.oppName} to a new game`}</button></div>
      <Show when={err()}><p class="bad">{err()}</p></Show>
    </div>
  );
}


/** The recovery phrase (DESIGN §7b): shown on request, attributed; a phrase from another device can replace this
 *  device's identity while it holds nothing yet. */
function Recovery() {
  const [phrase, setPhrase] = createSignal<string[] | null | undefined>(undefined);
  const [input, setInput] = createSignal('');
  const [msg, setMsg] = createSignal('');
  const [pkMsg, setPkMsg] = createSignal('');
  const [showErr, setShowErr] = createSignal('');
  const [phraseQr, setPhraseQr] = createSignal(false);
  const [scanning, setScanning] = createSignal(false);
  // The word list only for typing a phrase (autocomplete) or showing one.
  const [list] = createResource(words);
  const empty = live(holdsNothing);
  const forgot = live(isForgotten);
  const pk = live(passkeyState);
  // Passkeys on Android, desktop and iOS Safari; installed iOS apps after their probe (DESIGN §7b).
  const passkeys = typeof PublicKeyCredential !== 'undefined' && !(IOS && installed());
  const show = async () => {
    // (The player first: on a first visit it is still being made, its seed with it.)
    let pk = '';
    try { pk = await identityPk(); const s = await storedSeed(); reWho(); setPhrase(s ? await phraseOf(s) : null); }
    catch (e) { setShowErr('The words couldn’t be loaded: ' + String((e as Error)?.message ?? e)); return; }
    // (phraseShown: the phrase itself was on screen — the identity can be elsewhere; phraseSeen: the banner's done.)
    await db.kv.set('phraseSeen', Date.now()); await db.kv.set('phraseShown', pk); send({ t: 'changed' });
    // (The games' copies up now, not at the next minute's pass: the other device is looked at next.)
    writePass().catch(() => {});
  };
  /** DESIGN §7b restore: what the phrase holds is shown before switching (its games, from the self-index on the build's
   *  relays); the old seed is kept to switch back. */
  const [backTo, setBackTo] = createSignal<string | null>(null);
  const [pending, setPending] = createSignal<{ seed: Uint8Array; sk: string; pk: string; via: 'words' | 'passkey'; found?: Awaited<ReturnType<typeof preview>> } | null>(null);
  const fp = (pk: string) => pk.slice(0, 4) + '·' + pk.slice(4, 8);
  let lookup = 0, looking: string | null = null;
  const use = async (seed: Uint8Array, via: 'words' | 'passkey' = 'words') => {
    const n = ++lookup;
    setPending(null); setMsg('Looking for this player’s games…');
    const { sk, pk } = await derive(seed);
    if (n !== lookup) return;
    if (pk === await identityPk()) { if (n === lookup) { setPending(null); setMsg(via === 'words' ? 'Those words are this device’s player already.' : 'That passkey is this device’s player already.'); } return; }
    const found = await preview(unhex(sk)).catch(() => undefined);
    if (n !== lookup) return;
    setPending({ seed, sk, pk, via, found });
    setMsg('');
  };
  /** What the phrase holds, in a sentence: "Ana · 12 games (3 in progress)", or why nothing shows. */
  const holds = (p: NonNullable<ReturnType<typeof pending>>) => {
    const f = p.found;
    const who = p.via === 'passkey' ? 'That passkey' : 'These words';
    if (!f || (!f.games && f.answered < f.need)) return `${who}: player ${fp(p.pk)}. Not enough relays answered to look up its games: try again later (switching now is fine; they come in when relays answer).`;
    const newer = f.newer ? ' Some need a newer version of Rejoinder.' : '';
    if (!f.games && f.forgotten) return `${who}: player ${fp(p.pk)}, who asked to be forgotten (“Forget me”): its games aren’t kept for other devices.`;
    if (!f.games) return p.via === 'passkey' ? `No games found for that passkey (player ${fp(p.pk)}). If you expected some, check it's the passkey you saved for Rejoinder.` : `No games found for these words (player ${fp(p.pk)}). If you expected some, check the words and their order.`;
    return `${f.name || 'Player ' + fp(p.pk)} · ${f.games} game${f.games === 1 ? '' : 's'}${f.live ? ` (${f.live} in progress)` : ''}.${newer}`;
  };
  const switchTo = async () => {
    const p = pending();
    if (!p) return;
    lookup++; looking = null;
    await restore(p.seed, p.sk, await storedSeed());
    // From a passkey: that passkey holds this player now (backup state unknown from a sign-in: not claimed).
    if (p.via === 'passkey') await db.kv.set('passkey', { at: Date.now(), seed: hex(p.seed) });
    // The phrase shown, its QR code and what a passkey save would hold were the old player's.
    reWho(); setPhrase(undefined); setPhraseQr(false);
    setPending(null);
    setMsg(`This device now plays as player ${fp(p.pk)}${p.found?.games ? ': bringing in its games…' : '.'}`);
    send({ t: 'changed' });
    const had = (await db.all<Game>('games')).length;
    // (Games brought in, the Worker's mailbox is read from its start: selfindex.ts.)
    await indexSync(p.found?.read).catch(() => 0);
    await bringName();
    const n = (await db.all<Game>('games')).length - had;
    if (p.found?.games) setMsg(`This device now plays as player ${fp(p.pk)}: ${n} game${n === 1 ? '' : 's'} brought in.`);
    // Come from an invite ("Already playing on another device?"): back to it, as this player.
    let back: string | null = null;
    try { back = sessionStorage.getItem('afterRestore'); sessionStorage.removeItem('afterRestore'); } catch { /* storage blocked */ }
    setBackTo(back?.startsWith('#j=') ? back : '#/');
  };
  const prev = live(async () => { const h = await db.kv.get<string>('prevSeed'); return h ? { seed: unhex(h), pk: (await derive(unhex(h))).pk } : null; });
  /** Back to the player before the switch — only while nothing was played here since (its games are in its index). */
  const played = live(async () => {
    const at = (await db.kv.get<number>('restored')) ?? 0;
    return (await db.all<StoredEvent>('events')).some(e => e.at > at && e.kind !== 'ack') || (await db.all<Offer>('offers')).some(o => o.created > at);
  });
  const switchBack = async () => {
    const p = prev();
    if (!p || played()) return;
    const { sk } = await derive(p.seed);
    // The games go in one transaction (a read still running stores nothing once the identity changed: selfindex.ts);
    // the index cursors of the player left go too, so restoring it again reads its records afresh — and its games'
    // confirmed intents, chats and mutes.
    await restore(p.seed, sk, null, { stores: ['games', 'offers', 'outbox', 'events'], kv: /^(ix:|ixh:|ixSkipped:|intent:|chat:|mute:|noted:|whole:)/ });
    reWho(); setPhrase(undefined); setPhraseQr(false);
    setMsg(`This device plays as player ${fp(p.pk)} again.`);
    send({ t: 'changed' });
    // (What its other devices began meanwhile: the relays, connected already, bring only what comes from now on.)
    indexSync().catch(() => {});
  };
  const restoreIt = async () => {
    const text = input().trim().toLowerCase().replace(/\s+/g, ' ');
    if (looking === text) return;
    looking = text;
    try {
      const s = await parsePhrase(text);
      if (!s) { lookup++; setPending(null); setMsg('That isn’t six words from the list — check each word.'); return; }
      await use(s);
    } catch (e) { setMsg('The words couldn’t be looked up: ' + String((e as Error)?.message ?? e)); }
    finally { if (looking === text) looking = null; }
  };
  // Loaded before the tap (iOS drops the user gesture across awaits: credentials.create must be the click's first await).
  const [who, { refetch: reWho }] = createResource(async () => { const pk = await identityPk(); return { seed: await storedSeed(), pk }; });
  const save = async () => {
    setPkMsg('');
    try {
      const w = who();
      // (A first visit makes its player at load: read again, then the next tap saves.)
      if (!w?.seed) { reWho(); setPkMsg('One moment — try again.'); return; }
      const st = await savePasskey(w.seed, localStorage.getItem('name')?.trim() || DEFAULT_NAME, w.pk.slice(0, 8));
      writePass().catch(() => {});
      setPkMsg(st.backedUp ? 'Saved to a passkey, backed up by your password manager.' : 'Saved to a passkey on this device only: keep the six words too.');
    } catch (e) { setPkMsg('No passkey was saved' + ((e as Error)?.name === 'NotAllowedError' ? '.' : ': ' + String((e as Error)?.message ?? e))); }
    send({ t: 'changed' });
  };
  const fromPasskey = async () => {
    try { const s = await seedFromPasskey(); looking = null; await use(s, 'passkey'); }
    catch (e) { setMsg((e as Error)?.name === 'NotAllowedError' ? 'No passkey was chosen.' : String((e as Error)?.message ?? e)); }
  };
  return (
    <div class="card">
      <b>Recovery phrase</b>
      <p class="muted">Six words that are your player: write them down and keep them safe. With them you can carry on from another phone or browser{forgot() ? ' (without your games: you asked to be forgotten)' : ''}. Anyone who has them can play as you{OFFICIAL_HOST ? ` — only ever enter them at ${OFFICIAL_HOST}` : ': never type them into another site'}.</p>
      <Show when={phrase() !== undefined} fallback={<><button onClick={show}>{empty() ? 'Show this device’s own phrase' : 'Show recovery phrase'}</button><Show when={showErr()}><p class="bad">{showErr()}</p></Show></>}>
        <Show when={phrase()}><ol class="phrase">{phrase()!.map(w => <li>{w}</li>)}</ol>
          <p><button onClick={() => { const text = phrase()!.join(' '), p = () => window.prompt('Copy the six words:', text); navigator.clipboard ? navigator.clipboard.writeText(text).then(() => sayToast('Copied — paste the words where you carry on.'), p) : p(); }}>Copy the words</button></p>
          {/* DESIGN §7b device transfer: the six words as a QR code (plain text, no link — a URL would sit in browser
              history), for this player's other device to scan. */}
          <Show when={phraseQr()} fallback={<button class="link" onClick={() => setPhraseQr(true)}>Show as a QR code for your other device</button>}>
            <Qr text={phrase()!.join(' ')} label="QR code of your recovery phrase" size={180} />
            <p class="muted small">Scan it in Rejoinder on your other device (Settings › Carry on as a player from another device). Where there’s no Scan button, type the six words — don’t scan it with a camera app, which may search the web for it. Anyone who scans it can play as you.</p>
          </Show>
        </Show>
        <p class="muted small">{ATTRIBUTION}</p>
      </Show>
      <Show when={passkeys}>
        <div class="gap-top">
          <Show when={pk()} fallback={<button onClick={save}>Save my player to a passkey</button>}>
            <p class={pk()!.backedUp ? 'ok' : 'warn'}>{pk()!.backedUp ? 'Saved to a passkey and backed up.' : pk()!.backedUp === undefined ? 'This player came from a passkey: keep the six words too.' : 'Saved to a passkey on this device only: keep the six words too.'}</p>
          </Show>
          <Show when={pkMsg()}><p class="muted pk-msg">{pkMsg()}</p></Show>
        </div>
      </Show>
      {/* (Switching would strand this device's games: said, not hidden.) */}
      <Show when={empty() === false && !inApp && !msg()}><p class="muted small gap-top">To carry on as a player from another device, use another browser: this one already holds games or invites of its own.</p></Show>
      {/* Not inside an in-app browser: a player restored there would be stranded in its storage. */}
      <Show when={empty() && !inApp}>
        <details class="gap-top" open={hash() === '#/settings/restore' || (IOS && installed())}><summary>Carry on as a player from another device</summary>
          <p class="muted">The six words are on the other device: there, open Settings › Show recovery phrase. Then enter them here.</p>
          <Show when={passkeys}><div class="row gap-top"><button class="primary" onClick={fromPasskey}>Continue with passkey</button></div></Show>
          <datalist id="eff" />
          <form onSubmit={e => { e.preventDefault(); (document.activeElement as HTMLElement | null)?.blur(); restoreIt(); }}>
            <input class="wide gap-top" list="eff" placeholder={passkeys ? 'or the six words' : 'The six words'} autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck={false} value={input()}
              onInput={e => { setInput(e.currentTarget.value); fillList(e.currentTarget.value, list() ?? []); }} />
            <div class="row gap-top"><button type="submit">Use these words</button>
              <Show when={'BarcodeDetector' in window}><button type="button" onClick={() => setScanning(s => !s)}>{scanning() ? 'Stop scanning' : 'Scan the QR code'}</button></Show></div>
          </form>
          <Show when={scanning()}><Scanner onText={t => { setScanning(false); setInput(t.trim()); restoreIt(); }} /></Show>
          <Show when={pending()}>
            <div class="banner gap-top">
              <p>{holds(pending()!)}</p>
              <div class="row"><button class="primary" onClick={switchTo}>Switch to this player</button><button onClick={() => setPending(null)}>Cancel</button></div>
            </div>
          </Show>
        </details>
      </Show>
      {/* Outside the restore block: a switch that brings games in makes the device non-empty, which hides it. */}
      <Show when={msg()}><p class="muted restore-msg">{msg()}</p></Show>
      <Show when={backTo()}>{h => <p><a class="button primary" href={h()}>{h() === '#/' ? 'Go to your games' : 'Back to the invite'}</a></p>}</Show>
      <Show when={prev() && !pending() && !played()}><p class="muted small">Played as player {fp(prev()!.pk)} before: <button class="link" onClick={switchBack}>switch back</button></p></Show>
    </div>
  );
}

/** A QR scanner over the camera (BarcodeDetector: Chrome on Android, not iOS): the first code's text. */
function Scanner(props: { onText: (t: string) => void }) {
  let video!: HTMLVideoElement;
  const [err, setErr] = createSignal('');
  let stream: MediaStream | undefined, stop = false;
  onCleanup(() => { stop = true; stream?.getTracks().forEach(t => t.stop()); });
  (async () => {
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      // (Stopped while the permission prompt was up: the camera goes off at once.)
      if (stop) { stream.getTracks().forEach(t => t.stop()); return; }
      video.srcObject = stream; await video.play();
      video.scrollIntoView({ block: 'center' });
      const det = new (window as unknown as { BarcodeDetector: new (o: { formats: string[] }) => { detect(v: HTMLVideoElement): Promise<{ rawValue: string }[]> } }).BarcodeDetector({ formats: ['qr_code'] });
      while (!stop) {
        const codes = await det.detect(video).catch(() => []);
        if (codes[0]?.rawValue) { props.onText(codes[0].rawValue); return; }
        await new Promise(r => setTimeout(r, 300));
      }
    } catch (e) { setErr('The camera isn’t available: ' + String((e as Error)?.message ?? e)); }
  })();
  return <div class="gap-top"><video ref={video} muted playsinline class="scan" /><Show when={err()}><p class="bad">{err()}</p></Show></div>;
}

/** Autocomplete for the word being typed (a datalist of the matching words, at most 20). */
function fillList(text: string, all: string[]) {
  const dl = document.getElementById('eff');
  if (!dl) return;
  const parts = text.toLowerCase().split(/\s+/);
  const last = parts.pop() ?? '', head = parts.join(' ');
  dl.replaceChildren(...(last && !all.includes(last) ? all.filter(w => w.startsWith(last)).slice(0, 20) : []).map(w => { const o = document.createElement('option'); o.value = (head ? head + ' ' : '') + w; return o; }));
}

/** DESIGN §8: one screen for players who know Crossplay. */
function Crossplay() {
  return (
    <div class="card">
      <h2>Coming from Crossplay?</h2>
      <p><b>The same:</b> the 100 tiles and their values; tiles left on a rack cost nothing.</p>
      <p><b>Different:</b> the board (its bonus squares sit elsewhere); the word list (an open list, not NWL); when the bag empties, both players finish the round and get one last turn each (so the second player moves last and nobody gets an extra turn); after five turns in a row without points, the player to move may end the game with the scores standing; “even luck”, on unless you turn it off, balances the draws between the two players; a move is played with a second confirming tap, so a slip costs nothing.</p>
      <p><b>On the board:</b> double-tap or pinch to zoom in, and try words while you wait for your opponent’s move.</p>
      <p class="muted small">Rejoinder is not affiliated with The New York Times or Crossplay.</p>
      <p><a href="#/">Back to your games</a></p>
    </div>
  );
}

const [hc, setHcSignal] = createSignal((() => { try { return localStorage.getItem('hc') === '1'; } catch { return false; } })());
/** The system's own "more contrast" (then always on). */
const sysHc = typeof matchMedia === 'function' && matchMedia('(prefers-contrast: more)').matches;
function setHc(on: boolean) {
  setHcSignal(on);
  try { if (on) localStorage.setItem('hc', '1'); else localStorage.removeItem('hc'); } catch { /* storage blocked */ }
  document.documentElement.classList.toggle('hc', on || sysHc);
}

function Settings() {
  const s = live(async () => ({
    quietOff: (await db.kv.get<[number, number] | null>('quietHours')) === null,
    exported: await exported(),
    // (My moves in friend games are on the relays whether or not my phrase was ever shown.)
    friends: (await db.all<Game>('games')).some(g => g.kind === 'friend'),
  }));
  const [testMsg, setTestMsg] = createSignal('');
  const [testing, setTesting] = createSignal(false);
  const sendTest = async () => {
    setTestMsg('');
    try {
      // (Not "Testing…" yet: a prompt left unanswered — Android's, Chrome's quiet one — would keep the button off for good.)
      const p = perm() === 'default' ? await askNotifications() : perm();
      if (p !== 'granted') { setTestMsg(p === 'denied' ? blockedText() : 'Allow notifications to test them.'); return; }
      if (!('serviceWorker' in navigator)) { setTestMsg('This browser can’t show notifications here.'); return; }
      setTesting(true);
      const reg = await Promise.race([navigator.serviceWorker.ready, sleep(5000).then(() => undefined)]);
      const sw = reg?.active;
      if (!sw) { setTestMsg('Rejoinder is still setting up on this device: reload the page, then try again.'); return; }
      const timed = await Promise.race([
        // (Shown by the worker, as a move's is: it holds the images — Chrome waits for them up to 90 s where the site stalls.)
        new Promise<boolean>((res, rej) => {
          const c = new MessageChannel();
          c.port1.onmessage = e => e.data === 'ok' ? res(false) : rej(new Error(e.data));
          sw.postMessage({ t: 'test' }, [c.port2]);
        }),
        sleep(5000).then(() => true),
      ]);
      if (timed) { setTestMsg('No notification appeared: check Rejoinder or your browser under this device’s notification settings.'); return; }
      const registered = async () => {
        const [r, sub] = await Promise.all([db.kv.get<RegState>('reg'), reg!.pushManager?.getSubscription().catch(() => null)]);
        return !!r?.ok && !!sub && (!r.key || r.key.startsWith(`${PUSH.base}|${sub.endpoint}|`));
      };
      const shown = '“A practice move arrived.” was shown here';
      if (!(await registered())) setTestMsg(shown + '. Checking that real moves can reach this device…');
      // (While a registration is under way, and a second more: between its two locks, a moment has neither.)
      for (let i = 0, idle = 0; i < 240 && idle < 4 && !(await registered()); i++) { idle = await registering() ? 0 : idle + 1; await sleep(250); }
      setTestMsg(await registered() ? shown + '. Didn’t see it? Check Rejoinder or your browser under this device’s notification settings.'
        : PUSH.worker && await db.kv.get(WORKER_FORGOT) && !(await underWay()) ? shown + '. After “Forget me”, real moves can reach this device again once you invite a friend or accept an invite.'
        : await noSubscription() ? shown + ', but this browser didn’t let the app subscribe: real moves reach you when you open Rejoinder.'
        : shown + ', but the notification service hasn’t confirmed this device yet: real moves may only reach you when you open Rejoinder.');
    } catch (e) { setTestMsg('Couldn’t show a notification: ' + String((e as Error)?.message ?? e)); }
    finally { setTesting(false); }
  };
  return (
    <>
      {/* No player is made in an in-app browser (DESIGN §6), so no phrase to keep there. */}
      <Show when={NETWORK && !inApp}><Recovery /></Show>
      <div class="card">
        <b>Display</b>
        {/* DESIGN §8 high contrast: the system's "more contrast" turns it on by itself; this switch is for the rest
            (Chrome on Android sets no prefers-contrast). */}
        <label class="check"><input type="checkbox" checked={hc() || sysHc} disabled={sysHc} onChange={e => setHc(e.currentTarget.checked)} /> High contrast{sysHc ? ' (on from your system settings)' : ''}</label>
      </div>
      <Show when={NETWORK}><div class="card">
        <b>Notifications</b>
        <label class="check"><input type="checkbox" checked={!s()?.quietOff} onChange={e => (e.currentTarget.checked ? db.del('kv', 'quietHours') : db.kv.set('quietHours', null)).then(() => send({ t: 'changed' }))} /> Silent between {QUIET_HOURS[0]}:00 and {QUIET_HOURS[1]}:00 (reminders come earlier instead)</label>
        <Show when={'Notification' in window && !noPushHere(navigator.userAgent)}>
          <div class="row gap-top"><button disabled={testing()} onClick={sendTest}>{testing() ? 'Testing…' : 'Send a test notification'}</button></div>
          {/* (The live region there before its text: one inserted with it isn't read out.) */}
          <div role="status"><Show when={testMsg()}><p class="muted small">{testMsg()}</p></Show></div>
        </Show>
        <Show when={DESKTOP}><p class="muted small">{DESKTOP_PUSH}</p></Show>
      </div></Show>
      {/* (Only a player with something to forget: copies of its games — its phrase shown or saved —, its moves in friend
          games, rows at the Worker.) */}
      <Show when={NETWORK && !inApp && (s()?.exported || s()?.friends || PUSH.worker)}><Forget exported={!!s()?.exported} friends={!!s()?.friends} /></Show>
    </>
  );
}

/** "Forget me" (DESIGN §1): the self-index records (a player whose phrase was shown or saved), my events in finished
 *  games (any player with friend games) deleted from the relays (NIP-09), and my rows at the Worker. */
function Forget(props: { exported: boolean; friends: boolean }) {
  const [said, setSaid] = createSignal('');
  const forget = async () => {
    const what = [props.exported && 'the copies of your games kept on the relays for your other devices and for restoring by phrase',
      props.friends && 'your moves in finished games', PUSH.worker && 'what Rejoinder’s notification service keeps for you'].filter(Boolean);
    const list = what.length > 2 ? `${what.slice(0, -1).join('; ')}; and ${what.at(-1)}` : what.join(' and ');
    if (!confirm(`This deletes ${list}.${props.exported ? ' Restoring by phrase will find no games after this.' : ' No copies of your games will be kept for other devices afterwards, even if you set one up.'} Go ahead?`)) return;
    setSaid('Sending the deletions…');
    try {
      // (Games in progress keep their notifications: forgetAtWorker registers this device again, afresh.)
      const r = await forgetRecords();
      const records = r.exported ? `Deletion of ${r.records} record${r.records === 1 ? '' : 's'} ${r.done ? `asked of ${r.relays} relay${r.relays === 1 ? '' : 's'}` : `taken by ${r.relays} of ${r.of} relays so far: the others are asked again while Rejoinder is open`}; no copies will be written again.` : '';
      const moves = r.games ? ` Deletion asked of their relays for your moves in ${r.games} finished game${r.games === 1 ? '' : 's'}.` : '';
      const waiting = r.waiting ? ` Your moves in ${r.waiting} game${r.waiting === 1 ? '' : 's'} are kept for now — your opponent is still playing or hasn’t seen the end, or not enough relays took the request yet — and asked again while Rejoinder is open.` : '';
      const worker = r.worker === undefined ? '' : r.worker ? ' What Rejoinder’s notification service kept for you is deleted.' : ' Rejoinder’s notification service didn’t answer: it’s asked again while Rejoinder is open.';
      setSaid((records + moves + waiting + worker).trim() || 'Nothing to delete.');
      // (The recovery phrase's card says it now comes without games.)
      send({ t: 'changed' });
    } catch (e) { setSaid('That didn’t work: ' + String((e as Error)?.message ?? e)); }
  };
  return (
    <div class="card">
      <b>Forget me</b>
      <Show when={props.exported}><p class="muted">Your other devices and a restore by phrase find your games through copies kept on the relays. This deletes them and stops writing new ones.</p></Show>
      <Show when={props.friends}><p class="muted">{props.exported ? 'It also asks' : 'This asks'} the relays to delete your moves in finished games (each relay decides whether to honour the requests). A game in progress keeps your moves until it ends and your opponent has seen the end (they still need them); they’re deleted then while Rejoinder is open.</p></Show>
      <Show when={PUSH.worker}><p class="muted">{props.exported || props.friends ? 'It also deletes' : 'This deletes'} what Rejoinder’s notification service keeps for you: your push address, notification topics and the moves waiting there. Games in progress go on notifying you: for that it keeps the address and topics.</p></Show>
      <Show when={!props.exported}><p class="muted">No copies of your games will be kept for other devices afterwards, even if you set one up later.</p></Show>
      <p class="muted">Nothing on this device is deleted.</p>
      <div class="row"><button onClick={forget}>Forget me</button></div>
      <Show when={said()}><p class="muted" aria-live="polite">{said()}</p></Show>
    </div>
  );
}

function Debug() {
  const d = live(async () => ({
    games: await db.all<Game>('games'),
    log: await db.latest<Record<string, unknown>>('log', 300),
    out: await db.all<OutEntry>('outbox'),
    // The details players don't see (DESIGN §5): how and when my recent moves reached the opponent's device.
    receipts: (await db.all<StoredEvent>('events')).filter(e => e.mine && e.ack).sort((a, b) => b.at - a.at).slice(0, 20),
    reg: await db.kv.get<RegState>('reg'),
    mailReg: PUSH.worker ? await db.kv.get<RegState>('mailReg') : undefined,
    mailAt: PUSH.worker ? await db.kv.get<number>('mailAt') : undefined,
    persisted: await navigator.storage?.persisted?.(),
    // (Firefox with its push service off throws: the report mustn't go blank with it.)
    sub: NETWORK && !!(await (await navigator.serviceWorker?.getRegistration('/'))?.pushManager?.getSubscription().catch(() => null)),
    quietOff: (await db.kv.get<[number, number] | null>('quietHours')) === null,
  }));
  const [game, setGame] = createSignal('');
  const [copied, setCopied] = createSignal('');
  const [sealed, setSealed] = createSignal('');
  const copyReport = async (log: Record<string, unknown>[]) => {
    const text = await sealReport(JSON.stringify({ build: BUILD, lexicon: { graph: LEXICON.graph, leaves: LEXICON.leaves }, ua: navigator.userAgent, at: new Date().toISOString(), log }));
    try { await navigator.clipboard.writeText(text); setCopied('Copied.'); } catch { setSealed(text); setCopied('Copying isn’t allowed here: select the report below instead.'); }
  };
  const relays = () => { tick(); return pool?.status() ?? []; };
  return (
    <Show when={d()} fallback={<Show when={d.error}><div class="card">Couldn’t read this device’s log ({String(d.error?.message ?? d.error)}).</div></Show>}>
      <div class="card">
        <b>Report a problem</b>
        <p class="muted">Copy this report and send it to whoever looks after your Rejoinder (for now, Davis) with a line on what happened. It holds this device's recent log (no keys, no chat), encrypted so that only the people looking after Rejoinder can read it.</p>
        <p class="muted small">Build {BUILD.version} · lexicon {LEXICON.name} {LEXICON.graph.slice(0, 12)} · referee {BUILD.referee.slice(3, 15)} · {navigator.userAgent}</p>
        <div class="row"><button class="primary" onClick={() => copyReport(d()!.log)}>Copy report</button><span class="muted">{copied()}</span></div>
        <Show when={sealed()}><textarea class="wide" readonly rows={4} aria-label="The report" onFocus={e => e.currentTarget.select()}>{sealed()}</textarea></Show>
      </div>
      <Show when={NETWORK}>
      <div class="card">
        <b>Push</b>
        <div class="muted">Permission: {perm()} · storage persisted: {String(d()!.persisted)} · clock offset {clockOffset()} ms</div>
        <table><tbody>
          <Show when={d()!.reg} keyed fallback={<tr><td>{PUSH.base}</td><td>{d()!.sub ? 'subscribed' : 'no subscription'}</td><td class={d()!.mailReg?.ok ? 'muted' : 'bad'}>never registered</td></tr>}>{r => (
            <tr><td>{PUSH.base}</td><td>{d()!.sub ? 'subscribed' : 'no subscription'}</td>
              <td class={r.ok ? 'ok' : 'bad'}>{`${r.ok ? 'registered' : 'failed ' + r.status} ${ago(r.at)}, ${r.topics.length} topics, ${r.endpoint}${r.error ? ' — ' + r.error : ''}${r.retry ? ` (a later try ${ago(r.retry.at)}: ${r.retry.status || 'no answer'})` : ''}`}</td></tr>
          )}</Show>
            {/* The Worker's mailbox: its last read, and the binding a device without notifications reads by. */}
            <Show when={PUSH.worker}>
              <tr><td>mailbox</td><td>{d()!.mailAt ? 'read ' + ago(d()!.mailAt!) : 'never read'}</td>
                <Show when={d()!.mailReg} keyed fallback={<td class="muted">{d()!.reg?.ok ? 'bound by the push registration' : 'not bound'}</td>}>{r => (
                  <td class={r.ok ? 'ok' : 'bad'}>{`${r.ok ? 'bound' : 'failed ' + r.status} ${ago(r.at)}, ${r.topics.length} topics${r.error ? ' — ' + r.error.slice(0, 120) : ''}${r.retry ? ` (a later try ${ago(r.retry.at)}: ${r.retry.status || 'no answer'})` : ''}`}</td>
                )}</Show></tr>
            </Show>
          </tbody></table>
          <div class="row gap-top">
            <button onClick={() => { setUpAgain(); }}>Re-register</button>
          <button onClick={() => { send({ t: 'resync', full: true }); readMailbox('catchup', true).catch(() => {}); }}>Resync all</button>

        </div>
      </div>
      <div class="card">
        <b>Relays</b> <span class="muted">(this page’s sockets)</span>
        <table><tbody>
          <For each={relays()}>{r => (
            <tr><td>{r.url}</td><td class={r.state === 'open' ? 'ok' : 'bad'}>{r.state}</td><td>{r.rtt < 0 ? '—' : ms(r.rtt)}</td><td class="muted">{r.error}{r.limited ? ' · rate-limited' : ''} {r.notice}</td></tr>
          )}</For>
        </tbody></table>
      </div>
      <div class="card">
        <b>My moves’ receipts</b>
        <table><tbody>
          <For each={d()!.receipts}>{e => (
            <tr><td>{d()!.games.find(g => g.id === e.game)?.oppName ?? e.game.slice(0, 8)} {e.kind}</td>
              <td>reached the device {delay(e.ack!.dl)} {e.ack!.path}</td><td class="muted">{ago(e.ack!.at)}</td></tr>
          )}</For>
        </tbody></table>
      </div>
      <div class="card">
        <b>Outbox</b>
        <table><tbody>
          <For each={d()!.out}>{o => (
            <tr><td>{o.kind} {o.id.slice(0, 8)}</td><td>{o.done ? 'delivered' : 'pending'}{o.acked ? ', acked unseen' : ''}{o.worker ? ', in her mailbox' : ''}{o.warn ? ' · ' + o.warn : ''}</td>
              <td class="muted">{Object.entries(o.relays).map(([u, r]) => `${new URL(u).host}:${r.ok ? 'ok' : r.msg ?? '…'}`).join(' ')}</td>
              <td class="muted">{o.push ? (o.push.skip ?? ((o.push.tries ?? []).map(t => `${new URL(t.u).host}:${t.status}`).join(' ') || '—')) : ''}</td></tr>
          )}</For>
        </tbody></table>
      </div>
      <div class="card">
        <b>Timers</b>
        <table><tbody>
          <For each={d()!.games.filter(g => g.parks)}>{g => (['me', 'opp'] as const).filter(w => g.parks![w]).map(w => (
            <tr><td>{g.oppName}</td><td>{w === 'me' ? 'mine' : 'theirs'}{g.parks![w]!.body.startsWith('{') ? ' (backstop)' : ''}</td>
              <td>on {new URL(g.parks![w]!.u).host} for {new Date(g.parks![w]!.at).toLocaleString()} ({ago(g.parks![w]!.parked)})</td></tr>))}</For>
        </tbody></table>
      </div>
      </Show>
      <div class="card">
        <b>{NETWORK ? 'Delivery log' : 'Log'}</b>{' '}
        <select aria-label="Game" onChange={e => setGame(e.currentTarget.value)}>
          <option value="">all games</option>
          {/* (Made anew at every re-read: the one chosen says so, or the list would show “all games” over one game’s rows.) */}
          <For each={d()!.games}>{g => <option value={g.id} selected={g.id === game()}>{g.oppName}</option>}</For>
        </select>
        <table><tbody>
          <For each={d()!.log.filter(l => !game() || l.game === game())}>{l => (
            <tr><td class="muted">{new Date(l.t as number).toLocaleTimeString()}</td><td>{String(l.ev)}</td><td>{String(l.kind ?? '')}{l.seq !== undefined ? ' #' + l.seq : ''}</td>
              <td>{[l.path, l.relay, l.to, l.status, l.why, l.msg, l.result, l.dl !== undefined ? 'delay ' + ms(l.dl as number) : '', l.ms !== undefined ? ms(l.ms as number) : ''].filter(x => x !== undefined && x !== '').join(' · ')}</td></tr>
          )}</For>
        </tbody></table>
      </div>
    </Show>
  );
}
