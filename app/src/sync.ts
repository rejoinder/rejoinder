// Catch-up shared by pages and service workers: relay queries for every game from its head (DESIGN §5 "Sync"), and ntfy's
// cache or the Worker's mailbox. Everything found goes through apply.incoming.
import * as db from './db';
import type { OutEntry } from './outbox';
import { send } from './bus';
import { now, nowS, sampleClock } from './clock';
import { incoming, retryPending, settleOffer } from './apply';
import { referee, sign, type NostrEvent } from './referee';
import { KIND, SELF_KIND, PUSH, BUILD_RELAYS } from './config';
import * as RF from '../../crates/referee/js/referee.ts';
import { exported, mailKey, onIdentityReset } from './keys';
import { allow, spent } from './caps';
import { hex, unhex, b64url, utf8, quorum } from './util';
import { over, type Game, type Offer, type Path } from './model';
import { topics, registerNow, underWay, WORKER_FORGOT, WORKER_TOPICS } from './register';
import { Relay as RelayClass, type Relay, type Filter } from './relay';
import { targets, hooks } from './outbox';

/** Catch-up starts this far before the head (DESIGN §5 "Sync": `since: head − 1 h`). */
const BACK = 3600;
/** Relays cap a query's results (relay.nostr.net at 100, strfry at 500, 2026-10-24): a full fetch pages with `until`.
 *  An answer of MORE or more events may have been cut at a relay's lower cap, so it is paged too. */
const PAGE = 100;
const MORE = 50;
/** Games are asked about grouped by head, in at most this many pairs of filters; a REQ takes at most FILTERS (what `just
 *  relays` asks of a relay, with one catch-up REQ open at a time). */
const GROUPS = 4;
const FILTERS = 9;

/** `taken`: the invites with all their takers in. */
export interface Sources { games: Game[]; offers: Offer[]; taken?: Set<string>; store?: string }
const LATE = 7 * 864e5;

export async function sources(): Promise<Sources> {
  const t = now(), games = await db.all<Game>('games');
  // Listened for a week past expiry: an Accept signed in time may be published late.
  const offers = (await db.all<Offer>('offers')).filter(o => o.expires + LATE > t);
  return {
    // A game decided a week ago is left alone (nothing it could still receive matters).
    games: games.filter(g => g.state && !g.declined && !(g.terminal && !g.terminal.provisional && g.updated < t - LATE)),
    offers, taken: new Set(offers.filter(o => o.max && games.filter(g => g.offer === o.id && !g.declined).length >= o.max).map(o => o.id)),
    // My self-index records, live (a game begun on my other device appears within seconds: selfindex.ts). (The referee not
    // loaded this once: my games are listened for all the same, never a page left without its relays.)
    store: await storePk().catch(() => undefined),
  };
}

let store: { id: string; pk: string } | undefined;
async function storePk(): Promise<string | undefined> {
  const id = await db.kv.get<string>('identity');
  if (!id || !(await exported())) return undefined;
  if (store?.id !== id) store = { id, pk: hex(RF.storeKey(await referee(), unhex(id)).pk) };
  return store.pk;
}

/** Catch-up from an hour before my last event the opponent extended (DESIGN §5 "Sync"): her later events were signed
 *  after she received it, however late they are published; my own events — another device's offline fork among
 *  them — and any newer event (an ack, a nudge) don't move it. Never ahead of the corrected clock. */
const since = (g: Game) => Math.max(0, Math.min(Math.max(anchor(g), g.noteAt ?? 0), nowS()) - BACK);
const anchor = (g: Game) => g.anchorAt || Math.floor(g.created / 1000);

/** Catch-up: events to my keys and by my keys (my other devices), games grouped by head so a REQ stays small;
 *  pending Offers' keys for their Accepts. Every relay is asked about every game (clients read the game's list plus
 *  their build's). `full`: from each game's start; `whole`: finished games this relay has given all of since they ended. */
export function filters(s: Sources, full = false, whole: string[] = []): Filter[] {
  const about = (keys: string[], since: number): Filter[] => [{ kinds: [KIND], '#p': keys, since }, { kinds: [KIND], authors: keys, since }];
  const done = full ? [] : s.games.filter(g => over(g) && whole.includes(g.id));
  const sorted = s.games.filter(g => !done.includes(g)).sort((a, b) => since(a) - since(b));
  const out: Filter[] = [];
  const n = Math.min(GROUPS, sorted.length);
  for (let i = 0; i < n; i++) {
    const group = sorted.slice(Math.floor(i * sorted.length / n), Math.floor((i + 1) * sorted.length / n));
    const from = full ? Math.max(0, Math.min(...group.map(g => g.start ?? Math.floor(g.created / 1000))) - BACK) : Math.min(...group.map(since));
    out.push(...about([...new Set(group.map(g => g.me))], from));
  }
  // (From the anchor alone, each game by itself: that still finds a chat line she wrote out of network, a rematch invite or
  // another friend's Accept signed since, however late it was sent; one signed before waits for the daily full fetch. From an
  // hour before it, a game played in a sitting would come whole again on every return and push for a week.)
  for (const g of done) out.push(...about([g.me], Math.min(anchor(g), g.headAt)));
  // Offers are chainless: anchored on their expiry window (they live 7 days), and covered by the live REQ. One with all its
  // takers in has no window of its own but in the daily full resync (it would bring every event of theirs again on every
  // catch-up): its key is mine in their games, asked about above — and once those are left alone, since then.
  const open = s.offers.filter(o => full || !s.taken?.has(o.id)), left = s.offers.filter(o => !open.includes(o) && !s.games.some(g => g.offer === o.id));
  if (open.length) out.push({ kinds: [KIND], '#p': open.map(o => o.me), since: Math.floor(Math.min(...open.map(o => o.created)) / 1000) - BACK });
  if (left.length) out.push({ kinds: [KIND], '#p': left.map(o => o.me), since: nowS() - LATE / 1000 });
  return out;
}

/** The live subscription: `limit: 0` and no `since` — relays apply `since` to live events too, and a late-published
 *  event keeps its old created_at (PROBES.md 2026-10-25). */
export function liveFilters(s: Sources): Filter[] {
  const mine = [...new Set(s.games.map(g => g.me))];
  const offers = s.offers.map(o => o.me);
  const out: Filter[] = [];
  if (mine.length) out.push({ kinds: [KIND], '#p': mine, limit: 0 }, { kinds: [KIND], authors: mine, limit: 0 });
  if (offers.length) out.push({ kinds: [KIND], '#p': offers, limit: 0 });
  // (Even with no game: a device with none is the one that wants to hear of a game begun elsewhere.)
  if (s.store) out.push({ kinds: [SELF_KIND], authors: [s.store], limit: 0 });
  return out;
}

/** Stored events on one relay, applied oldest first. A filter whose page comes back full is paged with `until`. */
export async function catchUp(r: Relay, s: Sources, path: Path, full = false): Promise<{ n: number; complete: boolean; busy: string[] }> {
  const key = 'whole:' + r.url, whole = (await db.kv.get<string[]>(key)) ?? [];
  const fs = filters(s, full, whole), reqs = fs.flatMap((_, i) => i % FILTERS ? [] : [fs.slice(i, i + FILTERS)]);
  if (!fs.length) return { n: 0, complete: true, busy: [] };
  // (The stamp below is this query's start: what it answers was on the relay by then.)
  const started = Date.now();
  const events = new Map<string, { created_at: number }>();
  let complete = true;
  const take = (evs: unknown[]) => {
    let oldest = Infinity;
    for (const e of evs as { id?: unknown; created_at?: unknown }[]) {
      if (typeof e?.id !== 'string' || typeof e.created_at !== 'number') continue;
      events.set(e.id, e as { created_at: number });
      oldest = Math.min(oldest, e.created_at);
    }
    return oldest;
  };
  for (const q of reqs) {
    const first = await r.query(q.map(f => ({ ...f, limit: PAGE })), 10_000);
    complete &&= first.complete;
    take(first.events);
    // (A relay that doesn't answer isn't asked the rest: each would take its 10 s.)
    if (!first.complete) break;
    if (first.events.length < MORE) continue;
    // Which filter filled up isn't knowable from a merged answer: page each one alone.
    for (const f of q) {
      let until: number | undefined;
      for (let page = 0; page < 20; page++) {
        const res = await r.query([{ ...f, limit: PAGE, ...(until ? { until } : {}) }], 10_000);
        complete &&= res.complete;
        const before = events.size;
        const oldest = take(res.events);
        // (The first page alone repeats what the merged answer held: only a later page that adds nothing ends it.)
        if (res.events.length < MORE || (until !== undefined && events.size === before)) break;
        until = oldest;
      }
    }
  }
  // Each event once per session across relays, live sockets and catch-ups (dedupIncoming).
  const busy = new Set<string>();
  for (const e of [...events.values()].sort((a, b) => a.created_at - b.created_at)) {
    const x = await dedupIncoming(e, path, r.url);
    if (x?.busy && x.game) busy.add(x.game);
  }
  if (busy.size) complete = false;
  // Events that waited for one they build on are applied again (a HELD game is the page's to rebuild: net.ts heal).
  for (const g of await db.all<Game>('games')) if (g.pending?.length) await retryPending(g.id).catch(() => {});
  // Max takers, at the batch's end (it fetches the games it would decide first: apply.ts settleOffer).
  for (const o of s.offers) await settleOffer(o.id).catch(() => {});
  // A completed fetch of these games: a concession may be signed over it now (apply.ts settleClaims), and a move made
  // offline may go out (outbox.ts withheld). Stamped at most once a minute per game.
  if (complete) {
    const t = started;
    // (Stamped each time while a move made offline waits on it; it goes, or is withheld, at once.)
    const waiting = new Set((await db.all<OutEntry>('outbox')).filter(e => e.offlineAt && !e.worker && !Object.values(e.relays).some(x => x.ok)).map(e => e.game));
    for (const g of s.games) if (waiting.has(g.id) || t - ((await db.kv.get<number>('fetched:' + g.id)) ?? 0) > 60e3) await db.kv.set('fetched:' + g.id, t);
    if (s.games.some(g => waiting.has(g.id))) send({ t: 'outbox' });
    // (From ten minutes after this device had the end: what she sent just before it can reach a relay just after.)
    const ended = s.games.filter(g => over(g) && now() - (g.endedAt ?? 0) > 600e3 && !whole.includes(g.id)).map(g => g.id);
    if (ended.length) await db.kv.update<string[]>(key, v => [...new Set([...(v ?? []), ...ended])].slice(-100));
  }
  return { n: events.size, complete, busy: [...busy] };
}

const taken = new Set<string>();
onIdentityReset(() => { taken.clear(); store = undefined; });
const inflight = new Map<string, ReturnType<typeof incoming>>();

/** Routes and applies one event once per session across live sockets and catch-ups: caches in `taken` ONLY 'applied'
 *  or 'dup' (never 'gap', 'later', 'rejected', or `busy`), and coalesces concurrent copies of the same event id so 6
 *  relays delivering a live move together don't stampede the game's Web Lock. */
export async function dedupIncoming(e: unknown, path: Path, relay: string | undefined): ReturnType<typeof incoming> {
  const id = (e as { id?: unknown })?.id;
  const eid = typeof id === 'string' ? id : '';
  // (A copy that came to nothing — a write failed here, its relay damaged it — doesn't speak for the others: the next one
  // gets its own try, else one failure would lose a live move on every relay at once.)
  for (let other: ReturnType<typeof incoming> | undefined; (other = inflight.get(eid)); ) { const r = await other; if (r) return r; }
  if (taken.has(eid)) return { r: 'dup', game: '' };
  const p = incoming(e, path, relay).catch(err => { console.warn('apply', err); return null; });
  if (eid) inflight.set(eid, p);
  const res = await p.finally(() => { if (eid) inflight.delete(eid); });
  if (eid && res && !res.busy && (res.r === 'applied' || res.r === 'dup')) {
    taken.add(eid);
    if (taken.size > 20000) taken.clear();
  }
  return res;
}

/** Every event of a game from its relays, when relays of 2 operators answered fully (apply.ts settleOffer). */
hooks.fetchGame = async g => {
  const urls = targets(g.relays).map(x => x.url);
  const opOf = (u: string) => g.relays.find(x => x.url === u)?.op ?? BUILD_RELAYS.find(x => x.url === u)?.op ?? u;
  // (Settled on 2 operators' whole answers, not the slowest relay's: a leftover move's check waits ≤ 4 s, intent.ts.)
  const res = await quorum(urls, opOf, async u => { const r = new RelayClass(u); try { return await wholeGame(r, g, Math.max(0, (g.start ?? Math.floor(g.created / 1000)) - 3600)); } catch { return null; } finally { r.close(); } });
  if (new Set(urls.filter((u, i) => res[i]?.complete).map(opOf)).size < Math.min(2, new Set(urls.map(opOf)).size)) return null;
  const union = new Map<string, NostrEvent>();
  for (const e of res.flatMap(x => x?.events ?? [])) union.set(e.id, e);
  return [...union.values()];
};

/** Every event of one game from one relay: both authors, from `from` (unix s), paged — one relay's share of the union
 *  a Rebuild needs (DESIGN §4: HELD clears only with every event of the game, never a catch-up batch). */
export async function wholeGame(r: Relay, g: Game, from: number): Promise<{ events: NostrEvent[]; complete: boolean }> {
  const out: NostrEvent[] = [];
  let until: number | undefined, complete = true;
  for (let page = 0; page < 40; page++) {
    const res = await r.query([{ kinds: [KIND], authors: [g.me, g.opp], since: from, limit: PAGE, ...(until ? { until } : {}) }], 10_000);
    complete &&= res.complete;
    const evs = res.events as NostrEvent[];
    out.push(...evs);
    if (evs.length < MORE) break;
    const oldest = Math.min(...evs.map(e => e.created_at));
    if (until !== undefined && oldest >= until) break;
    until = oldest;
  }
  return { events: out, complete };
}

/** Every topic this device listens on for game pushes. */
export const myTopics = (s: Sources) => s.games.length || s.offers.length ? topics() : Promise.resolve([]);

/** The Worker's mailbox (DESIGN §4, later-phases §4): the chain events it keeps on my topics — authoritative for its 60
 *  days, relays read beside it — in GETs signed by my read key (keys.ts mailKey), of the topics this device saw bound to
 *  it: on a cold open, a resume or visible page past MAIL_STALE (half that with no relay open), a restore or a full resync (`fresh`: from the start), and in the push
 *  handler when the pushed event left a gap. Each topic's cursor is the Worker's clock, read again from a second before
 *  it (an event stored in the reply's millisecond) and moved only once everything the read brought was taken. `path`:
 *  'catchup' from a page (a move found only on opening still reads as found late: NotifBanner), 'bg' from the worker. The
 *  events applied; -1 when the mailbox couldn't all be read (the push handler then can't say nothing is new). */
export async function readMailbox(path: Path, fresh = false): Promise<number> {
  if (!PUSH.worker || !(await db.kv.get<string>('identity'))) return 0;
  const s = await sources();
  if (!s.games.length && !s.offers.length) return 0;
  // (Forgotten there, with nothing under way: nothing is held for me — register.ts.)
  if (await db.kv.get(WORKER_FORGOT) && !(await underWay())) return 0;
  const cursors = (fresh ? undefined : await db.kv.get<Record<string, number>>('mailSince')) ?? {};
  const r = await referee(), { sk } = await mailKey();
  /** The wanted topics this device saw bound to my read key, and whether that's all of them (a read naming a topic the
   *  Worker doesn't hold for my key is refused whole). */
  const bound = async () => { const b = new Set(await db.kv.get<string[]>(WORKER_TOPICS) ?? []), all = await topics(); const ts = all.filter(t => b.has(t)); return { ts, all: ts.length === all.length }; };
  // (A wanted topic not bound yet — a new invite's link topic, a rotation, a page closed before its registration
  // answered: bound first, keeping what was confirmed should that fail in passing; read once it is.)
  if (!(await bound()).all) await registerNow().catch(() => null);
  let ts: string[] = [], whole = true;
  const get = async () => {
    ({ ts, all: whole } = await bound());
    if (!ts.length) return null;
    const since = Math.max(0, Math.min(...ts.map(t => cursors[t] ?? 0)) - 1000);
    if (!(await allow('mail', PUSH.base))) return null;
    const auth = sign(r, sk, { created_at: nowS(), kind: KIND, tags: ts.map(t => ['mail', t]), content: '' });
    const res = await fetch(`${PUSH.base}/${ts.join(',')}/mail?auth=${b64url(utf8(JSON.stringify(auth)))}&since=${since}`, { cache: 'no-store', signal: AbortSignal.timeout(10_000) }).catch(() => null);
    if (res) await spent('mail', PUSH.base);
    return res;
  };
  // The Worker answers at most 512 events a read, `more` when others follow (its `now` then just past the last given):
  // read on, a page at a time, while each page's events were all taken — at most 10 pages, the rest the next read's.
  let n = 0, read = 0, pages = 0, taken = true, more = false, failed = false;
  while (pages < 10) {
    let res = await get();
    // (A device clock minutes off fails the read's ±5 min: sampled again, once.)
    if (res?.status === 401) { await sampleClock(); res = await get(); }
    // (403: a topic this device had bound isn't my key's there any more — its rows lost, Forget me on my other device:
    // bound again afresh, and read once more if that took.)
    if (res?.status === 403) {
      const t0 = Date.now(), st = await registerNow({ fresh: true }).catch(() => null);
      if (st?.ok && st.at >= t0) res = await get();
    }
    if (!res?.ok) { failed = true; await db.log({ ev: 'mail', status: res?.status ?? 0, msg: res ? (await res.text().catch(() => '')).slice(0, 120) : ts.length ? 'no answer' : 'no topic bound yet' }); break; }
    const j = await res.json().catch(() => null) as { now?: unknown; events?: unknown; more?: unknown } | null;
    if (!j || !Number.isSafeInteger(j.now) || !Array.isArray(j.events)) { failed = true; break; }
    pages++;
    const evs = j.events.flatMap(x => { try { return typeof x === 'string' ? [JSON.parse(x) as { created_at?: number }] : []; } catch { return []; } })
      .sort((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0));
    read += evs.length;
    for (const e of evs) {
      const x = await incoming(e, path, PUSH.base).catch(() => 'error' as const);
      // (A game busy for 8 s, or a failure here: read again next time. An event that is none of mine: skipped.)
      if (x === 'error' || x?.busy) taken = false;
      else if (x?.r === 'applied') n++;
    }
    if (!taken) break;
    const now = j.now as number;
    for (const t of ts) cursors[t] = now;
    await db.kv.update<Record<string, number>>('mailSince', c => ({ ...(c ?? {}), ...Object.fromEntries(ts.map(t => [t, now])) }));
    more = j.more === true;
    if (!more) { await db.kv.set('mailAt', Date.now()); break; }
  }
  if (!pages) return -1;
  for (const g of await db.all<Game>('games')) if (g.pending?.length) await retryPending(g.id).catch(() => {});
  for (const o of s.offers) await settleOffer(o.id).catch(() => {});
  if (read || failed || !taken || more) await db.log({ ev: 'mail', status: 200, n: read, msg: `${n} applied${!taken ? ', read again next time' : more ? ', more left for the next read' : failed ? ', a later page failed' : ''}${pages > 1 ? ` (${pages} pages)` : ''}` });
  return failed || !taken || more || !whole ? -1 : n;
}
/** A resuming or visible page reads the mailbox again only past this since its last read (half that with no relay open). */
export const MAIL_STALE = 5 * 60e3;

/** ntfy keeps messages a while (7 days at push.tchncs.de): pushes that never fired are still there. One request for all
 *  topics, from the last message id seen (an unknown id returns everything cached; ids dedupe). The events applied; -1
 *  when the cache couldn't be read (the push handler then can't say nothing is new). */
export async function pollNtfyCache(s: Sources): Promise<number> {
  const ts = await myTopics(s);
  if (!ts.length) return 0;
  let n = 0;
  const key = 'ntfy-since';
  const since = (await db.kv.get<string>(key)) ?? '12h';
  try {
    const r = await fetch(`${PUSH.base}/${ts.join(',')}/json?poll=1&since=${encodeURIComponent(since)}`, { cache: 'no-store', signal: AbortSignal.timeout(10_000) });
    if (!r.ok) return -1;
    let last = '';
    for (const line of (await r.text()).split('\n')) {
      if (!line.trim()) continue;
      let m: { event?: string; id?: string; message?: string };
      try { m = JSON.parse(line); } catch { continue; }
      if (m.event !== 'message' || typeof m.message !== 'string') continue;
      if (typeof m.id === 'string') last = m.id;
      let ev: unknown;
      try { ev = JSON.parse(m.message); } catch { continue; }
      if ((await incoming(ev, 'cache', undefined).catch(() => null))?.r === 'applied') n++;
    }
    if (last) await db.kv.set(key, last);
  } catch { return -1; }
  return n;
}

