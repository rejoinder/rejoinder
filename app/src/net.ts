// Page-owned relay sockets (DESIGN §5): every page keeps its own pool (duplicates across tabs are harmless under the
// idempotent apply). Per relay one live subscription (`limit: 0`, no `since`) for every game and pending Offer, and a
// catch-up query from each game's head on every (re)connect and revive. Liveness while visible: a
// heartbeat per relay every 25 s (45 s on phones), else reconnect and re-query; app.ts also revives on
// visibilitychange, pageshow, online and a push arriving while visible.
import { Relay } from './relay';
import { sources, liveFilters, catchUp, wholeGame, type Sources } from './sync';
import { incoming, rebuildGame, retryPending, viewOf } from './apply';
import { indexSync, liveRecord } from './selfindex';
import { SELF_KIND } from './config';
import * as RF from '../../crates/referee/js/referee.ts';
import type { NostrEvent } from './referee';
import { flush, targets, type Transport, type OutEntry } from './outbox';
import { pushDue } from './push';
import { now } from './clock';
import { on } from './bus';
import * as db from './db';
import { MOBILE } from './config';
import { randomHex } from './util';
import type { Game } from './model';

const RECONNECT = [1e3, 2e3, 5e3, 10e3, 30e3, 60e3];
const HB = MOBILE(navigator.userAgent) ? 45e3 : 25e3;
const DAY = 864e5;

export interface RelayStatus { url: string; state: string; rtt: number; error: string; limited: boolean; notice: string }

export class Pool {
  relays = new Map<string, Relay>();
  private attempts = new Map<string, number>();
  private hbAt = new Map<string, number>();
  /** This page session: own events are republished once per run. */
  readonly run = randomHex(8);
  private src: Sources = { games: [], offers: [] };
  private keys = '';
  private refreshing = false;

  constructor(private onPushDue: () => void = () => {}) {}

  transport: Transport = { publish: (u, e) => this.relay(u).publish(e) };

  async start() {
    on(m => {
      if (m.t === 'outbox') this.flushSoon();
      else if (m.t === 'changed') this.refresh();
      else if (m.t === 'resync') this.resync(!!m.full, m.game);
    });
    await this.refresh();
    this.flushSoon();
    setInterval(() => this.tick(), 5000);
    if (Date.now() - ((await db.kv.get<number>('fullAt')) ?? 0) > DAY) { await db.kv.set('fullAt', Date.now()); this.resync(true); }
  }

  private relay(u: string): Relay {
    let r = this.relays.get(u);
    if (!r) {
      r = new Relay(u);
      r.onDrop = () => this.reconnectLater(u);
      this.relays.set(u, r);
    }
    return r;
  }

  private urls(): string[] {
    return targets([...this.src.games.flatMap(g => g.relays), ...this.src.offers.flatMap(o => o.relays)]).map(r => r.url);
  }

  /** New games or Offers change the subscription; cursors don't (the live REQ keeps running). */
  async refresh() {
    // A call while one runs is folded into one more pass (a new game or Offer must not be lost).
    if (this.refreshing) { this.refreshAgain = true; return; }
    this.refreshing = true;
    try {
      do {
        this.refreshAgain = false;
        this.src = await sources();
        // (A change while this read ran — a game just committed, whose publish may be opening its sockets: read again
        // rather than close them on what was there before.)
        if (this.refreshAgain) continue;
        const keys = [...this.src.games.map(g => g.me), ...this.src.offers.map(o => o.me)].sort().join() + (this.src.store ? '|' + this.src.store : '');
        const changed = keys !== this.keys;
        this.keys = keys;
        // Nothing to listen for: no sockets (and no heartbeats).
        const urls = keys ? this.urls() : [];
        for (const [u, r] of this.relays) if (!urls.includes(u)) { r.close(); this.relays.delete(u); }
        for (const u of urls) {
          const r = this.relay(u);
          if (r.state === 'idle' || r.state === 'closed') this.connect(u);
          else if (changed) this.subscribe(r);
        }
      } while (this.refreshAgain);
    } finally { this.refreshing = false; }
  }
  private refreshAgain = false;

  /** The live REQ (`limit: 0`, no `since`), then a catch-up query from each game's head. */
  private subscribe(r: Relay): Promise<void> {
    const fs = liveFilters(this.src);
    if (!fs.length) { r.unsubscribe('live'); return Promise.resolve(); }
    r.subscribe(fs, { onEvent: e => this.onEvent(e, r), onClosed: msg => this.closed(r, msg) }, 'live');
    return this.catchUp(r);
  }

  /** A relay closed the live subscription (heartbeats would still pass): resubscribe with backoff. */
  private closedN = new Map<string, number>();
  private closed(r: Relay, msg: string) {
    const n = this.closedN.get(r.url) ?? 0;
    this.closedN.set(r.url, n + 1);
    db.log({ ev: 'closed', relay: r.url, msg: msg.slice(0, 120) });
    setTimeout(() => { if (r.state === 'open' && !r.subs.has('live')) this.subscribe(r); }, [5e3, 30e3, 300e3][Math.min(n, 2)]);
  }

  private async catchUp(r: Relay) {
    await catchUp(r, this.src, 'catchup').catch(() => null);
    this.healAll();
  }

  /** DESIGN §4 host rules: a game the view says HELD, or with an event refused (re-sync before showing it so), gets
   *  every one of its events from every relay and one Rebuild — once per page open (a refusal later in the session gets
   *  its own). */
  private healed = new Set<string>();
  private async healAll() {
    for (const g of (await sources()).games) {
      const why = g.resync ? 'resync:' + (g.refused ?? 0) : g.flags & RF.Flag.held ? 'held' : '';
      if (!why || this.healed.has(g.id + why)) continue;
      this.healed.add(g.id + why);
      const from = Math.max(0, (await viewOf(g)).created - 3600);
      const fetchedAt = Math.round(now());
      const batches = await Promise.all(targets(g.relays).map(x => x.url).map(u => wholeGame(this.relay(u), g, from).catch(() => null)));
      // Only over some relay's whole answer (a Rebuild over nothing would clear the marks and fix nothing).
      if (!batches.some(b => b?.complete)) { this.healed.delete(g.id + why); continue; }
      const union = new Map<string, NostrEvent>();
      for (const e of batches.flatMap(b => b?.events ?? [])) if (e && typeof e.id === 'string') union.set(e.id, e);
      await rebuildGame(g.id, [...union.values()], fetchedAt).catch(e => console.warn('rebuild', e));
    }
  }

  private async onEvent(e: unknown, r: Relay) {
    // One of my self-index records (another device's write): a read soon (selfindex.ts; its own echo is skipped there).
    if ((e as { kind?: number })?.kind === SELF_KIND) { liveRecord(e, r.url).catch(() => {}); return; }
    try {
      const res = await incoming(e, 'live', r.url);
      // An Accept of my invite: a catch-up soon, which settles max takers over fetched games (apply.ts settleOffer).
      if (res?.applied?.newGame) { clearTimeout(this.acceptTimer); this.acceptTimer = setTimeout(() => this.resync(false), 2000); }
      // It builds on events this device lacks (more than a live hiccup): that game's catch-up now, at most once a minute.
      if (res?.r === 'gap' && Date.now() - (this.gapAt.get(res.game) ?? 0) > 60e3) { this.gapAt.set(res.game, Date.now()); this.resync(false, res.game); }
    } catch (err) { console.warn('incoming', err); }
  }
  private gapAt = new Map<string, number>();
  private ixRead: ReturnType<typeof setTimeout> | undefined;
  private ixReadAt = 0;
  private acceptTimer: ReturnType<typeof setTimeout> | undefined;

  private async connect(u: string) {
    const r = this.relay(u);
    try {
      await r.connect();
      this.attempts.set(u, 0);
      this.closedN.set(u, 0);
      this.hbAt.set(u, Date.now());
      // A (re)connect: the live REQ and a catch-up from the heads, and the outbox (a move made offline waits there for
      // its game's catch-up: outbox.ts withheld) — and a read of my self-index records written meanwhile (the live
      // filter carries only what comes while connected).
      this.src = await sources();
      this.subscribe(r);
      this.flushSoon(true);
      // (One read for a burst of connects, at most every 5 minutes: a flaky relay mustn't reread everything.)
      if (this.src.store && Date.now() - this.ixReadAt > 300e3) { clearTimeout(this.ixRead); this.ixRead = setTimeout(() => { this.ixReadAt = Date.now(); indexSync().catch(() => {}); }, 3000); }
    } catch { /* onDrop schedules the retry */ }
  }

  private reconnectLater(u: string) {
    if (!this.relays.has(u)) return;
    const n = this.attempts.get(u) ?? 0;
    this.attempts.set(u, n + 1);
    setTimeout(() => { const r = this.relays.get(u); if (r && (r.state === 'closed' || r.state === 'idle')) this.connect(u); }, RECONNECT[Math.min(n, RECONNECT.length - 1)]);
  }

  /** Visibility regained, back online, a push while visible: check every socket now and re-query. After a long
   *  hide (`hiddenMs` > 60 s) sockets are assumed dead and reopened at once rather than waiting out a heartbeat. */
  revive(hiddenMs = 0) {
    // A long hide (an installed app resumed days later) counts as a new open for the once-per-open rebuild.
    if (hiddenMs > 3600e3) this.healed.clear();
    this.refresh();
    for (const [u, r] of this.relays) {
      if (r.state === 'open' && hiddenMs > 60e3) { r.drop('long hide'); this.attempts.set(u, 0); this.connect(u); }
      else if (r.state === 'open') r.heartbeat().then(ok => { if (ok) { this.hbAt.set(u, Date.now()); this.catchUp(r); } });
      else if (r.state !== 'connecting') { this.attempts.set(u, 0); this.connect(u); }
    }
    // Back (online, visible, a push): what failed for want of a connection is retried now, not after its backoff.
    this.flushSoon(true);
  }

  /** Full fetch ("resync", daily) or a re-query from the heads — one game's on its own relays, else every game's on
   *  every relay. Resolves true as soon as one relay answered fully and its events were applied (false once all failed);
   *  the rest finish in the background. */
  resync(full: boolean, game?: string): Promise<boolean> {
    return sources().then(s => new Promise<boolean>(res => {
      const g = game ? s.games.find(x => x.id === game) : undefined;
      const only: Sources = game ? { games: g ? [g] : [], offers: [] } : s;
      const rs = g ? targets(g.relays).map(r => this.relay(r.url)) : [...this.relays.values()];
      let left = rs.length;
      if (!left) res(false);
      for (const r of rs) catchUp(r, only, 'catchup', full).catch(() => null).then(x => {
        if (x?.complete) res(true);
        if (!--left) { res(false); this.healAll(); }
      });
    }));
  }

  /** A move of mine from the last ~10 minutes waits for its receipt (later, pushes and the backstop cover delivery). */
  private async awaiting(): Promise<boolean> {
    for (const g of await db.all<Game>('games')) {
      if (g.turn !== 'opp' || g.kind !== 'friend' || g.terminal || now() - g.headAt * 1000 > 10 * 60e3) continue;
      if (!(await db.get<{ ack?: unknown }>('events', g.head))?.ack) return true;
    }
    return false;
  }

  private retriedAt = 0;
  private tick() {
    // Events dated ahead of this clock (Apply 14) wait for it: retried every minute while a page runs.
    if (Date.now() - this.retriedAt > 60e3) { this.retriedAt = Date.now(); sources().then(s => s.games.filter(g => g.pending?.length).forEach(g => retryPending(g.id).catch(() => {}))); }
    if (document.visibilityState === 'visible') {
      const t = Date.now();
      for (const [u, r] of this.relays) {
        // (A live event lost on every relay comes back only by a query: after a passing heartbeat, while a move of mine
        // still waits for its receipt, this relay is asked again.)
        if (r.state === 'open' && t - (this.hbAt.get(u) ?? 0) >= HB) { this.hbAt.set(u, t); r.heartbeat().then(async ok => { if (ok && await this.awaiting()) this.catchUp(r); }); }
      }
    }
    // Relay retries inside this run (backoff per relay in each entry), and pushes whose retry is due (the worker
    // decides; it has no timer of its own).
    db.all<OutEntry>('outbox').then(es => {
      if (es.some(e => Object.values(e.relays).some(x => x.next > 0 && x.next <= now()))) this.flushSoon();
      // A push due and not merely waiting for its first {flush} (which may have been lost).
      if (es.some(e => pushDue(e) && now() - e.created > 5000)) this.onPushDue();
    });
  }

  /** Entries being published now (a new one doesn't wait behind them: outbox.ts flush). */
  private inflight = new Set<string>();

  /** `reconnected`: a socket came (back) up, so connection failures are retried without their backoff. */
  flushSoon(reconnected = false) {
    flush(this.transport, this.run, reconnected, false, this.inflight).catch(e => console.warn('flush', e));
  }

  status(): RelayStatus[] {
    return [...this.relays.values()].map(r => ({ url: r.url, state: r.state, rtt: r.rtt, error: r.lastError, limited: r.rateLimitedUntil > Date.now(), notice: r.notice }));
  }
}
