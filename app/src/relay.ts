// One relay connection (NIP-01; OK prefixes per NIP-01). Long-lived in a page's pool, short-lived in a
// service-worker run. No NIP-42: DESIGN §5 rejects AUTH machinery until a relay we need requires it.
import type { NostrEvent } from './referee';
import { randomHex } from './util';

export type Filter = Record<string, unknown>;
export interface Sub { filters: Filter[]; onEvent: (e: unknown) => void; onEose?: () => void; onClosed?: (msg: string) => void; eosed?: boolean }
export interface PubResult { ok: boolean; msg: string }

const OPEN_TIMEOUT = 8000;
const OK_TIMEOUT = 6000;
/** nos.lol answered "rate-limited: slow down matey" at ~5 events/s (2026-10-24). */
const PACE = 250;
/** Why a socket we closed ourselves ended (a publish still waiting answers `error: closed by us`). */
export const CLOSED = 'closed by us';

export class Relay {
  ws: WebSocket | null = null;
  state: 'idle' | 'connecting' | 'open' | 'closed' = 'idle';
  subs = new Map<string, Sub>();
  private oks = new Map<string, (r: PubResult) => void>();
  private opening: Promise<void> | null = null;
  rateLimitedUntil = 0;
  rtt = -1;
  lastMsg = 0;
  lastError = '';
  notice = '';
  onDrop: (() => void) | null = null;
  onOpen: (() => void) | null = null;
  private nextSend = 0;
  /** Fails the socket being opened (a drop while it connects ends its connect() at once, not at the open timeout). */
  private failOpen: ((e: Error) => void) | null = null;

  constructor(readonly url: string) {}

  connect(): Promise<void> {
    if (this.state === 'open') return Promise.resolve();
    return (this.opening ??= new Promise<void>((res, rej) => {
      this.state = 'connecting';
      let ws: WebSocket;
      try { ws = new WebSocket(this.url); } catch (e) { this.opening = null; this.state = 'closed'; return rej(e); }
      this.ws = ws;
      const t = setTimeout(() => fail(new Error('open timeout')), OPEN_TIMEOUT);
      const fail = (e: Error) => { clearTimeout(t); this.failOpen = null; if (this.ws === ws) this.drop(e.message); rej(e); };
      this.failOpen = fail;
      ws.onopen = () => {
        clearTimeout(t);
        this.failOpen = null;
        this.state = 'open'; this.opening = null; this.lastMsg = Date.now();
        for (const [id, s] of this.subs) { s.eosed = false; this.sendRaw(['REQ', id, ...s.filters]); }
        res();
        this.onOpen?.();
      };
      ws.onerror = () => fail(new Error('socket error'));
      ws.onclose = () => fail(new Error('closed'));
      ws.onmessage = m => this.onMessage(m.data);
    }));
  }

  /** Forgets the socket: pending OKs fail; subscriptions stay registered and are re-sent on the next connect. */
  drop(why: string) {
    this.lastError = why;
    const ws = this.ws, failOpen = this.failOpen;
    this.ws = null; this.state = 'closed'; this.opening = null; this.failOpen = null;
    if (ws) { ws.onclose = ws.onerror = ws.onmessage = ws.onopen = null; try { ws.close(); } catch { /* already closed */ } }
    failOpen?.(new Error(why));
    // (Our own close isn't the relay's failure: its publishes aren't recorded — outbox.ts.)
    for (const [, r] of this.oks) r({ ok: false, msg: why === CLOSED ? 'error: ' + CLOSED : 'error: connection lost' });
    this.oks.clear();
    this.onDrop?.();
  }

  close() { this.onDrop = this.onOpen = null; this.subs.clear(); this.drop(CLOSED); }

  private sendRaw(msg: unknown[]) { if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(msg)); }

  private onMessage(data: unknown) {
    this.lastMsg = Date.now();
    let m: unknown[];
    try { m = JSON.parse(String(data)); } catch { return; }
    if (!Array.isArray(m)) return;
    const [type, a, b, c] = m as [string, any, any, any];
    if (type === 'EVENT') this.subs.get(a)?.onEvent(b);
    else if (type === 'EOSE') { const s = this.subs.get(a); if (s) { s.eosed = true; s.onEose?.(); } }
    else if (type === 'OK') {
      const r = this.oks.get(a);
      if (!r) return;
      this.oks.delete(a);
      const msg = String(c ?? '');
      r({ ok: !!b || msg.startsWith('duplicate:'), msg });
    } else if (type === 'CLOSED') {
      const s = this.subs.get(a);
      if (s) { this.subs.delete(a); s.onClosed?.(String(b ?? '')); }
    } else if (type === 'NOTICE') this.notice = String(a).slice(0, 200);
  }

  async publish(e: NostrEvent): Promise<PubResult> {
    if (Date.now() < this.rateLimitedUntil) return { ok: false, msg: 'rate-limited: backing off' };
    try { await this.connect(); } catch (err) { return { ok: false, msg: 'error: ' + (err as Error).message }; }
    const wait = this.nextSend - Date.now();
    this.nextSend = Math.max(Date.now(), this.nextSend) + PACE;
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    // (Dropped while it waited its turn: no OK can come.)
    if (this.state !== 'open') return { ok: false, msg: 'error: ' + (this.lastError || 'connection lost') };
    const r = await new Promise<PubResult>(res => {
      const t = setTimeout(() => { this.oks.delete(e.id); res({ ok: false, msg: 'error: no OK in time' }); }, OK_TIMEOUT);
      this.oks.set(e.id, r => { clearTimeout(t); res(r); });
      this.sendRaw(['EVENT', e]);
    });
    if (r.msg.startsWith('rate-limited:')) this.rateLimitedUntil = Date.now() + 300e3;
    return r;
  }

  subscribe(filters: Filter[], s: Omit<Sub, 'filters'>, id = 's' + randomHex(6)): string {
    this.subs.set(id, { ...s, filters });
    this.sendRaw(['REQ', id, ...filters]);
    return id;
  }

  unsubscribe(id: string) { if (this.subs.delete(id)) this.sendRaw(['CLOSE', id]); }

  /** Stored events matching the filters, until EOSE / CLOSED / timeout. */
  async query(filters: Filter[], timeout = 8000): Promise<{ events: unknown[]; complete: boolean }> {
    await this.connect();
    return new Promise(res => {
      const events: unknown[] = [];
      let id = '';
      const fin = (complete: boolean) => { clearTimeout(t); this.unsubscribe(id); res({ events, complete }); };
      const t = setTimeout(() => fin(false), timeout);
      id = this.subscribe(filters, { onEvent: e => { if (e && typeof (e as { id?: unknown }).id === 'string' && Number.isSafeInteger((e as { created_at?: unknown }).created_at)) events.push(e); }, onEose: () => fin(true), onClosed: () => fin(false) });
    });
  }

  /** Liveness (DESIGN §5): a REQ for a random id must reach EOSE within ~5 s, or the socket is dead (dropped here). */
  async heartbeat(): Promise<boolean> {
    if (this.state !== 'open') return false;
    const t0 = Date.now();
    return new Promise(res => {
      let id = '';
      const t = setTimeout(() => { this.unsubscribe(id); this.drop('heartbeat timeout'); res(false); }, 5000);
      const fin = () => { clearTimeout(t); this.rtt = Date.now() - t0; this.unsubscribe(id); res(true); };
      id = this.subscribe([{ ids: [randomHex(32)] }], { onEvent: () => {}, onEose: fin, onClosed: fin }, 'hb' + randomHex(4));
    });
  }
}
