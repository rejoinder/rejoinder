// Web Push (DESIGN §4): RFC 8291 message encryption (aes128gcm, RFC 8188) and RFC 8292 VAPID, WebCrypto only.
// Apple push endpoints (`*.push.apple.com`) receive iOS 18.4+ Declarative Web Push (`web_push: 8030`, `mutable: true`
// at top level and inside `notification`, WebKit 261956, 298677@main) with the ntfy message in both top-level
// `message` (iOS < 18.4) and `notification.data` (WebKit PushEvent.cpp). All other push services receive plain ntfy
// JSON: Firefox 162 (released 2026-12-08) / Zen 1.26b+ shipped Declarative Web Push ignoring `mutable: true` (Mozilla
// bug 2071418), so sending `web_push: 8030` there displays the fallback without ever waking `sw.ts`. Recheck when
// Mozilla bug 2071418 lands or Chromium ships Declarative Web Push.

export interface Sub { id: string; endpoint: string; p256dh: string; auth: string; origin: string; at?: number }
export interface Vapid { key: CryptoKey; pub: string; subject: string }

export const SLOT = /^t[A-Za-z0-9_-]{22}$/;

const te = new TextEncoder();

export function b64u(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function unb64u(s: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(s)) throw new Error('base64url');
  const raw = s.replace(/=+$/, '');
  if (raw.length % 4 === 1 || (raw.length !== s.length && s.length % 4 !== 0)) throw new Error('base64url');
  const padded = raw + '==='.slice((raw.length + 3) % 4);
  const bin = atob(padded.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const cat = (...a: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0));
  let i = 0;
  for (const x of a) { o.set(x, i); i += x.length; }
  return o;
};

// RFC 8291 overhead: 86 B header + 1 B delimiter + 16 B GCM tag. Mozilla caps at 3,015 B (PROBES.md); Apple at 4,096 B.
const OVERHEAD = 86 + 1 + 16;
const MAX_PLAINTEXT = 3015 - OVERHEAD;
const APPLE_MAX_PLAINTEXT = 4096 - OVERHEAD;
const TTL = String(3 * 86400);
const MAX_CONCURRENT = 6;
// Fresh FCM subscriptions returned transient 410 for ~3 s on 2/6 Chrome profiles (2026-12-25; recheck on prod logs).
const FRESH_SUB_GRACE = 10 * 60_000;

// Allowed browser push hosts (Chromium `push_messaging_constants.cc`, Pushpad list, davidfowl/pr-dashboard#80 for Safari
// `*.push.apple.com` PWA subdomains, 2026-12-26; recheck on refusal logs).
const PUSH_HOST = /^(fcm\.googleapis\.com|jmt17\.google\.com|updates\.push\.services\.mozilla\.com|([a-z0-9-]+\.)+push\.apple\.com|([a-z0-9-]+\.)+notify\.windows\.com)$/;

/** Only accepts a local loopback http origin so a misconfigured var can never enable arbitrary http: push hosts. */
export function devPushOrigin(raw?: string): string | undefined {
  if (!raw) return undefined;
  try { const u = new URL(raw); return u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost') ? u.origin : undefined; }
  catch { return undefined; }
}

export function pushHost(endpoint: string, devPush?: string): string {
  let u: URL;
  try { u = new URL(endpoint); } catch { return ''; }
  if (u.username || u.password) return '';
  if (devPush && u.origin === devPush) {
    const host = u.pathname.split('/')[1] ?? '';
    return PUSH_HOST.test(host) ? host : '';
  }
  return u.protocol === 'https:' && !u.port && PUSH_HOST.test(u.hostname) ? u.hostname : '';
}

export const apple = (endpoint: string, devPush?: string) => {
  const h = pushHost(endpoint, devPush);
  return h === 'web.push.apple.com' || h.endsWith('.push.apple.com');
};
export const fcm = (endpoint: string, devPush?: string) => {
  const h = pushHost(endpoint, devPush);
  return h === 'fcm.googleapis.com' || h === 'jmt17.google.com';
};

export async function epId(endpoint: string): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', te.encode(endpoint)), 0, 16);
  let s = '';
  for (let i = 0; i < 16; i++) s += h[i].toString(16).padStart(2, '0');
  return s;
}

export const MAX_ORIGIN = 100;

export function payload(
  topic: string,
  body: string,
  time: number,
  origin: string,
  opts: { declarative?: boolean; eventId?: string } = {},
): string {
  const id = b64u(crypto.getRandomValues(new Uint8Array(9)));
  const msg = { id, time, event: 'message', topic, message: body };
  if (!opts.declarative) return JSON.stringify({ event: 'message', message: msg });
  const nav = origin.replace(/\/+$/, '') + '/';
  const make = (topMsg: string, dataMsg?: string) => JSON.stringify({
    web_push: 8030,
    mutable: true,
    notification: {
      title: 'Rejoinder',
      body: 'Something new in your games.',
      navigate: nav,
      mutable: true,
      ...(dataMsg !== undefined ? { data: { event: 'message', message: { id, time, event: 'message', topic, message: dataMsg } } } : {}),
    },
    event: 'message',
    message: { id, time, event: 'message', topic, message: topMsg },
  });
  // Prefer both copies full; when > 4 KB, keep notification.data (iOS 18.4+) full and stub legacy top-level message
  // (iOS 16.4-18.3). With `fits()` bounding plain payloads to 2,912 B, this is <= ~3,425 B < 3,993 B Apple cap.
  const full = make(body, body);
  if (te.encode(full).length <= APPLE_MAX_PLAINTEXT || !opts.eventId) return full;
  return make('id:' + opts.eventId, body);
}

export const fits = (topic: string, body: string) =>
  te.encode(payload(topic, body, 9999999999, '')).length <= MAX_PLAINTEXT;

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, bytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, bytes * 8));
}

export async function encrypt(sub: Pick<Sub, 'p256dh' | 'auth'>, plaintext: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const ua = unb64u(sub.p256dh), auth = unb64u(sub.auth);
  const uaKey = await crypto.subtle.importKey('raw', ua, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const as = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']) as CryptoKeyPair;
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey) as ArrayBuffer);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));
  const ikm = await hkdf(auth, ecdh, cat(te.encode('WebPush: info\0'), ua, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, te.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, te.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, cat(plaintext, Uint8Array.of(2))));
  const head = new Uint8Array(21);
  head.set(salt);
  new DataView(head.buffer).setUint32(16, 4096);
  head[20] = asPub.length;
  return cat(head, asPub, ct);
}

let keyCache: { k: string; p: Promise<Vapid> } | undefined;
export function vapid(jwk: string, subject: string): Promise<Vapid> {
  const k = `${jwk}|${subject}`;
  if (!keyCache || keyCache.k !== k) {
    const p = vapidFrom(jwk, subject).catch(e => { if (keyCache?.p === p) keyCache = undefined; throw e; });
    keyCache = { k, p };
  }
  return keyCache.p;
}

async function vapidFrom(jwk: string, subject: string): Promise<Vapid> {
  // Never let JSON.parse or WebCrypto quote the raw JWK secret (`d`) into error messages / logs.
  try {
    const j = JSON.parse(jwk) as JsonWebKey;
    const x = unb64u(j.x ?? ''), y = unb64u(j.y ?? '');
    if (x.length !== 32 || y.length !== 32) throw new Error();
    const key = await crypto.subtle.importKey('jwk', j, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    return { key, pub: b64u(cat(Uint8Array.of(4), x, y)), subject };
  } catch {
    throw new Error('invalid VAPID_KEY');
  }
}

// Signed in Hub and cached in SQLite (Apple web push guide, 2026-12-26: refresh at most once/hour).
export async function signJwt(v: Vapid, aud: string, exp: number): Promise<string> {
  const unsigned = b64u(te.encode('{"typ":"JWT","alg":"ES256"}')) + '.' + b64u(te.encode(JSON.stringify({ aud, exp, sub: v.subject })));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, v.key, te.encode(unsigned)));
  return unsigned + '.' + b64u(sig);
}

export type AuthProvider = (aud: string) => string | undefined | Promise<string | undefined>;

// Omit RFC 8030 `Topic` header: FCM caps collapsible keys at 4/token and throttles to 20 burst + 1/3 min.
export interface PushJob { sub: Sub; topic: string; body: string; eventId?: string }

export async function deliverBatch(
  auth: AuthProvider,
  jobs: PushJob[],
  opts: { devPush?: string; maxFetches?: number } = {},
): Promise<string[]> {
  const gone = new Set<string>();
  const time = Math.floor(Date.now() / 1000);
  const direct = opts.maxFetches === undefined;
  const retryQueue: { job: PushJob; host: string; isApple: boolean; authorization: string; enc: Uint8Array<ArrayBuffer> }[] = [];

  async function sendOne(
    job: PushJob, host: string, isApple: boolean, authorization: string,
    enc: Uint8Array<ArrayBuffer>, allowRetry: boolean, attempt: number,
  ): Promise<boolean> {
    let status = 0;
    let reason = '';
    let shortRetryAfter = false;
    try {
      const r = await fetch(job.sub.endpoint, {
        method: 'POST',
        body: enc,
        redirect: 'manual',
        signal: AbortSignal.timeout(direct ? 3500 : 4000),
        headers: {
          TTL,
          Urgency: 'high',
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream',
          Authorization: authorization,
        },
      });
      status = r.status;
      if (status === 429) {
        const ra = r.headers.get('Retry-After')?.trim() ?? '';
        shortRetryAfter = /^\d+$/.test(ra) && Number(ra) <= 2;
      }
      if (status >= 400) {
        reason = await r.text().then(t => t.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 160)).catch(() => '');
      } else {
        await r.body?.cancel();
      }
    } catch { /* no answer */ }
    if (status >= 200 && status < 300) return false;
    console.log(`push ${host} ${status}${attempt ? ` (retry ${attempt})` : ''}${reason ? ` ${reason}` : ''}`);
    if (status === 404 || status === 410) {
      if (job.sub.at !== undefined && Date.now() - job.sub.at < FRESH_SUB_GRACE) return allowRetry;
      gone.add(job.sub.id);
      return false;
    }
    return allowRetry && ((status === 429 && shortRetryAfter) || status >= 500 || (status === 0 && !isApple));
  }

  let idx = 0;
  async function worker() {
    while (idx < jobs.length) {
      const job = jobs[idx++];
      try {
        const host = pushHost(job.sub.endpoint, opts.devPush);
        if (!host) continue;
        const authorization = await auth(new URL(job.sub.endpoint).origin);
        if (!authorization) continue;
        const isApple = apple(job.sub.endpoint, opts.devPush);
        const enc = await encrypt(job.sub, te.encode(payload(job.topic, job.body, time, job.sub.origin, { declarative: isApple, eventId: job.eventId })));
        if (direct) {
          for (let attempt = 0; attempt < 3; attempt++) {
            // 3.5 s timeout + 1 s / 2 s backoff keeps even 10 hanging endpoints across 6 sockets under 30 s waitUntil.
            if (attempt) await new Promise(r => setTimeout(r, attempt === 1 ? 1000 : 2000));
            if (!await sendOne(job, host, isApple, authorization, enc, attempt < 2, attempt)) break;
          }
        } else {
          if (await sendOne(job, host, isApple, authorization, enc, true, 0)) retryQueue.push({ job, host, isApple, authorization, enc });
        }
      } catch (e) {
        console.error('push sub error', e);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT, jobs.length) }, () => worker()));

  if (!direct && retryQueue.length) {
    const spare = Math.max(0, opts.maxFetches! - jobs.length);
    const retries = retryQueue.slice(0, spare);
    if (retries.length) {
      await new Promise(r => setTimeout(r, 500));
      let rIdx = 0;
      async function retryWorker() {
        while (rIdx < retries.length) {
          const item = retries[rIdx++];
          try { await sendOne(item.job, item.host, item.isApple, item.authorization, item.enc, false, 1); }
          catch (e) { console.error('push sub error', e); }
        }
      }
      await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT, retries.length) }, () => retryWorker()));
    }
  }

  return [...gone];
}

export function deliver(
  auth: AuthProvider,
  subs: Sub[],
  topic: string,
  body: string,
  opts: { devPush?: string; eventId?: string } = {},
): Promise<string[]> {
  return deliverBatch(auth, subs.map(sub => ({ sub, topic, body, eventId: opts.eventId })), { devPush: opts.devPush });
}
