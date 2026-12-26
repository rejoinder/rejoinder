#!/usr/bin/env node
// Interactive local Web Push receiver for `DEV_PUSH=http://127.0.0.1:<port>`: mints simulated subscriptions
// (`GET /sub/<host>/<id>`), verifies RFC 8292 VAPID JWTs, decrypts RFC 8291 aes128gcm payloads (incl. Apple's
// Declarative Web Push), and answers with `--status` (default 201, overridable via `?status=<code>` on the endpoint;
// note fresh subs have a 10 min 404/410 grace before drop).
// Drive by hand against `bash scripts/dev.sh`: register a minted sub with any 64-hex `readKey`, park a timer with
// `curl -d t0123456789012345678901 "http://127.0.0.1:8787/<topic>/s1?delay=1"`, or publish with `nak event -k 4242 -t p=<64hex>`.
import http from 'node:http';
import crypto from 'node:crypto';

const args = process.argv.slice(2);
const arg = (k, def) => { const i = args.indexOf(k); return i >= 0 && args[i + 1] ? args[i + 1] : def; };
const PORT = Number(arg('--port', '18788'));
const DEFAULT_STATUS = Number(arg('--status', '201'));
const EXPECT_VAPID = arg('--vapid', '');
const ORIGIN = `http://127.0.0.1:${PORT}`;

const te = new TextEncoder(), td = new TextDecoder();
const b64u = b => Buffer.from(b).toString('base64url');
const unb64u = s => new Uint8Array(Buffer.from(s, 'base64url'));
const cat = (...a) => Buffer.concat(a);

const subs = new Map();
async function getSub(path) {
  let s = subs.get(path);
  if (s) return s;
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const pubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  const authRaw = new Uint8Array(crypto.randomBytes(16));
  s = { endpoint: ORIGIN + path, p256dh: b64u(pubRaw), auth: b64u(authRaw), pubRaw, authRaw, privateKey: kp.privateKey };
  subs.set(path, s);
  return s;
}

async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, len * 8));
}

async function decrypt(sub, body) {
  const salt = body.subarray(0, 16);
  const asPub = body.subarray(21, 21 + body[20]);
  const ct = body.subarray(21 + body[20]);
  const asKey = await crypto.subtle.importKey('raw', asPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: asKey }, sub.privateKey, 256));
  const ikm = await hkdf(sub.authRaw, ecdh, cat(te.encode('WebPush: info\0'), sub.pubRaw, asPub), 32);
  const cek = await hkdf(salt, ikm, te.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, te.encode('Content-Encoding: nonce\0'), 12);
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']);
  const pt = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, aes, ct));
  return td.decode(pt.subarray(0, pt.length - 1));
}

async function checkVapid(auth) {
  const m = /^vapid t=([^,]+), k=([A-Za-z0-9_-]+)$/.exec(auth ?? '');
  if (!m) return 'missing';
  const [h, p, sig] = m[1].split('.');
  if (!sig) return 'malformed';
  if (EXPECT_VAPID && m[2] !== EXPECT_VAPID) return 'key-mismatch';
  const claims = JSON.parse(td.decode(unb64u(p)));
  const key = await crypto.subtle.importKey('raw', unb64u(m[2]), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, unb64u(sig), te.encode(`${h}.${p}`));
  return ok ? `ok (aud=${claims.aud} exp=${claims.exp - Math.floor(Date.now() / 1000)}s)` : 'bad-sig';
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url ?? '/', ORIGIN);
  if (req.method === 'GET' && u.pathname.startsWith('/sub/')) {
    const target = u.pathname.slice(4);
    const s = await getSub(target);
    const qs = u.search || '';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ endpoint: s.endpoint + qs, p256dh: s.p256dh, auth: s.auth }));
    return;
  }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = new Uint8Array(Buffer.concat(chunks));
  const status = Number(u.searchParams.get('status') ?? DEFAULT_STATUS) || DEFAULT_STATUS;
  const sub = subs.get(u.pathname);
  const vapid = await checkVapid(req.headers.authorization).catch(e => `err(${e.message})`);
  let plain = '(unknown sub — mint via GET /sub' + u.pathname + ')';
  if (sub) plain = await decrypt(sub, body).catch(e => `decrypt-err(${e.message})`);
  console.log(`[${new Date().toISOString()}] POST ${u.pathname}${u.search} -> ${status} (${body.length} B, TTL=${req.headers.ttl}, Urgency=${req.headers.urgency}, vapid=${vapid})`);
  console.log(' ', plain);
  res.writeHead(status);
  res.end();
});

server.listen(PORT, '127.0.0.1', () => {
  console.error(`mock-push listening on ${ORIGIN} (set DEV_PUSH=${ORIGIN}; mint subs via GET ${ORIGIN}/sub/<host>/<id>)`);
});
