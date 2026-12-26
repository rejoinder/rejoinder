// BroadcastChannel between pages and the service workers. The UI reads only IndexedDB; this only says what changed
// (DESIGN §5: one apply path, the UI hears of changes over BroadcastChannel).
export type Msg =
  | { t: 'changed'; game?: string }        // IndexedDB changed: re-read
  | { t: 'outbox' }                        // a new outbox entry: pages publish it now
  | { t: 'resync'; game?: string; full?: boolean }
  | { t: 'identity' };                     // this device's player changed: other tabs reload

const ch = new BroadcastChannel('rj');
const handlers = new Set<(m: Msg) => void>();
ch.onmessage = e => { for (const h of handlers) h(e.data as Msg); };

export function send(m: Msg) { ch.postMessage(m); for (const h of handlers) h(m); }
export function on(h: (m: Msg) => void) { handlers.add(h); return () => handlers.delete(h); }
/** To the other pages and workers only (not this page's handlers). */
export function broadcast(m: Msg) { ch.postMessage(m); }
