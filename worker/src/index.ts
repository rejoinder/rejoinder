// Official Worker (DESIGN §4): ntfy push/timer subset, mailbox reads, short-link records, Forget me.
// Entry rate limits stop floods before any DO call (requests bind first on Workers Free).
import * as RF from '../../crates/referee/js/referee.ts';
import refereeWasm from '../.build/referee.wasm';
import { deliver, devPushOrigin, epId, fits, unb64u, b64u, vapid, pushHost, MAX_ORIGIN, SLOT, type Sub } from './webpush';
import { isFreeQuotaError, type Hub, type Stored } from './hub';
export { Hub } from './hub';

export interface Env {
  HUB: DurableObjectNamespace<Hub>;
  RL_IP: RateLimit; RL_IP48: RateLimit; RL_REG: RateLimit; RL_TOPIC: RateLimit; RL_PUB: RateLimit; RL_KEY: RateLimit;
  VAPID_KEY: string;
  VAPID_SUBJECT: string;
  /** Unbacked-up HMAC secret for daily IP-cap hashing so 30-day DO SQLite exports stay uninvertible. */
  IP_TAG_KEY: string;
  /** Comma-separated origins allowed on /v1/webpush and /v1/forget; first is fallback declarative `navigate`. */
  ORIGINS: string;
  DEV_PUSH?: string;
  BUDGET_SCALE?: string;
}

const KIND = 4242, DELETE_KIND = 5;
const TOPIC = /^[A-Za-z0-9_-]{1,64}$/;
const HEX64 = /^[0-9a-f]{64}$/;
// MAX_DELETE_IDS and MAX_DELETE_JSON match crates/referee/src/game.rs DELETE_IDS = 100 (<= ~7,654 B serialized).
const MAX_EVENT = 2048, MAX_RECORD = 4608, MAX_JSON = 8192, MAX_DELETE_IDS = 100, MAX_DELETE_JSON = 8192;
/** Distinguishes 400 d chain/meta events (mailbox-stored) from 60 d acks/notes (event.rs ttl). */
const MIN_CHAIN_TTL = 100 * 86400;
/** 15 d covers 7 d limit + 7 d bank + 1 d headroom; 3 h bounds 2 KB backstop storage (app parks at +2 h). */
const MAX_DELAY = 15 * 86400, MAX_BACKSTOP_DELAY = 3 * 3600;
const AUTH_SKEW = 300;
const MAX_TOPICS = 16;

let referee: RF.Referee | undefined;
// RF.nostrVerify returns false for bad sig/id/format and rethrows only wasm traps, which bubble to 503 + console.error.
function verify(ev: RF.NostrEvent): boolean {
  referee ??= new (RF.Referee as unknown as new (m: WebAssembly.Module) => RF.Referee)(refereeWasm);
  return RF.nostrVerify(referee, ev);
}

const SECURITY = { 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'", 'X-Content-Type-Options': 'nosniff' };
const EXPOSE = { 'Access-Control-Expose-Headers': 'Retry-After' };
function json(status: number, body: unknown, cors: Record<string, string> = { 'Access-Control-Allow-Origin': '*', ...EXPOSE }, extra: Record<string, string> = {}): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...SECURITY, ...cors, ...extra } });
}
const fail = (status: number, error: string, cors?: Record<string, string>, extra?: Record<string, string>) => json(status, { error }, cors, extra);
const secsToMidnight = () => Math.max(1, Math.ceil(((Math.floor(Date.now() / 864e5) + 1) * 864e5 - Date.now()) / 1000));
const budgetFail = (cors?: Record<string, string>) => fail(503, 'daily budget', cors, { 'Retry-After': String(secsToMidnight()) });
const ipLimitFail = (cors?: Record<string, string>) => fail(429, 'ip daily write limit', cors, { 'Retry-After': String(secsToMidnight()) });
// Per-isolate short-circuits after budget exhaustion: 60 s per tier (capped at UTC midnight) for our own stopping tiers
// (excluding `reg`, where unchanged renewals stay 200 and register.ts already honours Retry-After), and until UTC
// midnight across every DO endpoint if Cloudflare's account-level Free DO quota trips.
type BudgetTier = 'link' | 'park' | 'mail' | 'push';
const budgetUntil: Partial<Record<BudgetTier, number>> = {};
let quotaUntil = 0, quotaLoggedDay = 0;
const isBudgetOut = (tier?: BudgetTier) => quotaUntil > Date.now() || (tier !== undefined && (budgetUntil[tier] ?? 0) > Date.now());
function markBudgetOut(tier: BudgetTier, cors?: Record<string, string>): Response {
  const now = Date.now();
  budgetUntil[tier] = Math.min((Math.floor(now / 864e5) + 1) * 864e5, now + 60_000);
  return budgetFail(cors);
}
function noteQuotaOut(e: unknown) {
  const now = Date.now(), day = Math.floor(now / 864e5);
  quotaUntil = (day + 1) * 864e5;
  if (quotaLoggedDay !== day) {
    quotaLoggedDay = day;
    console.error('do_free_quota', String(e).slice(0, 160));
  }
}

let ipHmac: { src: string; key: Promise<CryptoKey> } | undefined;
async function ipTag(env: Env, ip: string): Promise<string> {
  const secret = env.IP_TAG_KEY;
  if (!secret) throw new Error('missing IP_TAG_KEY');
  if (ipHmac?.src !== secret) {
    const k = crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    k.catch(() => { if (ipHmac?.key === k) ipHmac = undefined; });
    ipHmac = { src: secret, key: k };
  }
  const day = Math.floor(Date.now() / 864e5);
  const sig = await crypto.subtle.sign('HMAC', await ipHmac.key, new TextEncoder().encode(`${day}:${ip}`));
  const b = new Uint8Array(sig, 0, 8);
  let out = '';
  for (let i = 0; i < 8; i++) out += b[i].toString(16).padStart(2, '0');
  return out;
}

let rlErrLogged = false;
async function limited(rl: RateLimit, name: string, key: string): Promise<boolean> {
  let ok: boolean;
  try { ok = (await rl.limit({ key })).success; }
  catch (e) {
    if (!rlErrLogged) { rlErrLogged = true; console.error('rl_error', name, String(e).slice(0, 120)); }
    return false;
  }
  if (ok) return false;
  // Cloudflare's ratelimits binding isn't shown in the dashboard and invocation_logs/traces are off;
  // log limiter name only (no IP/key/topic), bounded by Free's 100k reqs/day.
  console.log(JSON.stringify({ ev: 'rl_429', rl: name }));
  return true;
}

/** IPv4 (including IPv4-mapped IPv6) as-is; native IPv6 bucketed by /64. */
function ipKey(raw: string): string {
  const s = raw.trim().toLowerCase();
  if (!s.includes(':')) return s;
  const v4 = /^(?:::(?:ffff:)?|(?:0{1,4}:){5}ffff:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (v4) return v4[1];
  const parts = s.split('::');
  if (parts.length > 2) return s;
  const left = parts[0] ? parts[0].split(':') : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
  const fill = parts.length === 2 ? Math.max(0, 8 - left.length - right.length) : 0;
  const full = [...left, ...Array<string>(fill).fill('0'), ...right];
  return full.slice(0, 4).map(h => h.padStart(4, '0')).join(':') + '::/64';
}

function ip48Of(ip64: string): string | null {
  if (!ip64.endsWith('::/64')) return null;
  return ip64.split(':').slice(0, 3).join(':') + '::/48';
}

async function readText(req: Request, maxBytes: number): Promise<string | null> {
  const cl = Number(req.headers.get('Content-Length'));
  if (Number.isFinite(cl) && cl > maxBytes) return null;
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) { await reader.cancel(); return null; }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
  return new TextDecoder().decode(buf);
}

function eventObj(raw: unknown, check: boolean, kind = KIND): RF.NostrEvent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const ev = raw as RF.NostrEvent;
  try { RF.encodeEvent(ev); } catch { return null; }
  if (ev.kind !== kind) return null;
  return !check || verify(ev) ? ev : null;
}

function event(text: string, check: boolean, kind = KIND): RF.NostrEvent | null {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return null; }
  return eventObj(raw, check, kind);
}

/** Strips unauthenticated extra properties before storing or pushing. */
const canon = (ev: RF.NostrEvent) => JSON.stringify({ id: ev.id, pubkey: ev.pubkey, created_at: ev.created_at, kind: ev.kind, tags: ev.tags, content: ev.content, sig: ev.sig });

const tag = (ev: RF.NostrEvent, name: string) => ev.tags.find(t => t[0] === name)?.[1];
const freshAuth = (ev: RF.NostrEvent) => Math.abs(ev.created_at - Math.floor(Date.now() / 1000)) <= AUTH_SKEW;
/** Rejects mail/forget auth tokens and short-link records (none carry a 64-hex `p` tag + ciphertext) on publish/backstop. */
const isGameEvent = (ev: RF.NostrEvent) => ev.content.length > 0 && HEX64.test(tag(ev, 'p') ?? '');

function validOrigin(o: string, devPush?: string): boolean {
  if (!o || o.length > MAX_ORIGIN) return false;
  try {
    const u = new URL(o);
    return u.origin === o && (u.protocol === 'https:' || (u.protocol === 'http:' && (!!devPush || u.hostname === 'localhost' || u.hostname === '127.0.0.1')));
  } catch { return false; }
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const parts = url.pathname.split('/').slice(1);
    const origin = req.headers.get('Origin');
    const origins = env.ORIGINS.split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean);
    const restricted = parts.length === 2 && parts[0] === 'v1' && (parts[1] === 'webpush' || parts[1] === 'forget');
    const cors: Record<string, string> = restricted
      ? (origin && origins.includes(origin) ? { 'Access-Control-Allow-Origin': origin, ...EXPOSE, Vary: 'Origin' } : { Vary: 'Origin' })
      : { 'Access-Control-Allow-Origin': '*', ...EXPOSE };

    if (req.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: { ...SECURITY, ...cors, 'Access-Control-Allow-Methods': 'GET, POST, DELETE', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400' },
      });
    }

    try {
      // Only honour DEV_PUSH on local HTTP workerd requests (prod Cloudflare requests arrive over https: with CF-Ray).
      const devPush = url.protocol === 'http:' && !req.headers.get('CF-Ray') ? devPushOrigin(env.DEV_PUSH) : undefined;
      const ip = ipKey(req.headers.get('CF-Connecting-IP') ?? '');
      const ip48 = ip48Of(ip);
      if (await limited(env.RL_IP, 'ip', ip)) return fail(429, 'too many requests', cors, { 'Retry-After': '60' });
      if (ip48 && await limited(env.RL_IP48, 'ip48', ip48)) return fail(429, 'too many requests', cors, { 'Retry-After': '60' });
      const writeIps = async () => ({ ip: await ipTag(env, ip), ip48: ip48 ? await ipTag(env, ip48) : undefined });
      // Pin DO to EU in production (GDPR, DESIGN §1); local workerd does not implement jurisdiction().
      const hub = () => {
        let ns = env.HUB;
        try { ns = env.HUB.jurisdiction('eu'); }
        catch (e) { if (!String(e).includes('not implemented in workerd')) throw e; }
        return ns.get(ns.idFromName('hub'));
      };

      if (url.pathname === '/') {
        if (req.method !== 'GET') return fail(405, 'method', cors);
        return json(200, { vapid: (await vapid(env.VAPID_KEY, env.VAPID_SUBJECT)).pub, worker: true }, cors);
      }

      if (parts[0] === 'v1' && parts[1] === 'webpush' && parts.length === 2) {
        if (origin && !origins.includes(origin)) return fail(403, 'origin', cors);
        if (req.method !== 'POST' && req.method !== 'DELETE') return fail(405, 'method', cors);
        if (await limited(env.RL_REG, 'reg', ip)) return fail(429, 'too many registrations', cors, { 'Retry-After': '60' });
        const raw = await readText(req, MAX_JSON);
        if (raw === null) return fail(413, 'too large', cors);
        // Content-Type is deliberately not enforced on /v1/webpush or /v1/forget so clients may send text/plain to skip
        // CORS preflights (Origin is already checked above). POST /v1/webpush reserves 400 exclusively for `not a push
        // service` (app/src/{keys,register}.ts treat any 400 here as an unsupported push service); other invalid POSTs return 422.
        const bad = req.method === 'POST' ? 422 : 400;
        let b: { endpoint?: unknown; auth?: unknown; p256dh?: unknown; topics?: unknown; readKey?: unknown };
        try { b = JSON.parse(raw); } catch { return fail(bad, 'json', cors); }
        if (!b || typeof b !== 'object' || Array.isArray(b)) return fail(bad, 'json', cors);

        if (req.method === 'DELETE') {
          if (typeof b.endpoint !== 'string' || b.endpoint.length > 1024) return fail(400, 'endpoint', cors);
          try { new URL(b.endpoint); } catch { return fail(400, 'endpoint', cors); }
          if (isBudgetOut()) return budgetFail(cors);
          const w = await writeIps();
          const ok = await hub().drop([await epId(b.endpoint)], w.ip, w.ip48);
          return ok ? json(200, {}, cors) : budgetFail(cors);
        }

        const topics = b.topics;
        if (!Array.isArray(topics) || topics.length < 1 || topics.length > MAX_TOPICS || !topics.every(t => typeof t === 'string' && TOPIC.test(t))) {
          return fail(422, 'topics', cors);
        }
        // Charge 1 RL_REG unit per 4 topics (honest 1–4 topic registrations pay 1 unit; 16-topic floods pay 4×).
        for (let i = 4; i < topics.length; i += 4) {
          if (await limited(env.RL_REG, 'reg', ip)) return fail(429, 'too many registrations', cors, { 'Retry-After': '60' });
        }

        // Mandatory readKey prevents silent unowned-endpoint attachment after Forget me.
        if (typeof b.readKey !== 'string' || !HEX64.test(b.readKey)) return fail(422, 'readKey', cors);
        const readKey = b.readKey;

        let sub: Sub | null = null;
        if (b.endpoint !== undefined) {
          if (typeof b.endpoint !== 'string' || b.endpoint.length > 1024 || !pushHost(b.endpoint, devPush)) {
            if (typeof b.endpoint === 'string') {
              try {
                const u = new URL(b.endpoint);
                const label = (u.origin && u.origin !== 'null' ? u.origin : u.protocol + u.hostname).slice(0, 120);
                if (label) console.log('refused push host', label);
              } catch { /* malformed URL */ }
            }
            return fail(400, 'not a push service', cors);
          }
          if (typeof b.p256dh !== 'string' || typeof b.auth !== 'string') return fail(422, 'keys', cors);
          let p256dh: Uint8Array<ArrayBuffer>, auth: Uint8Array<ArrayBuffer>;
          try { p256dh = unb64u(b.p256dh); auth = unb64u(b.auth); } catch { return fail(422, 'keys', cors); }
          if (p256dh.length !== 65 || p256dh[0] !== 4 || auth.length !== 16) return fail(422, 'keys', cors);
          try { await crypto.subtle.importKey('raw', p256dh, { name: 'ECDH', namedCurve: 'P-256' }, false, []); } catch { return fail(422, 'keys', cors); }
          const from = (origin ?? origins[0] ?? '').replace(/\/+$/, '');
          if (!validOrigin(from, devPush)) return fail(422, 'origin', cors);
          sub = { id: await epId(b.endpoint), endpoint: b.endpoint, p256dh: b64u(p256dh), auth: b64u(auth), origin: from };
        } else if (b.auth !== undefined || b.p256dh !== undefined) {
          return fail(422, 'keys', cors);
        }

        if (isBudgetOut()) return budgetFail(cors);
        const w = await writeIps();
        const r = await hub().register(sub, topics as string[], readKey, w.ip, w.ip48);
        if (r.status === 'ok') return json(200, {}, cors);
        if (r.status === 'gone') return fail(410, 'gone', cors);
        if (r.status === 'forbidden') return json(403, { error: 'topic owned by another key', conflicts: r.conflicts }, cors);
        if (r.status === 'ip_limit') return ipLimitFail(cors);
        return budgetFail(cors);
      }

      if (parts[0] === 'v1' && parts[1] === 'forget' && parts.length === 2) {
        if (origin && !origins.includes(origin)) return fail(403, 'origin', cors);
        if (req.method !== 'POST') return fail(405, 'method', cors);
        if (await limited(env.RL_REG, 'reg', ip)) return fail(429, 'too many requests', cors, { 'Retry-After': '60' });
        const raw = await readText(req, MAX_JSON);
        if (raw === null) return fail(413, 'too large', cors);
        let b: { auth?: unknown };
        try { b = JSON.parse(raw); } catch { return fail(400, 'json', cors); }
        const ev = eventObj(b?.auth, true);
        if (!ev || !freshAuth(ev)) return fail(401, 'auth', cors);
        if (await limited(env.RL_KEY, 'key', ev.pubkey)) return fail(429, 'too many for this key', cors, { 'Retry-After': '60' });
        const rawTopics = ev.tags.filter(t => t[0] === 'forget').flatMap(t => t.slice(1));
        if (rawTopics.length < 1 || rawTopics.length > MAX_TOPICS || !rawTopics.every(t => TOPIC.test(t))) return fail(400, 'topics', cors);
        const uniq = [...new Set(rawTopics)];
        if (isBudgetOut()) return budgetFail(cors);
        const w = await writeIps();
        const r = await hub().forget(uniq, ev.pubkey, w.ip, w.ip48);
        if (r.status === 'ok') return json(200, { deleted: r.deleted }, cors);
        return r.status === 'budget' ? budgetFail(cors) : fail(403, 'forbidden', cors);
      }

      if (parts[0] === 'v1') return fail(404, 'not found', cors);

      if (parts[0] === 'o') {
        if (parts.length !== 2 || !HEX64.test(parts[1])) return fail(404, 'not found', cors);
        const t = parts[1];
        if (req.method === 'GET') {
          if (isBudgetOut('mail')) return budgetFail(cors);
          const r = await hub().linkGet(t);
          if (r.status === 'budget') return markBudgetOut('mail', cors);
          return r.ev ? json(200, r.ev, cors, { 'Cache-Control': 'no-store' }) : fail(404, 'no record', cors, { 'Cache-Control': 'no-store' });
        }
        if (req.method !== 'POST') return fail(405, 'method', cors);
        if (await limited(env.RL_REG, 'reg', ip)) return fail(429, 'too many requests', cors, { 'Retry-After': '60' });
        const text = await readText(req, MAX_RECORD);
        if (text === null) return fail(413, 'too large', cors);
        const ev = event(text, false);
        const exp = Number(ev && tag(ev, 'expiration'));
        const nowS = Date.now() / 1000;
        if (!ev || tag(ev, 'o') !== t || !(Number.isFinite(exp) && exp > nowS && exp <= nowS + 8 * 86400)) return fail(400, 'not a link record', cors);
        if (!verify(ev)) return fail(400, 'signature', cors);
        const clean = canon(ev);
        if (new TextEncoder().encode(clean).length > MAX_RECORD) return fail(413, 'too large', cors);
        if (isBudgetOut('link')) return budgetFail(cors);
        const w = await writeIps();
        const r = await hub().linkPut(t, ev.id, Math.floor(exp), clean, w.ip, w.ip48);
        return r === 'stored' || r === 'same' ? json(200, {}, cors) : r === 'taken' ? fail(409, 'taken', cors) : r === 'ip_limit' ? ipLimitFail(cors) : markBudgetOut('link', cors);
      }

      if (parts.length === 2 && parts[1] === 'mail') {
        if (req.method !== 'GET') return fail(405, 'method', cors);
        let decoded: string;
        try { decoded = decodeURIComponent(parts[0]); } catch { return fail(400, 'topics', cors); }
        const rawTopics = decoded.split(',');
        if (rawTopics.length < 1 || rawTopics.length > MAX_TOPICS || !rawTopics.every(t => TOPIC.test(t))) return fail(400, 'topics', cors);
        const topics = [...new Set(rawTopics)];
        const sinceRaw = url.searchParams.get('since');
        let since = 0;
        if (sinceRaw !== null && sinceRaw !== '') {
          if (!/^\d{1,15}$/.test(sinceRaw)) return fail(400, 'since', cors);
          since = Number(sinceRaw);
        }
        const authParam = url.searchParams.get('auth') ?? '';
        let ev: RF.NostrEvent | null = null;
        if (authParam && authParam.length <= MAX_JSON) {
          let decodedAuth: string | null = null;
          try { decodedAuth = new TextDecoder().decode(unb64u(authParam)); } catch { /* 401 below */ }
          if (decodedAuth !== null) ev = event(decodedAuth, true);
        }
        if (!ev || !freshAuth(ev)) return fail(401, 'auth', cors);
        if (!topics.every(t => ev.tags.some(x => x[0] === 'mail' && x.slice(1).includes(t)))) return fail(403, 'topic not authorized', cors);
        if (await limited(env.RL_KEY, 'key', ev.pubkey)) return fail(429, 'too many for this key', cors, { 'Retry-After': '60' });
        if (isBudgetOut('mail')) return budgetFail(cors);
        const res = await hub().mail(topics, ev.pubkey, since);
        if (res.status === 'ok') return json(200, res.more ? { now: res.now, events: res.events, more: true } : { now: res.now, events: res.events }, cors, { 'Cache-Control': 'no-store' });
        if (res.status === 'key_limit') return fail(429, 'key daily read limit', cors, { 'Cache-Control': 'no-store', 'Retry-After': String(secsToMidnight()) });
        return res.status === 'budget' ? markBudgetOut('mail', cors) : fail(403, 'forbidden', cors, { 'Cache-Control': 'no-store' });
      }

      const topic = parts[0];
      if (!TOPIC.test(topic ?? '') || parts.length > 2 || (parts.length === 2 && !TOPIC.test(parts[1]))) return fail(404, 'not found', cors);
      if (req.method !== 'POST') return fail(405, 'method', cors);
      const body = await readText(req, parts.length === 1 ? MAX_DELETE_JSON : MAX_EVENT);
      if (body === null) return fail(413, 'too large', cors);

      // Charge per-topic/per-seq limits only AFTER validating body & signature so malformed traffic cannot exhaust a victim's topic.
      if (parts.length === 2) {
        const seq = parts[1];
        const seqKey = `${topic}:${seq}`;
        // CORS-simple timer cancel (text/plain POST body `cancel`): 1 request instead of DELETE + OPTIONS preflight.
        if (body === 'cancel') {
          if (await limited(env.RL_TOPIC, 'topic', seqKey)) return fail(429, 'too many for this timer', cors, { 'Retry-After': '10' });
          if (isBudgetOut()) return budgetFail(cors);
          const w = await writeIps();
          const r = await hub().unpark(topic, seq, w.ip, w.ip48);
          return r === 'ok' ? json(200, {}, cors) : r === 'ip_limit' ? ipLimitFail(cors) : budgetFail(cors);
        }
        const d = /^(\d{1,8})s?$/.exec(url.searchParams.get('delay') ?? '');
        const isSlot = SLOT.test(body);
        const maxDelay = isSlot ? MAX_DELAY : MAX_BACKSTOP_DELAY;
        if (!d || +d[1] < 1 || +d[1] > maxDelay) return fail(400, 'delay', cors);
        let ev: RF.NostrEvent | null = null;
        let payloadBody = body;
        if (!isSlot) {
          ev = event(body, true);
          if (!ev || !isGameEvent(ev)) return fail(400, 'body', cors);
          payloadBody = canon(ev);
        }
        if (!fits(topic, payloadBody)) return fail(413, 'too large', cors);
        if (ev) {
          if (await limited(env.RL_KEY, 'key', ev.pubkey)) return fail(429, 'too many for this key', cors, { 'Retry-After': '60' });
          if (await limited(env.RL_PUB, 'pub', topic)) return fail(429, 'too many for this topic', cors, { 'Retry-After': '60' });
        }
        if (await limited(env.RL_TOPIC, 'topic', seqKey)) return fail(429, 'too many for this timer', cors, { 'Retry-After': '10' });
        if (isBudgetOut('park')) return budgetFail(cors);
        const w = await writeIps();
        const r = await hub().park(topic, seq, Date.now() + +d[1] * 1000, payloadBody, w.ip, w.ip48);
        return r === 'ok' ? json(200, {}, cors) : r === 'full' ? fail(409, 'too many timers', cors) : r === 'ip_limit' ? ipLimitFail(cors) : markBudgetOut('park', cors);
      }

      let parsed: unknown;
      try { parsed = JSON.parse(body); } catch {
        return new TextEncoder().encode(body).length > MAX_EVENT ? fail(413, 'too large', cors) : fail(400, 'body', cors);
      }
      // NIP-09 kind-5 deletion (GDPR Art. 11(2)): erases the signer's own events from an opponent's mailbox without pushing.
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && (parsed as { kind?: unknown }).kind === DELETE_KIND) {
        const del = eventObj(parsed, true, DELETE_KIND);
        if (!del || tag(del, 'k') !== String(KIND)) return fail(400, 'body', cors);
        const ids = [...new Set(del.tags.filter(t => t[0] === 'e' && typeof t[1] === 'string' && HEX64.test(t[1])).map(t => t[1]))];
        if (ids.length < 1 || ids.length > MAX_DELETE_IDS) return fail(400, 'body', cors);
        if (await limited(env.RL_KEY, 'key', del.pubkey)) return fail(429, 'too many for this key', cors, { 'Retry-After': '60' });
        if (isBudgetOut()) return budgetFail(cors);
        const w = await writeIps();
        const r = await hub().erase(topic, del.pubkey, ids, w.ip, w.ip48);
        return r.status === 'ok' ? json(200, { deleted: r.deleted }, cors) : r.status === 'ip_limit' ? ipLimitFail(cors) : budgetFail(cors);
      }
      if (new TextEncoder().encode(body).length > MAX_EVENT) return fail(413, 'too large', cors);
      const ev = eventObj(parsed, true);
      if (!ev || !isGameEvent(ev)) return fail(400, 'body', cors);
      const payloadBody = canon(ev);
      if (!fits(topic, payloadBody)) return fail(413, 'too large', cors);
      if (await limited(env.RL_KEY, 'key', ev.pubkey)) return fail(429, 'too many for this key', cors, { 'Retry-After': '60' });
      if (await limited(env.RL_PUB, 'pub', topic)) return fail(429, 'too many for this topic', cors, { 'Retry-After': '60' });
      let stored: Stored | null = null;
      const exp = Number(tag(ev, 'expiration'));
      if (Number.isFinite(exp) && exp - ev.created_at >= MIN_CHAIN_TTL && exp > Date.now() / 1000) {
        stored = { id: ev.id, author: ev.pubkey, created: ev.created_at };
      }
      if (isBudgetOut('push')) return budgetFail(cors);
      const w = stored ? await writeIps() : undefined;
      const r = await hub().publish(topic, payloadBody, ev.id, stored, w?.ip, w?.ip48);
      if (!r) return markBudgetOut('push', cors);
      if (r.subs.length) {
        ctx.waitUntil((async () => {
          const gone = await deliver(aud => r.authorization[aud], r.subs, topic, payloadBody, { devPush, eventId: ev.id });
          if (gone.length && !isBudgetOut()) await hub().drop(gone, undefined, undefined, true);
        })().catch(e => { if (isFreeQuotaError(e)) noteQuotaOut(e); else console.error('deliver', e); }));
      }
      return json(200, { stored: r.stored }, cors);
    } catch (e) {
      if (isFreeQuotaError(e)) { noteQuotaOut(e); return budgetFail(cors); }
      console.error('unhandled', e);
      return fail(503, 'unavailable', cors, { 'Retry-After': '5' });
    }
  },
} satisfies ExportedHandler<Env>;
