// Single SQLite Durable Object (DESIGN §4).
// Workers Free limits (checked 2026-12-26; recheck when daily usage nears any): 100k reqs, 100k DO reqs incl. alarms,
// 100k SQLite rows written, 5M rows read, 5 GB Free account-wide (Cloudflare's limits table says 10 GB/object while its
// SQLITE_FULL FAQ says 1 GB/object on Free — keep sub-1 GB guards until measured on first deploy, plus SQLITE_FULL fallback),
// 13,000 GB-s/day (1 object <= 10,800 GB-s). Once the account exceeds daily rows read/written on Free, SQLite objects
// cannot start until 00:00 UTC even without storage access — our internal stopping tiers are what keep push alive on a
// bad day. Assumes this Worker is the sole SQLite DO on its Cloudflare account (isolate onto a dedicated account before public release).
import { DurableObject } from 'cloudflare:workers';
import { deliverBatch, devPushOrigin, apple, fcm, vapid, signJwt, SLOT, type Sub, type PushJob } from './webpush';
import type { Env } from './index';

const DAY = 864e5;
// Ordered write tiers: links stop first, then parks, stores, registrations/forget/drops/sweeps (ROWS), then alarms (HARD_ROWS).
const LINK_STOP = 65_000, PARK_STOP = 70_000, STORE_STOP = 78_000, ROWS = 85_000, HARD_ROWS = 95_000;
// Read tiers: mail/link reads stop first, write-path scans second, push delivery (publish/alarm) last.
const MAIL_READS = 3_000_000, WRITE_READS = 4_200_000, READ_ROWS = 4_900_000;
// Per-key / per-IP daily allowances (persisted in budget.meta with Space-Saving eviction; table sizes cap error well
// below limits while keeping the encoded blob <= ~14 KB / ~0.05 ms).
const KEY_MAIL_READS = 50_000, IP_WRITE_ROWS = 4_000, IP48_WRITE_ROWS = 12_000;
const KEY_CACHE_MAX = 256, IP_CACHE_MAX = 256, IP48_CACHE_MAX = 64;
// Global per-topic push caps inside the Hub (exact across all Cloudflare PoPs): bounds unsigned slot-timer spam to
// <= 30/hr per topic and cross-PoP publish spam to <= 60/10 min per topic without affecting mailbox storage.
const TOPIC_TIMER_PUSHES = 30, TOPIC_PUB_PUSHES = 60, PUB_WIN_MS = 600_000, TIMER_WIN_MS = 3_600_000, PUSH_WIN_MAX = 4_096, PUSH_PERSIST_MIN = 10, PUSH_PERSIST_MAX = 128, APPLE_DEDUP_MS = 600_000;
// 12 new authors/day/IP on one topic * 7 d RING_PROTECT = 84 < 100 RINGS: a single IP cannot fill a victim's mailbox even across days.
const TOPIC_IP_NEW_AUTHORS = 12, TOPIC_IP_PERSIST_MIN = 6, TOPIC_IP_PERSIST_MAX = 64;
// Workers Free DO request limit is 100k/day (incl. alarms): stop sweep alarms at 85k and log budget_hit at 90k.
const DO_REQS_SWEEP_STOP = 85_000, DO_REQS_ALERT = 90_000;
const FLUSH_WRITES = 32, FLUSH_READS = 4_096, FLUSH_DELAY = 30_000, READ_FLUSH_DELAY = 300_000;
// Conservative sub-1 GB guards (see header; ~250k mailbox rows at 500 MB); SQLITE_FULL also arms pressure sweeps.
const PRESSURE_BYTES = 500e6, STORE_BYTES = 750e6, ALL_BYTES = 900e6;
const TOPIC_ENDPOINTS = 10;
const TOUCH_INTERVAL = 7 * DAY, DORMANT = 90 * DAY, GONE_KEEP = 30 * DAY;
const RINGS = 100, SLOTS = 3, KEEP = 60 * DAY, PRESSURE_KEEP = 15 * DAY, RING_PROTECT = 7 * DAY;
const MAIL_LIMIT = 512;
const MAX_TIMERS = 64, TIMER_KEEP = 2 * DAY, PRESSURE_TIMER_KEEP = 1 * DAY, PARK_SLACK = 60_000;
const FULL_CACHE_MAX = 2048;
// 45 subrequests < Workers' 50/invocation limit; alarms get 30 s DO CPU. 60 s grid coalesces timers and prevents duplicate setAlarms.
const ALARM_FETCHES = 45, ALARM_TIMERS = 64, ALARM_COALESCE = 60_000, ALARM_SLACK = 500;
const SWEEP_BATCH = 500, SWEEP_DAILY = 4_000, SWEEP_INTERVAL_DAYS = 7;

export interface Stored { id: string; author: string; created: number }
interface PublishResult { stored: boolean; subs: Sub[]; authorization: Record<string, string> }
// Matches Cloudflare's Free-tier DO quota errors ("Exceeded allowed rows written/rows read/volume of requests in Durable Objects free tier").
export const isFreeQuotaError = (e: unknown) => /Exceeded allowed .* in Durable Objects free tier/i.test(String(e));

export class Hub extends DurableObject<Env> {
  private sql: SqlStorage;
  private day = 0;
  private used = 0;
  private sweepWrites = 0;
  private reads = 0;
  private saved = 0;
  private savedReads = 0;
  private lastAt = 0;
  private sweepDay = 0;
  private ringCur: string | null = null;
  private linkCur: string | null = null;
  private timerCur: string | null = null;
  private subCur: string | null = null;
  private ownerCur: string | null = null;
  private goneCur: string | null = null;
  // Timer rows <= (timerAt, timerTopic, timerSeq) have fired (0 deletes on fire).
  private timerAt = 0;
  private timerTopic = '';
  private timerSeq = '';
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushKind: 'write' | 'read' | null = null;
  private diskFull = false;
  private cfQuota = false;
  private nextAlarm: number | null | undefined = undefined;
  private lastAlarm = 0;
  private alarmInit: Promise<void> | null = null;
  // Negative caches: fullRing -> protection expiry ms; fullTimers -> furthest unfired `at`.
  private fullRing = new Map<string, number>();
  private fullTimers = new Map<string, number>();
  private keyReads = new Map<string, number>();
  private ipWrites = new Map<string, number>();
  private ip48Writes = new Map<string, number>();
  private topicIpAuthors = new Map<string, number>();
  private timerPushWin = 0;
  private timerPushes = new Map<string, number>();
  private pubPushWin = 0;
  private pubPushes = new Map<string, number>();
  private counts = { s: 0, p: 0, r: 0, l: 0, a: 0, g: 0 };
  private reqs = { pub: 0, park: 0, unp: 0, reg: 0, mail: 0, link: 0, drop: 0, fgt: 0, alm: 0 };
  private firstHit: Record<string, number> = {};
  private dirtyMeta = false;
  // In-memory Apple dedup fallback so retries still push at most once per event even when `store()` returns `'no'` (budget/full ring).
  private appleSeen = new Map<string, number>();
  // Shared VAPID JWT cache (persisted in `vapid_jwt`, 12 h TTL refreshed at 11 h; Apple limits refresh to <=1/hr).
  private jwtCache = new Map<string, { pub: string; token: string; exp: number }>();
  private jwtSigning = new Map<string, Promise<string>>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.migrate();
    let b: Record<string, SqlStorageValue> | undefined;
    try {
      b = this.sql.exec('SELECT day, used, sweep_writes, reads, last_at, sweep_day, ring_cur, link_cur, timer_cur, sub_cur, owner_cur, gone_cur, timer_at, timer_topic, timer_seq, meta FROM budget WHERE k = 0').toArray()[0];
    } catch {
      throw new Error('budget schema mismatch: missing migration step (or stale local dev state)');
    }
    if (b) {
      this.day = b.day as number;
      this.saved = this.used = b.used as number;
      this.sweepWrites = b.sweep_writes as number;
      this.savedReads = this.reads = b.reads as number;
      this.lastAt = Math.max(Date.now(), (b.last_at as number) + 1000);
      this.sweepDay = b.sweep_day as number;
      this.ringCur = b.ring_cur === null ? null : String(b.ring_cur);
      this.linkCur = b.link_cur === null ? null : String(b.link_cur);
      this.timerCur = b.timer_cur === null ? null : String(b.timer_cur);
      this.subCur = b.sub_cur === null ? null : String(b.sub_cur);
      this.ownerCur = b.owner_cur === null ? null : String(b.owner_cur);
      this.goneCur = b.gone_cur === null ? null : String(b.gone_cur);
      this.timerAt = b.timer_at as number;
      this.timerTopic = String(b.timer_topic);
      this.timerSeq = String(b.timer_seq);
      if (typeof b.meta === 'string' && b.meta) {
        try {
          const m = JSON.parse(b.meta) as { k?: Record<string, number>; w?: Record<string, number>; w48?: Record<string, number>; ta?: Record<string, number>; tp?: Record<string, number>; tw?: number; pp?: Record<string, number>; pw?: number; c?: Record<string, number>; q?: Record<string, number>; h?: Record<string, number> };
          if (m.k && typeof m.k === 'object') {
            for (const [rk, n] of Object.entries(m.k)) if (typeof n === 'number' && n > 0) this.keyReads.set(rk, n);
          }
          if (m.w && typeof m.w === 'object') {
            for (const [it, n] of Object.entries(m.w)) if (typeof n === 'number' && n > 0) this.ipWrites.set(it, n);
          }
          if (m.w48 && typeof m.w48 === 'object') {
            for (const [it, n] of Object.entries(m.w48)) if (typeof n === 'number' && n > 0) this.ip48Writes.set(it, n);
          }
          if (m.ta && typeof m.ta === 'object') {
            for (const [tk, n] of Object.entries(m.ta)) if (typeof n === 'number' && n > 0) this.topicIpAuthors.set(tk, n);
          }
          if (typeof m.tw === 'number' && m.tw === Math.floor(Date.now() / TIMER_WIN_MS) && m.tp && typeof m.tp === 'object') {
            this.timerPushWin = m.tw;
            for (const [t, n] of Object.entries(m.tp)) if (typeof n === 'number' && n > 0) this.timerPushes.set(t, n);
          }
          if (typeof m.pw === 'number' && m.pw === Math.floor(Date.now() / PUB_WIN_MS) && m.pp && typeof m.pp === 'object') {
            this.pubPushWin = m.pw;
            for (const [t, n] of Object.entries(m.pp)) if (typeof n === 'number' && n > 0) this.pubPushes.set(t, n);
          }
          if (m.c && typeof m.c === 'object') {
            for (const k of ['s', 'p', 'r', 'l', 'a', 'g'] as const) if (typeof m.c[k] === 'number' && m.c[k] > 0) this.counts[k] = m.c[k];
          }
          if (m.q && typeof m.q === 'object') {
            for (const k of ['pub', 'park', 'unp', 'reg', 'mail', 'link', 'drop', 'fgt', 'alm'] as const) if (typeof m.q[k] === 'number' && m.q[k] > 0) this.reqs[k] = m.q[k];
          }
          if (m.h && typeof m.h === 'object') {
            for (const [hk, ts] of Object.entries(m.h)) if (typeof ts === 'number' && ts > 0) this.firstHit[hk] = ts;
          }
        } catch { /* ignore corrupt meta */ }
      }
    }
  }

  // workerd blocks `PRAGMA user_version`, so schema version lives in `meta`. Never edit v1 in place post-deploy.
  private migrate(): void {
    this.sql.exec('CREATE TABLE IF NOT EXISTS meta(k INTEGER PRIMARY KEY, v INTEGER) WITHOUT ROWID');
    const ver = (this.sql.exec('SELECT v FROM meta WHERE k = 0').toArray()[0]?.v as number) ?? 0;
    if (ver < 1) {
      this.ctx.storage.transactionSync(() => {
        // WITHOUT ROWID avoids double-billing rowid writes; `timers_at` is the sole secondary index (`ring` has <=300 rows/topic,
        // so PK-prefix scans on `mail` trade cheap reads from the 5M budget to halve `store` writes from 2 rows to 1).
        for (const s of [
          'CREATE TABLE IF NOT EXISTS subs(ep_id TEXT PRIMARY KEY, endpoint TEXT, p256dh TEXT, auth TEXT, origin TEXT, topics TEXT, at INTEGER) WITHOUT ROWID',
          'CREATE TABLE IF NOT EXISTS topics(topic TEXT, ep_id TEXT, PRIMARY KEY(topic, ep_id)) WITHOUT ROWID',
          'CREATE TABLE IF NOT EXISTS topic_owners(topic TEXT PRIMARY KEY, read_key TEXT, at INTEGER) WITHOUT ROWID',
          'CREATE TABLE IF NOT EXISTS timers(topic TEXT, seq TEXT, at INTEGER, body TEXT, PRIMARY KEY(topic, seq)) WITHOUT ROWID',
          'CREATE INDEX IF NOT EXISTS timers_at ON timers(at)',
          'CREATE TABLE IF NOT EXISTS ring(topic TEXT, author TEXT, slot INTEGER, id TEXT, created INTEGER, at INTEGER, ev TEXT, PRIMARY KEY(topic, author, slot)) WITHOUT ROWID',
          'CREATE TABLE IF NOT EXISTS links(tag TEXT PRIMARY KEY, id TEXT, exp INTEGER, ev TEXT) WITHOUT ROWID',
          // Tombstones of push-service-retired (404/410) endpoints for GONE_KEEP so daily renewals return 410 instead of silently re-adding a dead token.
          'CREATE TABLE IF NOT EXISTS gone(ep_id TEXT PRIMARY KEY, at INTEGER) WITHOUT ROWID',
          'CREATE TABLE IF NOT EXISTS budget(k INTEGER PRIMARY KEY, day INTEGER, used INTEGER, sweep_writes INTEGER, reads INTEGER, last_at INTEGER, sweep_day INTEGER, ring_cur TEXT, link_cur TEXT, timer_cur TEXT, sub_cur TEXT, owner_cur TEXT, gone_cur TEXT, timer_at INTEGER, timer_topic TEXT, timer_seq TEXT, meta TEXT)',
          // Prefer reading `days` in Cloudflare Data Studio. Never store a DO export (`cf durable-objects export --worker rejoinder-push --class Hub --name hub --jurisdiction eu`) on a machine holding VAPID_KEY: `subs` + VAPID_KEY can push to every device.
          'CREATE TABLE IF NOT EXISTS days(day INTEGER PRIMARY KEY, json TEXT) WITHOUT ROWID',
          'CREATE TABLE IF NOT EXISTS vapid_jwt(aud TEXT PRIMARY KEY, pub TEXT, token TEXT, exp INTEGER) WITHOUT ROWID',
          'INSERT OR REPLACE INTO meta VALUES (0, 1)',
        ]) this.sql.exec(s);
      });
    }
  }

  private scale(): number {
    const n = Number(this.env.BUDGET_SCALE);
    return n > 0 && n <= 1 ? n : 1;
  }
  private lim(base: number): number { return Math.max(1, Math.floor(base * this.scale())); }
  private linkStop() { return this.lim(LINK_STOP); }
  private parkStop() { return this.lim(PARK_STOP); }
  private storeStop() { return this.lim(STORE_STOP); }
  private allRows() { return this.lim(ROWS); }
  private hardRows() { return Math.max(this.allRows() + 1, this.lim(HARD_ROWS)); }
  private readRows() { return this.lim(READ_ROWS); }
  private writeReads() { return this.lim(WRITE_READS); }
  private mailReads() { return this.lim(MAIL_READS); }
  private keyMailReads() { return this.lim(KEY_MAIL_READS); }
  private ipWriteRows() { return this.lim(IP_WRITE_ROWS); }
  private ip48WriteRows() { return this.lim(IP48_WRITE_ROWS); }
  private flushWrites() { return Math.min(FLUSH_WRITES, Math.max(1, Math.floor(this.allRows() / 4))); }
  private flushReads() { return Math.min(FLUSH_READS, Math.max(16, Math.floor(this.readRows() / 8))); }

  private tick(): number {
    const n = Date.now();
    return (this.lastAt = n > this.lastAt ? n : this.lastAt + 1);
  }

  private q(sql: string, ...a: SqlStorageValue[]): Record<string, SqlStorageValue>[] {
    const cur = this.sql.exec(sql, ...a);
    const rows = cur.toArray();
    this.reads += cur.rowsRead;
    return rows;
  }

  private w(sql: string, ...a: SqlStorageValue[]): void {
    const cur = this.sql.exec(sql, ...a);
    cur.toArray();
    this.used += cur.rowsWritten;
    this.reads += cur.rowsRead;
  }

  private nextTimerAt(): number | null {
    const row = this.q(
      'SELECT at FROM timers WHERE (at, topic, seq) > (?, ?, ?) ORDER BY at ASC, topic ASC, seq ASC LIMIT 1',
      this.timerAt, this.timerTopic, this.timerSeq,
    )[0];
    return typeof row?.at === 'number' ? row.at : null;
  }

  private rollover(schedule = true): void {
    const today = Math.floor(Date.now() / DAY);
    if (today === this.day) return;
    const prevDay = this.day;
    const summary = prevDay > 0 ? JSON.stringify({
      ev: 'daily', day: prevDay, used: this.used,
      stores: this.counts.s, parks: this.counts.p, regs: this.counts.r, links: this.counts.l, sweeps: this.sweepWrites, alarms: this.counts.a, gone: this.counts.g,
      reqs: this.reqs, reads: this.reads, bytes: this.sql.databaseSize,
      ...(Object.keys(this.firstHit).length ? { hit: this.firstHit } : {}),
    }) : '';
    if (summary) console.log(summary);
    this.day = today;
    this.used = this.reads = this.saved = this.savedReads = this.sweepWrites = 0;
    this.counts = { s: 0, p: 0, r: 0, l: 0, a: 0, g: 0 };
    this.reqs = { pub: 0, park: 0, unp: 0, reg: 0, mail: 0, link: 0, drop: 0, fgt: 0, alm: 0 };
    this.keyReads.clear();
    this.ipWrites.clear();
    this.ip48Writes.clear();
    this.topicIpAuthors.clear();
    this.timerPushes.clear();
    this.pubPushes.clear();
    this.firstHit = {};
    this.dirtyMeta = false;
    this.cfQuota = false;
    if (summary) {
      try {
        this.w('INSERT OR REPLACE INTO days VALUES (?, ?)', prevDay, summary);
        // Sweep expired cached VAPID JWTs (12 h TTL) so synthetic push-host subdomains cannot grow `vapid_jwt` forever.
        this.w('DELETE FROM vapid_jwt WHERE exp < ?', Math.floor(Date.now() / 1000));
      } catch (e) { if (!this.onQuota(e)) console.error('days save failed', e); }
    }
    if (prevDay === 0) {
      this.sweepDay = today;
    } else {
      // Sweep expired links (<=8 d), fired timers (<=2 d), and 60-day mailbox rows daily (honours the Privacy page's 60-day promise).
      if (this.linkCur === null) this.linkCur = '';
      if (this.timerCur === null) this.timerCur = '';
      if (this.ringCur === null) this.ringCur = '';
      if (this.goneCur === null) this.goneCur = '';
      // Check weekly cadence BEFORE arming storage-pressure sweeps so sustained pressure never starves weekly dormancy sweeps.
      const weeklyActive = this.subCur !== null || this.ownerCur !== null;
      if (!weeklyActive && today - this.sweepDay >= SWEEP_INTERVAL_DAYS) {
        this.subCur = '';
        this.ownerCur = '';
        this.sweepDay = today;
      } else if (this.sql.databaseSize >= PRESSURE_BYTES) {
        if (this.subCur === null) this.subCur = '';
        if (this.ownerCur === null) this.ownerCur = '';
      }
    }
    this.save('force');
    if (!schedule) return;
    // Defer the midnight sweep to the alarm (1 s later) instead of adding sweep work to whichever user request crosses midnight;
    // when nothing is due sooner, schedule next UTC midnight so 60-day retention sweeps run even with zero traffic.
    const nextTimer = this.nextTimerAt();
    let wake: number | null = nextTimer;
    const sweepWake = this.sweepDue() ? Date.now() + 1000 : null;
    if (sweepWake !== null) wake = wake === null ? sweepWake : Math.min(wake, sweepWake);
    if (wake === null) wake = (this.day + 1) * DAY + 1000;
    this.ctx.waitUntil(this.ensureAlarm(wake, false).catch(e => console.error('rollover schedule', e)));
  }

  private sweepDue(): boolean {
    return this.ringCur !== null || this.linkCur !== null || this.timerCur !== null || this.subCur !== null || this.ownerCur !== null || this.goneCur !== null;
  }

  private totalReqs(): number {
    return this.reqs.pub + this.reqs.park + this.reqs.unp + this.reqs.reg + this.reqs.mail + this.reqs.link + this.reqs.drop + this.reqs.fgt + this.reqs.alm;
  }

  private countReq(k: keyof Hub['reqs']): void {
    this.rollover();
    this.reqs[k]++;
    if (this.totalReqs() >= this.lim(DO_REQS_ALERT)) this.markHit('do_reqs');
  }

  private hasRows(): boolean {
    return this.q('SELECT 1 FROM ring LIMIT 1').length > 0
      || this.q('SELECT 1 FROM links LIMIT 1').length > 0
      || this.q('SELECT 1 FROM timers LIMIT 1').length > 0
      || this.q('SELECT 1 FROM subs LIMIT 1').length > 0
      || this.q('SELECT 1 FROM topic_owners LIMIT 1').length > 0
      || this.q('SELECT 1 FROM gone LIMIT 1').length > 0;
  }

  // Snap production timers (>= 60 s out) and all coalesced wakeups after an alarm to one 60 s grid so alarm()'s finally
  // and subsequent park() calls agree on the exact same timestamp (0 duplicate setAlarms), while short dev/test timers on an idle DO fire promptly.
  private snapAlarm(at: number, coalesce: boolean): number {
    if (!coalesce) return at;
    const now = Date.now();
    if (this.lastAlarm === 0 && at < now + ALARM_COALESCE) return at;
    const minGrid = this.lastAlarm > 0 ? (Math.floor(this.lastAlarm / ALARM_COALESCE) + 1) * ALARM_COALESCE : 0;
    return Math.max(Math.ceil(at / ALARM_COALESCE) * ALARM_COALESCE, minGrid);
  }

  private async ensureAlarm(at: number, coalesce = true): Promise<void> {
    if (!this.may('hard')) return;
    const target = this.snapAlarm(at, coalesce);
    if (this.nextAlarm === undefined) {
      this.alarmInit ??= this.ctx.storage.getAlarm().then(stored => {
        if (this.nextAlarm === undefined) this.nextAlarm = stored;
      }).finally(() => { this.alarmInit = null; });
      await this.alarmInit;
    }
    if (this.nextAlarm == null || target < this.nextAlarm) {
      this.nextAlarm = target;
      try {
        await this.ctx.storage.setAlarm(target);
      } catch (e) {
        this.nextAlarm = undefined;
        if (this.onQuota(e)) return;
        throw e;
      }
      this.used++;
      this.counts.a++;
      this.save();
    }
  }

  private rememberFull(cache: Map<string, number>, topic: string, until: number): void {
    if (cache.size >= FULL_CACHE_MAX) {
      const now = Date.now();
      for (const [k, v] of cache) if (v <= now) cache.delete(k);
      if (cache.size >= FULL_CACHE_MAX) cache.delete(cache.keys().next().value!);
    }
    cache.set(topic, until);
  }

  // Cap all sweeps (both the 4,000-row base allowance and paced backlog) at linkStop() so sweeps never cross PARK_STOP or STORE_STOP.
  private sweepCeiling(): number {
    const elapsed = Math.max(0, Math.min(DAY, Date.now() - this.day * DAY));
    return Math.floor((this.linkStop() * elapsed) / DAY);
  }

  private sweepDailyCap(): number {
    return Math.min(SWEEP_DAILY, Math.max(1, Math.floor(this.linkStop() / 4)));
  }

  private sweepMinBatch(): number {
    return Math.min(SWEEP_BATCH, this.sweepDailyCap(), Math.max(20, Math.floor(this.linkStop() / 8)));
  }

  private devPush(): string | undefined {
    return devPushOrigin(this.env.DEV_PUSH);
  }

  private nextSweepAt(): number | null {
    const minBatch = this.sweepMinBatch();
    const ceil = this.linkStop();
    if (!this.sweepDue() || this.used + minBatch > ceil || this.reads >= this.writeReads() || this.totalReqs() >= this.lim(DO_REQS_SWEEP_STOP)) return null;
    const at = this.day * DAY + Math.ceil(((this.used + minBatch) * DAY) / ceil);
    if (at >= (this.day + 1) * DAY) return null;
    return Math.max(Date.now(), at);
  }

  private sweepStep(limit: number): boolean {
    if (!this.sweepDue() || !this.may('hard') || this.totalReqs() >= this.lim(DO_REQS_SWEEP_STOP)) return false;
    const dailyCap = this.sweepDailyCap();
    const minBatch = this.sweepMinBatch();
    const ceil = this.linkStop();
    const before = this.used;
    const room = () => {
      if (this.used >= ceil || this.reads >= this.writeReads()) return 0;
      const baseLeft = dailyCap - (this.sweepWrites + (this.used - before));
      const paceLeft = this.sweepCeiling() - this.used;
      return Math.min(ceil - this.used, Math.max(0, baseLeft, paceLeft));
    };
    // Require a full minBatch of room so timer alarms never trigger tiny paced steps and forced saves.
    if (room() < minBatch) return false;
    const pressure = this.diskFull || this.sql.databaseSize >= PRESSURE_BYTES;
    const cutoffMs = Date.now() - (pressure ? PRESSURE_KEEP : KEEP);
    const cutoffS = Math.floor(Date.now() / 1000);
    // Include TOUCH_INTERVAL under pressure so a player whose `at` was touched up to 7 d before their last visit still
    // keeps their subscription across a full 14 d pace (PRESSURE_KEEP + TOUCH_INTERVAL = 22 d).
    const dormantCutoff = Date.now() - (pressure ? PRESSURE_KEEP + TOUCH_INTERVAL : DORMANT);

    if (this.linkCur !== null && room() > 0) {
      const lim = Math.min(limit, room());
      const rows = this.q('SELECT tag, exp FROM links WHERE tag > ? ORDER BY tag ASC LIMIT ?', this.linkCur, lim);
      if (rows.length) {
        const last = String(rows[rows.length - 1].tag);
        if (rows.some(r => (r.exp as number) < cutoffS)) {
          this.w('DELETE FROM links WHERE tag > ? AND tag <= ? AND exp < ?', this.linkCur, last, cutoffS);
        }
        this.linkCur = rows.length < lim ? null : last;
      } else {
        this.linkCur = null;
      }
    }

    if (this.ringCur !== null && room() > 0) {
      const lim = Math.min(limit, room());
      let t = '', a = '', s = -1;
      if (this.ringCur) { try { [t, a, s] = JSON.parse(this.ringCur) as [string, string, number]; } catch { /* restart */ } }
      const rows = this.q(
        'SELECT topic, author, slot, at FROM ring WHERE (topic, author, slot) > (?, ?, ?) ORDER BY topic ASC, author ASC, slot ASC LIMIT ?',
        t, a, s, lim,
      );
      if (rows.length) {
        const last = rows[rows.length - 1];
        if (rows.some(r => (r.at as number) < cutoffMs)) {
          this.w('DELETE FROM ring WHERE (topic, author, slot) > (?, ?, ?) AND (topic, author, slot) <= (?, ?, ?) AND at < ?',
            t, a, s, last.topic, last.author, last.slot, cutoffMs);
        }
        this.ringCur = rows.length < lim ? null : JSON.stringify([String(last.topic), String(last.author), last.slot as number]);
      } else {
        this.ringCur = null;
      }
    }

    if (this.timerCur !== null && room() > 0) {
      const lim = Math.min(limit, room());
      let t = '', q = '';
      if (this.timerCur) { try { [t, q] = JSON.parse(this.timerCur) as [string, string]; } catch { /* restart */ } }
      const rows = this.q(
        'SELECT topic, seq, at FROM timers WHERE (topic, seq) > (?, ?) ORDER BY topic ASC, seq ASC LIMIT ?',
        t, q, lim,
      );
      if (rows.length) {
        const last = rows[rows.length - 1];
        // Only delete rows that have BOTH already fired (at < timerAt) AND gone untouched for TIMER_KEEP (1 d under pressure).
        const timerCutoff = Math.min(Date.now() - (pressure ? PRESSURE_TIMER_KEEP : TIMER_KEEP), this.timerAt);
        if (rows.some(r => (r.at as number) < timerCutoff)) {
          this.w('DELETE FROM timers WHERE (topic, seq) > (?, ?) AND (topic, seq) <= (?, ?) AND at < ?',
            t, q, last.topic, last.seq, timerCutoff);
          this.fullTimers.clear();
        }
        this.timerCur = rows.length < lim ? null : JSON.stringify([String(last.topic), String(last.seq)]);
      } else {
        this.timerCur = null;
      }
    }

    if (this.subCur !== null && room() > 0) {
      const rows = this.q('SELECT ep_id, topics, at FROM subs WHERE ep_id > ? ORDER BY ep_id ASC LIMIT ?', this.subCur, limit);
      if (rows.length) {
        let lastId = this.subCur;
        let stoppedEarly = false;
        for (const r of rows) {
          const id = String(r.ep_id);
          if ((r.at as number) < dormantCutoff) {
            const ts = String(r.topics).split(',').filter(Boolean);
            const cost = ts.length + 1;
            if (cost > room()) { stoppedEarly = true; break; }
            this.ctx.storage.transactionSync(() => {
              for (const t of ts) this.w('DELETE FROM topics WHERE topic = ? AND ep_id = ?', t, id);
              this.w('DELETE FROM subs WHERE ep_id = ?', id);
            });
          }
          lastId = id;
        }
        this.subCur = !stoppedEarly && rows.length < limit ? null : lastId;
      } else {
        this.subCur = null;
      }
    }

    if (this.goneCur !== null && room() > 0) {
      const lim = Math.min(limit, room());
      const rows = this.q('SELECT ep_id, at FROM gone WHERE ep_id > ? ORDER BY ep_id ASC LIMIT ?', this.goneCur, lim);
      if (rows.length) {
        const last = String(rows[rows.length - 1].ep_id);
        const goneCutoff = Date.now() - (pressure ? PRESSURE_KEEP : GONE_KEEP);
        if (rows.some(r => (r.at as number) < goneCutoff)) {
          this.w('DELETE FROM gone WHERE ep_id > ? AND ep_id <= ? AND at < ?', this.goneCur, last, goneCutoff);
        }
        this.goneCur = rows.length < lim ? null : last;
      } else {
        this.goneCur = null;
      }
    }

    // Sweep dormant topic_owners only after ring, timers and subs have finished so empty-topic checks see their cleanups.
    if (this.ownerCur !== null && this.ringCur === null && this.timerCur === null && this.subCur === null && room() > 0) {
      const rows = this.q('SELECT topic, at FROM topic_owners WHERE topic > ? ORDER BY topic ASC LIMIT ?', this.ownerCur, limit);
      if (rows.length) {
        let lastTopic = this.ownerCur;
        let stoppedEarly = false;
        for (const r of rows) {
          const t = String(r.topic);
          if ((r.at as number) < dormantCutoff) {
            if (room() <= 0) { stoppedEarly = true; break; }
            const hasActive = this.q('SELECT 1 FROM topics WHERE topic = ? LIMIT 1', t).length > 0
              || this.q('SELECT 1 FROM ring WHERE topic = ? LIMIT 1', t).length > 0
              || this.q('SELECT 1 FROM timers WHERE topic = ? LIMIT 1', t).length > 0;
            if (!hasActive) this.w('DELETE FROM topic_owners WHERE topic = ?', t);
          }
          lastTopic = t;
        }
        this.ownerCur = !stoppedEarly && rows.length < limit ? null : lastTopic;
      } else {
        this.ownerCur = null;
      }
    }

    if (!this.sweepDue() && this.sql.databaseSize < PRESSURE_BYTES) this.diskFull = false;
    this.sweepWrites += this.used - before;
    this.save('force');
    return this.sweepDue() && room() >= minBatch;
  }

  private onFull(e: unknown): boolean {
    if (!String(e).includes('SQLITE_FULL')) return false;
    this.diskFull = true;
    this.markHit('sqlite_full');
    if (this.linkCur === null) this.linkCur = '';
    if (this.timerCur === null) this.timerCur = '';
    if (this.ringCur === null) this.ringCur = '';
    if (this.subCur === null) this.subCur = '';
    if (this.ownerCur === null) this.ownerCur = '';
    if (this.goneCur === null) this.goneCur = '';
    this.ctx.waitUntil(this.ensureAlarm(Date.now() + 1000, false).catch(() => {}));
    return true;
  }

  private onQuota(e: unknown): boolean {
    if (!isFreeQuotaError(e)) return false;
    this.cfQuota = true;
    this.used = Math.max(this.used, this.hardRows());
    this.saved = Math.max(this.saved, this.hardRows());
    this.savedReads = Math.max(this.savedReads, this.readRows());
    // Pin reads only on rows-read quota so an already-running object can still serve read-only push delivery after a rows-written hit.
    if (/rows read/i.test(String(e))) this.reads = Math.max(this.reads, this.readRows());
    this.clearFlushTimer();
    this.markHit('cf_quota');
    return true;
  }

  private scheduleFlush(kind: 'write' | 'read'): void {
    if (this.flushKind === kind || (this.flushKind === 'write' && kind === 'read')) return;
    this.clearFlushTimer();
    this.flushKind = kind;
    this.flushTimer = setTimeout(() => { this.flushTimer = null; this.flushKind = null; this.save('timer'); }, kind === 'write' ? FLUSH_DELAY : READ_FLUSH_DELAY);
  }

  private markHit(k: string): false {
    if (this.firstHit[k] === undefined) {
      this.firstHit[k] = Date.now();
      this.dirtyMeta = true;
      console.log(JSON.stringify({ ev: 'budget_hit', tier: k, used: this.used, reads: this.reads, bytes: this.sql.databaseSize }));
      if (this.saved < this.hardRows()) this.scheduleFlush('write');
    }
    return false;
  }

  private rotatePushWins(): void {
    const tw = Math.floor(Date.now() / TIMER_WIN_MS);
    if (tw !== this.timerPushWin) { this.timerPushWin = tw; this.timerPushes.clear(); }
    const pw = Math.floor(Date.now() / PUB_WIN_MS);
    if (pw !== this.pubPushWin) { this.pubPushWin = pw; this.pubPushes.clear(); }
  }

  /** Persists only heavy entries (>= min, top max) so caps survive DO eviction without bloating budget.meta. */
  private topEntries(map: Map<string, number>, min = PUSH_PERSIST_MIN, max = PUSH_PERSIST_MAX): Record<string, number> | undefined {
    const heavy = [...map].filter(([, n]) => n >= min);
    if (!heavy.length) return undefined;
    if (heavy.length > max) heavy.sort((a, b) => b[1] - a[1]);
    return Object.fromEntries(heavy.slice(0, max));
  }

  private encodeMeta(): string {
    this.rotatePushWins();
    const hasK = this.keyReads.size > 0, hasW = this.ipWrites.size > 0, hasW48 = this.ip48Writes.size > 0;
    const ta = this.topEntries(this.topicIpAuthors, TOPIC_IP_PERSIST_MIN, TOPIC_IP_PERSIST_MAX);
    const tp = this.topEntries(this.timerPushes), pp = this.topEntries(this.pubPushes);
    const hasC = this.counts.s + this.counts.p + this.counts.r + this.counts.l + this.counts.a + this.counts.g > 0;
    const hasQ = this.reqs.pub + this.reqs.park + this.reqs.unp + this.reqs.reg + this.reqs.mail + this.reqs.link + this.reqs.drop + this.reqs.fgt + this.reqs.alm > 0;
    const hasH = Object.keys(this.firstHit).length > 0;
    return hasK || hasW || hasW48 || ta || tp || pp || hasC || hasQ || hasH
      ? JSON.stringify({
        ...(hasK ? { k: Object.fromEntries(this.keyReads) } : {}),
        ...(hasW ? { w: Object.fromEntries(this.ipWrites) } : {}),
        ...(hasW48 ? { w48: Object.fromEntries(this.ip48Writes) } : {}),
        ...(ta ? { ta } : {}),
        ...(tp ? { tw: this.timerPushWin, tp } : {}),
        ...(pp ? { pw: this.pubPushWin, pp } : {}),
        ...(hasC ? { c: this.counts } : {}),
        ...(hasQ ? { q: this.reqs } : {}),
        ...(hasH ? { h: this.firstHit } : {}),
      })
      : '';
  }

  // Space-Saving eviction: when full, inherit minN so throwaway floods cannot disable daily per-IP/per-key capping.
  // Safe only where maxSize * cap >> daily total budget (ipWrites: 1M >> 85k; ip48Writes: 768k >> 85k; keyReads: 12.8M >> 3M).
  private chargeCount(map: Map<string, number>, key: string, delta: number, maxSize: number): void {
    if (delta <= 0) return;
    const prev = map.get(key);
    if (prev !== undefined) { map.set(key, prev + delta); return; }
    let inherit = 0;
    if (map.size >= maxSize) {
      let minK = '', minN = Infinity;
      for (const [k, n] of map) if (n < minN) { minK = k; minN = n; }
      map.delete(minK);
      inherit = minN;
    }
    map.set(key, inherit + delta);
  }

  // Plain per-window map bounded in memory by dropping the lowest-count entry WITHOUT inheriting minN (inheriting minN
  // on small caps like 30/60 would let an attacker drive all slots to the cap and suppress every other topic).
  private chargePushWin(map: Map<string, number>, topic: string): void {
    const prev = map.get(topic);
    if (prev !== undefined) { map.set(topic, prev + 1); return; }
    if (map.size >= PUSH_WIN_MAX) {
      let minK = '', minN = Infinity;
      for (const [k, n] of map) if (n < minN) { minK = k; minN = n; }
      map.delete(minK);
    }
    map.set(topic, 1);
  }

  private ipOver(ipTag?: string, ip48Tag?: string): boolean {
    if (ipTag && (this.ipWrites.get(ipTag) ?? 0) >= this.ipWriteRows()) {
      this.markHit('ip_write');
      return true;
    }
    if (ip48Tag && (this.ip48Writes.get(ip48Tag) ?? 0) >= this.ip48WriteRows()) {
      this.markHit('ip48_write');
      return true;
    }
    return false;
  }

  private chargeIp(delta: number, ipTag?: string, ip48Tag?: string): void {
    if (delta <= 0) return;
    if (ipTag) this.chargeCount(this.ipWrites, ipTag, delta, IP_CACHE_MAX);
    if (ip48Tag) this.chargeCount(this.ip48Writes, ip48Tag, delta, IP48_CACHE_MAX);
  }

  private mayRead(tier: 'mail' | 'write' | 'push' = 'write'): boolean {
    this.rollover();
    const cap = tier === 'mail' ? this.mailReads() : tier === 'write' ? this.writeReads() : this.readRows();
    return this.reads < cap || this.markHit(`read_${tier}`);
  }

  private may(kind: 'store' | 'link' | 'reg' | 'park' | 'all' | 'hard'): boolean {
    this.rollover();
    if (this.reads >= this.readRows()) return this.markHit('read_push');
    if (this.used >= this.hardRows()) return this.markHit('hard');
    if (kind === 'hard') return true;
    if (this.reads >= this.writeReads()) return this.markHit('read_write');
    if (this.used >= this.allRows()) return this.markHit('rows');
    if (kind === 'all') return true;
    const size = this.sql.databaseSize;
    if (kind === 'link') return this.used >= this.linkStop() ? this.markHit('link') : (this.diskFull || size >= STORE_BYTES) ? this.markHit('size_store') : true;
    if (kind === 'park') return this.used >= this.parkStop() ? this.markHit('park') : (this.diskFull || size >= ALL_BYTES) ? this.markHit('size_all') : true;
    if (kind === 'store') return this.used >= this.storeStop() ? this.markHit('store') : (this.diskFull || size >= STORE_BYTES) ? this.markHit('size_store') : true;
    return (this.diskFull || size >= ALL_BYTES) ? this.markHit('size_all') : true;
  }

  private clearFlushTimer() {
    if (this.flushTimer !== null) { clearTimeout(this.flushTimer); this.flushTimer = null; this.flushKind = null; }
  }

  // Pending setTimeout blocks hibernation; compatibility_date >= 2026-10-01 also prevents idle eviction for 15 min so the 5 min read flush fires (<=288 rows/day).
  private save(mode: 'auto' | 'timer' | 'force' = 'auto') {
    if (mode !== 'force') {
      const readTier = (this.reads >= this.mailReads() && this.savedReads < this.mailReads())
        || (this.reads >= this.writeReads() && this.savedReads < this.writeReads())
        || (this.reads >= this.readRows() && this.savedReads < this.readRows());
      if (this.saved >= this.hardRows()) {
        if (this.savedReads >= this.readRows()) { this.clearFlushTimer(); return; }
        if (!readTier && !(mode === 'timer' && this.reads > this.savedReads)) {
          if (this.reads > this.savedReads) this.scheduleFlush('read');
          return;
        }
      } else if (mode === 'timer') {
        if (this.used === this.saved && this.reads === this.savedReads && !this.dirtyMeta) return;
      } else {
        const writeTier = (this.used >= this.linkStop() && this.saved < this.linkStop())
          || (this.used >= this.parkStop() && this.saved < this.parkStop())
          || (this.used >= this.storeStop() && this.saved < this.storeStop())
          || (this.used >= this.allRows() && this.saved < this.allRows());
        const due = readTier
          || writeTier
          || this.used >= this.hardRows()
          || this.used - this.saved >= this.flushWrites()
          || this.reads - this.savedReads >= this.flushReads();
        if (!due) {
          if (this.used > this.saved || this.dirtyMeta) this.scheduleFlush('write');
          else if (this.reads > this.savedReads) this.scheduleFlush('read');
          return;
        }
      }
    }
    this.clearFlushTimer();
    const prevUsed = this.used, prevSaved = this.saved, prevSavedReads = this.savedReads, prevDirty = this.dirtyMeta;
    this.used += 1;
    this.saved = this.used;
    this.savedReads = this.reads;
    this.dirtyMeta = false;
    try {
      this.sql.exec(
        'INSERT INTO budget(k, day, used, sweep_writes, reads, last_at, sweep_day, ring_cur, link_cur, timer_cur, sub_cur, owner_cur, gone_cur, timer_at, timer_topic, timer_seq, meta) VALUES (0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(k) DO UPDATE SET day = excluded.day, used = excluded.used, sweep_writes = excluded.sweep_writes, reads = excluded.reads, last_at = excluded.last_at, sweep_day = excluded.sweep_day, ring_cur = excluded.ring_cur, link_cur = excluded.link_cur, timer_cur = excluded.timer_cur, sub_cur = excluded.sub_cur, owner_cur = excluded.owner_cur, gone_cur = excluded.gone_cur, timer_at = excluded.timer_at, timer_topic = excluded.timer_topic, timer_seq = excluded.timer_seq, meta = excluded.meta',
        this.day, this.used, this.sweepWrites, this.reads, this.lastAt, this.sweepDay, this.ringCur, this.linkCur, this.timerCur, this.subCur, this.ownerCur, this.goneCur, this.timerAt, this.timerTopic, this.timerSeq, this.encodeMeta(),
      );
    } catch (e) {
      this.used = prevUsed; this.saved = prevSaved; this.savedReads = prevSavedReads; this.dirtyMeta = prevDirty;
      if (!this.onQuota(e)) {
        this.onFull(e);
        console.error('budget save failed', e);
      }
    }
  }

  private subs(topic: string): Sub[] {
    return this.q('SELECT s.ep_id, s.endpoint, s.p256dh, s.auth, s.origin, s.at FROM topics t JOIN subs s ON s.ep_id = t.ep_id WHERE t.topic = ?', topic)
      .map(r => ({ id: String(r.ep_id), endpoint: String(r.endpoint), p256dh: String(r.p256dh), auth: String(r.auth), origin: String(r.origin), at: r.at as number }));
  }

  private detachTopic(topic: string, id: string): void {
    this.w('DELETE FROM topics WHERE topic = ? AND ep_id = ?', topic, id);
    const cur = this.q('SELECT topics FROM subs WHERE ep_id = ?', id)[0];
    if (!cur) return;
    const rest = String(cur.topics).split(',').filter(t => t && t !== topic);
    if (!rest.length) this.w('DELETE FROM subs WHERE ep_id = ?', id);
    else this.w('UPDATE subs SET topics = ? WHERE ep_id = ?', rest.join(','), id);
  }

  // Keeps/registers non-conflicting topics before returning 403 `conflicts` so one squatted link topic cannot break
  // the player's own topic while still triggering client rotation. Every `topics` row always has a `topic_owners` row.
  register(s: Sub | null, topics: string[], readKey: string, ipTag?: string, ip48Tag?: string): { status: 'ok' | 'budget' | 'ip_limit' | 'gone' } | { status: 'forbidden'; conflicts: string[] } {
    this.countReq('reg');
    if (!this.mayRead('write')) return { status: 'budget' };
    const now = Date.now();
    if (s) {
      const dead = this.q('SELECT at FROM gone WHERE ep_id = ?', s.id)[0];
      if (dead && typeof dead.at === 'number' && now - dead.at < GONE_KEEP) {
        this.save();
        return { status: 'gone' };
      }
    }
    const want = [...new Set(topics)].sort();
    const allowed: string[] = [];
    const toBind: string[] = [];
    const toTouchOwners: string[] = [];
    const conflicts: string[] = [];
    for (const t of want) {
      const row = this.q('SELECT read_key, at FROM topic_owners WHERE topic = ?', t)[0];
      if (row) {
        if (row.read_key !== readKey) conflicts.push(t);
        else {
          allowed.push(t);
          if (typeof row.at === 'number' && now - row.at > TOUCH_INTERVAL) toTouchOwners.push(t);
        }
      } else {
        allowed.push(t);
        toBind.push(t);
      }
    }
    if (!allowed.length) { this.save(); return { status: 'forbidden', conflicts }; }

    let subChanged = false, refreshAt = false;
    let had: string[] = [];
    if (s) {
      const cur = this.q('SELECT endpoint, p256dh, auth, origin, topics, at FROM subs WHERE ep_id = ?', s.id)[0];
      had = cur ? String(cur.topics).split(',').filter(Boolean) : [];
      subChanged = !(cur && cur.endpoint === s.endpoint && cur.p256dh === s.p256dh && cur.auth === s.auth && cur.origin === s.origin && had.join(',') === allowed.join(','));
      if (!subChanged && cur && typeof cur.at === 'number') refreshAt = now - cur.at > TOUCH_INTERVAL;
    }
    if (!subChanged && !toBind.length) {
      // Weekly LRU/retention touch is best-effort: never fail an intact unchanged renewal with 429/503.
      if (((refreshAt && s) || toTouchOwners.length) && !this.ipOver(ipTag, ip48Tag) && this.may('reg')) {
        const before = this.used;
        try {
          this.ctx.storage.transactionSync(() => {
            if (refreshAt && s) this.w('UPDATE subs SET at = ? WHERE ep_id = ?', now, s.id);
            for (const t of toTouchOwners) this.w('UPDATE topic_owners SET at = ? WHERE topic = ?', now, t);
          });
          const d = this.used - before;
          this.counts.r += d;
          this.chargeIp(d, ipTag, ip48Tag);
        } catch (e) {
          if (!this.onQuota(e) && !this.onFull(e)) throw e;
        }
      }
      this.save();
      return conflicts.length ? { status: 'forbidden', conflicts } : { status: 'ok' };
    }
    if (this.ipOver(ipTag, ip48Tag)) { this.save(); return { status: 'ip_limit' }; }
    if (!this.may('reg')) return { status: 'budget' };
    const before = this.used;
    try {
      this.ctx.storage.transactionSync(() => {
        for (const t of toBind) this.w('INSERT INTO topic_owners VALUES (?, ?, ?)', t, readKey, now);
        for (const t of toTouchOwners) this.w('UPDATE topic_owners SET at = ? WHERE topic = ?', now, t);
        if (s && subChanged) {
          this.w('INSERT INTO subs VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(ep_id) DO UPDATE SET endpoint = excluded.endpoint, p256dh = excluded.p256dh, auth = excluded.auth, origin = excluded.origin, topics = excluded.topics, at = excluded.at',
            s.id, s.endpoint, s.p256dh, s.auth, s.origin, allowed.join(','), now);
          for (const t of had) if (!allowed.includes(t)) this.w('DELETE FROM topics WHERE topic = ? AND ep_id = ?', t, s.id);
          for (const t of allowed) {
            if (had.includes(t)) continue;
            const others = this.q('SELECT t.ep_id FROM topics t JOIN subs s ON s.ep_id = t.ep_id WHERE t.topic = ? ORDER BY s.at ASC, t.ep_id ASC', t);
            for (let i = 0; i <= others.length - TOPIC_ENDPOINTS; i++) this.detachTopic(t, String(others[i].ep_id));
            this.w('INSERT OR REPLACE INTO topics VALUES (?, ?)', t, s.id);
          }
        }
        const d = this.used - before;
        this.counts.r += d;
        this.chargeIp(d, ipTag, ip48Tag);
        this.save();
      });
    } catch (e) {
      if (this.onQuota(e) || this.onFull(e)) return { status: 'budget' };
      throw e;
    }
    return conflicts.length ? { status: 'forbidden', conflicts } : { status: 'ok' };
  }

  drop(epIds: string[], ipTag?: string, ip48Tag?: string, recordGone = false): boolean {
    this.countReq('drop');
    return this.dropInner(epIds, ipTag, ip48Tag, recordGone);
  }

  private dropInner(epIds: string[], ipTag?: string, ip48Tag?: string, recordGone = false): boolean {
    if (!epIds.length) return true;
    if (!this.may('all')) return false;
    const before = this.used;
    const now = Date.now();
    try {
      this.ctx.storage.transactionSync(() => {
        for (const id of epIds) {
          if (this.used >= this.allRows()) break;
          const cur = this.q('SELECT topics FROM subs WHERE ep_id = ?', id)[0];
          if (!cur) continue;
          for (const t of String(cur.topics).split(',').filter(Boolean)) this.w('DELETE FROM topics WHERE topic = ? AND ep_id = ?', t, id);
          this.w('DELETE FROM subs WHERE ep_id = ?', id);
          if (recordGone && this.used < this.allRows()) {
            this.w('INSERT OR REPLACE INTO gone VALUES (?, ?)', id, now);
            this.counts.g++;
          }
        }
        this.chargeIp(this.used - before, ipTag, ip48Tag);
        this.save();
      });
    } catch (e) {
      if (this.onQuota(e) || this.onFull(e)) return false;
      throw e;
    }
    return true;
  }

  private async authFor(aud: string): Promise<string> {
    const v = await vapid(this.env.VAPID_KEY, this.env.VAPID_SUBJECT);
    const keyId = `${v.pub}|${v.subject}`;
    const now = Math.floor(Date.now() / 1000);
    let c = this.jwtCache.get(aud);
    const cacheJwt = (entry: { pub: string; token: string; exp: number }) => {
      if (!this.jwtCache.has(aud) && this.jwtCache.size >= 64) {
        for (const [k, e] of this.jwtCache) if (e.exp <= now) this.jwtCache.delete(k);
        if (this.jwtCache.size >= 64) this.jwtCache.delete(this.jwtCache.keys().next().value!);
      }
      this.jwtCache.set(aud, entry);
    };
    if (!c) {
      const row = this.q('SELECT pub, token, exp FROM vapid_jwt WHERE aud = ?', aud)[0];
      if (row) cacheJwt(c = { pub: String(row.pub), token: String(row.token), exp: row.exp as number });
    }
    if (c && c.pub === keyId && c.exp - 3600 >= now) return `vapid t=${c.token}, k=${v.pub}`;
    let s = this.jwtSigning.get(aud);
    if (!s) {
      const exp = now + 12 * 3600;
      s = signJwt(v, aud, exp).then(token => {
        cacheJwt({ pub: keyId, token, exp });
        if (this.used < this.hardRows()) {
          try { this.w('INSERT OR REPLACE INTO vapid_jwt VALUES (?, ?, ?, ?)', aud, keyId, token, exp); this.save(); }
          catch (e) { if (!this.onQuota(e)) console.error('jwt save failed', e); }
        }
        return token;
      }).finally(() => { this.jwtSigning.delete(aud); });
      this.jwtSigning.set(aud, s);
    }
    return `vapid t=${await s}, k=${v.pub}`;
  }

  // Returns subs + cached VAPID auth so Worker pushes via ctx.waitUntil without holding the DO open.
  async publish(topic: string, body: string, evId: string, ev: Stored | null, ipTag?: string, ip48Tag?: string): Promise<PublishResult | null> {
    this.countReq('pub');
    if (!this.mayRead('push')) return null;
    const r = ev ? this.store(topic, body, ev, ipTag, ip48Tag) : 'no';
    if (!this.mayRead('push')) return null;
    const subs = this.subs(topic);
    // At most one push per event per Apple push endpoint: skip on stored dup OR recent in-memory delivery (covers STORE_STOP / full ring).
    const now = Date.now();
    const dedupKey = `${topic}:${evId}`;
    const skipApple = r === 'dup' || (this.appleSeen.get(dedupKey) ?? 0) > now;
    let deliverSubs = skipApple ? subs.filter(s => !apple(s.endpoint, this.devPush())) : subs;
    if (deliverSubs.length) {
      this.rotatePushWins();
      const used = this.pubPushes.get(topic) ?? 0;
      if (used >= TOPIC_PUB_PUSHES) {
        this.markHit('topic_pub_push');
        deliverSubs = [];
      } else {
        this.chargePushWin(this.pubPushes, topic);
        if (used + 1 >= PUSH_PERSIST_MIN) this.dirtyMeta = true;
      }
    }
    if (!skipApple && deliverSubs.some(s => apple(s.endpoint, this.devPush()))) {
      if (this.appleSeen.size >= PUSH_WIN_MAX) {
        for (const [k, exp] of this.appleSeen) if (exp <= now) this.appleSeen.delete(k);
        if (this.appleSeen.size >= PUSH_WIN_MAX) this.appleSeen.delete(this.appleSeen.keys().next().value!);
      }
      this.appleSeen.set(dedupKey, now + APPLE_DEDUP_MS);
    }
    this.save();
    const authorization: Record<string, string> = {};
    for (const aud of new Set(deliverSubs.map(s => new URL(s.endpoint).origin))) {
      try { authorization[aud] = await this.authFor(aud); }
      catch (e) { console.error('jwt sign failed', aud, e); }
    }
    return { stored: r !== 'no', subs: deliverSubs, authorization };
  }

  private store(topic: string, body: string, ev: Stored, ipTag?: string, ip48Tag?: string): 'stored' | 'dup' | 'no' {
    const ring = this.q('SELECT slot, id, created, at FROM ring WHERE topic = ? AND author = ?', topic, ev.author);
    if (ring.some(r => r.id === ev.id)) return 'dup';
    if (this.ipOver(ipTag, ip48Tag)) return 'no';
    if (!this.may('store')) return 'no';
    let slot: number | undefined;
    if (ring.length < SLOTS) slot = [0, 1, 2].find(i => !ring.some(r => r.slot === i));
    else {
      const oldest = ring.reduce((a, b) => {
        const dc = (a.created as number) - (b.created as number);
        if (dc !== 0) return dc < 0 ? a : b;
        const da = (a.at as number) - (b.at as number);
        if (da !== 0) return da < 0 ? a : b;
        return (a.slot as number) < (b.slot as number) ? a : b;
      });
      if ((oldest.created as number) <= ev.created) slot = oldest.slot as number;
    }
    if (slot === undefined) return 'no';
    let evictAuthor: string | null = null;
    const taKey = !ring.length && ipTag ? `${topic}:${ipTag}` : '';
    if (!ring.length) {
      if (taKey && (this.topicIpAuthors.get(taKey) ?? 0) >= TOPIC_IP_NEW_AUTHORS) {
        this.markHit('topic_ip_authors');
        return 'no';
      }
      const blockedUntil = this.fullRing.get(topic);
      if (blockedUntil !== undefined) {
        if (Date.now() < blockedUntil) return 'no';
        this.fullRing.delete(topic);
      }
      const authors = this.q('SELECT author, max(at) AS at FROM ring WHERE topic = ? GROUP BY author ORDER BY 2 ASC', topic);
      if (authors.length >= RINGS) {
        // Never let a flood of fresh keys evict an active opponent's recent game (RING_PROTECT = 7 days).
        const expires = (authors[0].at as number) + RING_PROTECT;
        if (Date.now() < expires) { this.rememberFull(this.fullRing, topic, expires); return 'no'; }
        evictAuthor = String(authors[0].author);
      }
    }
    const before = this.used;
    try {
      this.ctx.storage.transactionSync(() => {
        if (evictAuthor !== null) this.w('DELETE FROM ring WHERE topic = ? AND author = ?', topic, evictAuthor);
        this.w('INSERT INTO ring VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET id = excluded.id, created = excluded.created, at = excluded.at, ev = excluded.ev',
          topic, ev.author, slot, ev.id, ev.created, this.tick(), body);
        const d = this.used - before;
        this.counts.s += d;
        this.chargeIp(d, ipTag, ip48Tag);
        if (taKey) {
          this.chargePushWin(this.topicIpAuthors, taKey);
          if ((this.topicIpAuthors.get(taKey) ?? 0) >= TOPIC_IP_PERSIST_MIN) this.dirtyMeta = true;
        }
        this.save();
      });
      return 'stored';
    } catch (e) {
      // Never let a SQLite write/storage failure stop push delivery on an already-running object.
      if (this.onQuota(e)) return 'no';
      this.onFull(e);
      console.error('store failed', e);
      return 'no';
    }
  }

  mail(topics: string[], readKey: string, since: number): { status: 'ok'; now: number; events: string[]; more?: true } | { status: 'forbidden' | 'budget' | 'key_limit' } {
    this.countReq('mail');
    if (!this.mayRead('mail')) return { status: 'budget' };
    const rk = readKey.slice(0, 16);
    const keyUsed = this.keyReads.get(rk) ?? 0;
    if (keyUsed >= this.keyMailReads()) {
      this.markHit('key_mail');
      return { status: 'key_limit' };
    }
    const readsBefore = this.reads;
    for (const t of topics) {
      const row = this.q('SELECT read_key FROM topic_owners WHERE topic = ?', t)[0];
      if (!row || row.read_key !== readKey) {
        this.chargeCount(this.keyReads, rk, this.reads - readsBefore, KEY_CACHE_MAX);
        this.save();
        return { status: 'forbidden' };
      }
    }
    type Row = { ev: string; created: number; at: number };
    const all: Row[] = [];
    const floor = Math.max(since, Date.now() - KEEP);
    for (const t of topics) {
      for (const r of this.q('SELECT ev, created, at FROM ring WHERE topic = ? AND at > ?', t, floor)) {
        all.push({ ev: String(r.ev), created: r.created as number, at: r.at as number });
      }
    }
    this.chargeCount(this.keyReads, rk, this.reads - readsBefore, KEY_CACHE_MAX);
    all.sort((a, b) => a.at - b.at);
    const truncated = all.length > MAIL_LIMIT;
    const collected = truncated ? all.slice(0, MAIL_LIMIT) : all;
    let now: number;
    if (truncated) {
      // app/src/sync.ts reads again from `now - 1000`, so `+ 1000` lands it directly after the last row returned
      // without stalling if >= MAIL_LIMIT rows were stored within one second.
      now = collected[collected.length - 1].at + 1000;
    } else {
      now = Math.max(Date.now(), this.lastAt);
      this.lastAt = now;
    }
    collected.sort((a, b) => a.created - b.created || a.at - b.at);
    this.save();
    return truncated ? { status: 'ok', now, events: collected.map(r => r.ev), more: true } : { status: 'ok', now, events: collected.map(r => r.ev) };
  }

  async park(topic: string, seq: string, at: number, body: string, ipTag?: string, ip48Tag?: string): Promise<'ok' | 'full' | 'budget' | 'ip_limit'> {
    this.countReq('park');
    if (!this.mayRead('write')) return 'budget';
    const targetAt = Math.max(at, this.timerAt + 1);
    const cur = this.q('SELECT at, body FROM timers WHERE topic = ? AND seq = ?', topic, seq)[0];
    if (cur) {
      const curAt = cur.at as number;
      const unfired = curAt > this.timerAt || (curAt === this.timerAt && (topic > this.timerTopic || (topic === this.timerTopic && seq > this.timerSeq)));
      if (unfired && String(cur.body) === body && Math.abs(curAt - targetAt) < PARK_SLACK) {
        await this.ensureAlarm(curAt);
        this.save();
        return 'ok';
      }
    }
    if (this.ipOver(ipTag, ip48Tag)) { this.save(); return 'ip_limit'; }
    if (!this.may('park')) return 'budget';
    const before = this.used;
    let evictSeq: string | null = null;
    if (!cur) {
      const cachedMax = this.fullTimers.get(topic);
      if (cachedMax !== undefined && targetAt >= cachedMax) { this.save(); return 'full'; }
      const n = this.q('SELECT count(*) AS n FROM timers WHERE topic = ?', topic)[0]?.n as number;
      if (n >= MAX_TIMERS) {
        const fired = this.q('SELECT seq FROM timers WHERE topic = ? AND (at, topic, seq) <= (?, ?, ?) ORDER BY at ASC, seq ASC LIMIT 1', topic, this.timerAt, this.timerTopic, this.timerSeq)[0];
        if (fired) {
          evictSeq = String(fired.seq);
        } else {
          // Evict the unfired timer due furthest out only if this one is due sooner, so long-delay junk timers
          // cannot block upcoming reminders or +2 h backstops, and long-delay floods cannot evict real short timers.
          const furthest = this.q('SELECT seq, at FROM timers WHERE topic = ? ORDER BY at DESC, seq DESC LIMIT 1', topic)[0];
          if (!furthest || targetAt >= (furthest.at as number)) {
            if (furthest) this.rememberFull(this.fullTimers, topic, furthest.at as number);
            this.save();
            return 'full';
          }
          evictSeq = String(furthest.seq);
        }
      }
    }
    try {
      this.ctx.storage.transactionSync(() => {
        if (evictSeq !== null) this.w('DELETE FROM timers WHERE topic = ? AND seq = ?', topic, evictSeq);
        this.w('INSERT INTO timers VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET at = excluded.at, body = excluded.body', topic, seq, targetAt, body);
      });
      this.fullTimers.delete(topic);
    } catch (e) {
      if (this.onQuota(e) || this.onFull(e)) return 'budget';
      throw e;
    }
    const d = this.used - before;
    this.counts.p += d;
    this.chargeIp(d, ipTag, ip48Tag);
    await this.ensureAlarm(targetAt);
    this.save();
    return 'ok';
  }

  /** POST /<topic>/<seq> with body `cancel`: removes a parked timer without pushing (CORS-simple, 1 request, no iOS dup). */
  unpark(topic: string, seq: string, ipTag?: string, ip48Tag?: string): 'ok' | 'budget' | 'ip_limit' {
    this.countReq('unp');
    if (!this.mayRead('write')) return 'budget';
    if (!this.q('SELECT 1 FROM timers WHERE topic = ? AND seq = ?', topic, seq).length) { this.save(); return 'ok'; }
    if (this.ipOver(ipTag, ip48Tag)) { this.save(); return 'ip_limit'; }
    if (!this.may('all')) return 'budget';
    const before = this.used;
    try {
      this.w('DELETE FROM timers WHERE topic = ? AND seq = ?', topic, seq);
      this.fullTimers.delete(topic);
    } catch (e) {
      if (this.onQuota(e) || this.onFull(e)) return 'budget';
      throw e;
    }
    const d = this.used - before;
    this.counts.p += d;
    this.chargeIp(d, ipTag, ip48Tag);
    this.save();
    return 'ok';
  }

  async alarm(): Promise<void> {
    this.nextAlarm = null;
    this.lastAlarm = Date.now();
    let hitCap = false;
    try {
      this.rollover(false);
      this.reqs.alm++;
      if (this.totalReqs() >= this.lim(DO_REQS_ALERT)) this.markHit('do_reqs');
      if (!this.may('hard')) {
        hitCap = true;
      } else {
        const due = this.q(
          'SELECT topic, seq, at, body FROM timers WHERE (at, topic, seq) > (?, ?, ?) AND at <= ? ORDER BY at ASC, topic ASC, seq ASC LIMIT ?',
          this.timerAt, this.timerTopic, this.timerSeq, Date.now() + ALARM_SLACK, ALARM_TIMERS,
        );
        if (due.length === ALARM_TIMERS) hitCap = true;
        const jobs: PushJob[] = [];
        const subCache = new Map<string, Sub[]>();
        let advanced = false;
        for (const t of due) {
          const topic = String(t.topic), seq = String(t.seq), at = t.at as number, body = String(t.body);
          const isBackstop = !SLOT.test(body);
          let allSubs = subCache.get(topic);
          if (!allSubs) { allSubs = this.subs(topic); subCache.set(topic, allSubs); }
          const subs = isBackstop ? allSubs.filter(s => fcm(s.endpoint, this.devPush())) : allSubs;
          if (jobs.length > 0 && jobs.length + subs.length > ALARM_FETCHES) { hitCap = true; break; }
          this.timerAt = at;
          this.timerTopic = topic;
          this.timerSeq = seq;
          this.fullTimers.delete(topic);
          advanced = true;
          if (!subs.length) continue;
          this.rotatePushWins();
          if ((this.timerPushes.get(topic) ?? 0) >= TOPIC_TIMER_PUSHES) {
            this.markHit('topic_timer_push');
            continue;
          }
          this.chargePushWin(this.timerPushes, topic);
          let eventId: string | undefined;
          if (body.startsWith('{')) { try { const id = JSON.parse(body)?.id; if (typeof id === 'string') eventId = id; } catch { /* ignore */ } }
          for (const sub of subs) jobs.push({ sub, topic, body, eventId });
        }
        if (advanced) {
          // Persist the advanced cursor BEFORE pushing (at-most-once; 0 deletes on fire).
          this.counts.a += 1;
          const b = this.used;
          this.save('force');
          if (this.used === b) this.counts.a -= 1;
          if (jobs.length) {
            try {
              const gone = await deliverBatch(
                aud => this.authFor(aud).catch(e => { console.error('jwt sign failed', aud, e); return undefined; }),
                jobs,
                { devPush: this.devPush(), maxFetches: ALARM_FETCHES },
              );
              if (gone.length) this.dropInner(gone, undefined, undefined, true);
            } catch (e) {
              console.error('alarm push failed', e);
            }
          }
        }
      }
    } catch (e) {
      if (!this.onQuota(e)) console.error('alarm failed', e);
    } finally {
      try {
        const moreSweep = this.sweepDue() && this.sweepStep(SWEEP_BATCH);
        this.lastAlarm = Date.now();
        if (this.may('hard')) {
          const next = this.nextTimerAt();
          const fastDrain = hitCap && next !== null && this.used < this.allRows();
          let wake: number | null = next !== null ? (fastDrain ? Math.max(next, this.lastAlarm + 1000) : next) : null;
          const sweepWake = moreSweep ? this.lastAlarm : this.nextSweepAt();
          if (sweepWake !== null) wake = wake === null ? sweepWake : Math.min(wake, sweepWake);
          const idleMidnight = wake === null && this.hasRows();
          if (idleMidnight) wake = (this.day + 1) * DAY + 1000;
          if (wake !== null) await this.ensureAlarm(wake, !fastDrain && !idleMidnight);
        } else if (!this.cfQuota) {
          // Over our internal hard ceiling today (still below Cloudflare's 100k limit): reschedule right after 00:00 UTC so pending timers and sweeps resume tomorrow.
          const nextMidnight = (Math.floor(Date.now() / DAY) + 1) * DAY + 1000;
          await this.ctx.storage.setAlarm(nextMidnight);
          this.nextAlarm = nextMidnight;
        }
      } catch (e) {
        this.nextAlarm = undefined;
        if (this.onQuota(e)) return;
        console.error('alarm reschedule failed', e);
        const fallback = Date.now() + 60_000;
        await this.ctx.storage.setAlarm(fallback).then(() => { this.nextAlarm = fallback; }, () => { this.nextAlarm = undefined; });
      }
    }
  }

  linkPut(tag: string, id: string, exp: number, json: string, ipTag?: string, ip48Tag?: string): 'stored' | 'same' | 'taken' | 'budget' | 'ip_limit' {
    this.countReq('link');
    if (!this.mayRead('write')) return 'budget';
    const existing = this.q('SELECT id FROM links WHERE tag = ? AND exp >= ?', tag, Math.floor(Date.now() / 1000))[0];
    if (existing) { this.save(); return existing.id === id ? 'same' : 'taken'; }
    if (this.ipOver(ipTag, ip48Tag)) { this.save(); return 'ip_limit'; }
    if (!this.may('link')) return 'budget';
    const before = this.used;
    try {
      this.w('INSERT OR REPLACE INTO links VALUES (?, ?, ?, ?)', tag, id, exp, json);
    } catch (e) {
      if (this.onQuota(e) || this.onFull(e)) return 'budget';
      throw e;
    }
    const d = this.used - before;
    this.counts.l += d;
    this.chargeIp(d, ipTag, ip48Tag);
    this.save();
    return 'stored';
  }

  linkGet(tag: string): { status: 'ok'; ev: string | null } | { status: 'budget' } {
    this.countReq('link');
    if (!this.mayRead('mail')) return { status: 'budget' };
    const ev = (this.q('SELECT ev FROM links WHERE tag = ? AND exp >= ?', tag, Math.floor(Date.now() / 1000))[0]?.ev as string | undefined) ?? null;
    this.save();
    return { status: 'ok', ev };
  }

  // Deletes every topic owned by `readKey` and skips unbound topics (idempotent: avoids app/src/selfindex.ts falling back
  // to 17 individual requests on never-registered derived topics); refuses 403 if any topic belongs to another key.
  // Charged to caller IP after the fact (never gated on ipOver) so a real Forget me never fails 429 while register/forget loops still pay.
  forget(topics: string[], readKey: string, ipTag?: string, ip48Tag?: string): { status: 'ok'; deleted: number } | { status: 'forbidden' | 'budget' } {
    this.countReq('fgt');
    if (!this.may('all')) return { status: 'budget' };
    // Pre-check worst-case deletes before count(*) scans so requests near allRows() cannot repeat 5–6k read scans.
    const worstCase = Math.min(this.lim(6_200), topics.length * (RINGS * SLOTS + MAX_TIMERS + TOPIC_ENDPOINTS * 2 + 1) + 2);
    if (this.used + worstCase > this.allRows()) { this.markHit('forget'); this.save(); return { status: 'budget' }; }
    const owned: string[] = [];
    for (const t of topics) {
      const row = this.q('SELECT read_key FROM topic_owners WHERE topic = ?', t)[0];
      if (!row) continue;
      if (row.read_key !== readKey) { this.save(); return { status: 'forbidden' }; }
      owned.push(t);
    }
    if (!owned.length) { this.save(); return { status: 'ok', deleted: 0 }; }
    const ph = owned.map(() => '?').join(',');
    const nRing = (this.q(`SELECT count(*) AS n FROM ring WHERE topic IN (${ph})`, ...owned)[0]?.n as number) ?? 0;
    const nTimers = (this.q(`SELECT count(*) AS n FROM timers WHERE topic IN (${ph})`, ...owned)[0]?.n as number) ?? 0;
    const nTopics = (this.q(`SELECT count(*) AS n FROM topics WHERE topic IN (${ph})`, ...owned)[0]?.n as number) ?? 0;
    // Workerd bills 1 row per DELETE (index deletes aren't billed) + 1 per subs update/delete + budget flush.
    const estWrites = nRing + nTimers + nTopics * 2 + owned.length + 2;
    if (this.used + estWrites > this.allRows()) { this.markHit('forget'); this.save(); return { status: 'budget' }; }

    const dropSet = new Set(owned);
    const before = this.used;
    try {
      this.ctx.storage.transactionSync(() => {
        const affected = new Set<string>();
        for (const t of owned) {
          for (const r of this.q('SELECT ep_id FROM topics WHERE topic = ?', t)) affected.add(String(r.ep_id));
          this.w('DELETE FROM ring WHERE topic = ?', t);
          this.w('DELETE FROM timers WHERE topic = ?', t);
          this.w('DELETE FROM topics WHERE topic = ?', t);
          this.w('DELETE FROM topic_owners WHERE topic = ?', t);
          this.fullRing.delete(t);
          this.fullTimers.delete(t);
        }
        for (const id of affected) {
          const cur = this.q('SELECT topics FROM subs WHERE ep_id = ?', id)[0];
          if (!cur) continue;
          const rest = String(cur.topics).split(',').filter(t => t && !dropSet.has(t));
          if (!rest.length) this.w('DELETE FROM subs WHERE ep_id = ?', id);
          else this.w('UPDATE subs SET topics = ? WHERE ep_id = ?', rest.join(','), id);
        }
        this.chargeIp(this.used - before, ipTag, ip48Tag);
        this.save();
      });
    } catch (e) {
      if (this.onQuota(e) || this.onFull(e)) return { status: 'budget' };
      throw e;
    }
    return { status: 'ok', deleted: owned.length };
  }

  /** NIP-09 kind-5 erasure: deletes the signer's own events (`author`) from an opponent's mailbox ring (<= 3 rows). */
  erase(topic: string, author: string, ids: string[], ipTag?: string, ip48Tag?: string): { status: 'ok'; deleted: number } | { status: 'budget' | 'ip_limit' } {
    this.countReq('fgt');
    if (!this.mayRead('write')) return { status: 'budget' };
    const ring = this.q('SELECT slot, id FROM ring WHERE topic = ? AND author = ?', topic, author);
    const want = new Set(ids);
    const slots = ring.filter(r => want.has(String(r.id))).map(r => r.slot as number);
    if (!slots.length) { this.save(); return { status: 'ok', deleted: 0 }; }
    if (this.ipOver(ipTag, ip48Tag)) { this.save(); return { status: 'ip_limit' }; }
    if (!this.may('all')) return { status: 'budget' };
    const before = this.used;
    try {
      this.ctx.storage.transactionSync(() => {
        for (const slot of slots) this.w('DELETE FROM ring WHERE topic = ? AND author = ? AND slot = ?', topic, author, slot);
        if (slots.length === ring.length) this.fullRing.delete(topic);
        this.chargeIp(this.used - before, ipTag, ip48Tag);
        this.save();
      });
    } catch (e) {
      if (this.onQuota(e) || this.onFull(e)) return { status: 'budget' };
      throw e;
    }
    return { status: 'ok', deleted: slots.length };
  }
}
