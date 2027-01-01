// BroadcastChannel between pages and the service workers. The UI reads only IndexedDB; this only says what changed
// (DESIGN §5: one apply path, the UI hears of changes over BroadcastChannel).
export type Msg =
  | { t: 'changed'; game?: string }        // IndexedDB changed: re-read
  | { t: 'outbox' }                        // a new outbox entry: pages publish it now
  | { t: 'resync'; game?: string; full?: boolean }
  | { t: 'identity' };                     // this device's player changed: other tabs reload

// (Not 'rj': the builds before 2026-12-27 listen there, see `retire`.)
const ch = new BroadcastChannel('rj2');
const handlers = new Set<(m: Msg) => void>();
// A frozen page (Android's Chrome: a minute after the app leaves the screen) still gets broadcasts, but the database reads
// they start never finish, and an unfinished read blocks every later write of the service worker's: a push then shows only
// the generic text, unacknowledged. So a frozen page only notes what it hears, each kind once, and acts on it when it resumes (db.ts closes its side).
const page = (globalThis as { document?: EventTarget & { visibilityState?: string } }).document;
let asleep = false;
const missed = new Map<string, Msg>();
const wake = () => {
  if (!asleep) return;
  asleep = false;
  const ms = [...missed.values()];
  missed.clear();
  if (ms.length) queueMicrotask(() => { if (!asleep) for (const m of ms) for (const h of handlers) h(m); });
};
page?.addEventListener('freeze', () => { asleep = true; });
page?.addEventListener('resume', wake);
page?.addEventListener('visibilitychange', () => { if (page.visibilityState === 'visible') wake(); });
ch.onmessage = e => {
  const m = e.data as Msg;
  if (asleep) {
    // (One `changed` without a game stands for every game's.)
    missed.set(m.t, m.t === 'changed' ? { t: 'changed' } : m);
    return;
  }
  for (const h of handlers) h(m);
};

export function send(m: Msg) { ch.postMessage(m); for (const h of handlers) h(m); }
export function on(h: (m: Msg) => void) { handlers.add(h); return () => handlers.delete(h); }
/** To the other pages and workers only (not this page's handlers). */
export function broadcast(m: Msg) { ch.postMessage(m); }
/** Pages of the builds before 2026-12-27 reload into this one, told on their channel — where they hear nothing else: frozen
 *  in the background (Android's Chrome), such a page starts a database read at any other word and never finishes it, and
 *  this build's pages and worker then wait a minute for theirs. (Deleted, with its two calls, once no device runs one.) */
export function retire() { const old = new BroadcastChannel('rj'); old.postMessage({ t: 'identity' }); old.close(); }
