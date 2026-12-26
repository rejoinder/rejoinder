#!/usr/bin/env node
// Generates a fresh P-256 VAPID keypair for `wrangler deploy --secrets-file` / `wrangler secret put VAPID_KEY` (private
// JWK, backed up off any dev machine and separate from DO exports: DESIGN §4) and `VITE_NTFY` (uncompressed 65-byte public key, base64url).
// Usage: node scripts/vapid.mjs --out <file> (writes VAPID_KEY=<jwk> with mode 0600, prints only VAPID_PUBLIC to stdout
// so the private key never lands in terminal logs or koto recall).
import { writeFileSync } from 'node:fs';

const i = process.argv.indexOf('--out');
const out = i >= 0 ? process.argv[i + 1] : '';
if (!out) {
  console.error('usage: node scripts/vapid.mjs --out <path>  (writes VAPID_KEY at 0600, prints only VAPID_PUBLIC)');
  process.exit(2);
}
const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
const pub = Buffer.from(await crypto.subtle.exportKey('raw', kp.publicKey)).toString('base64url');
writeFileSync(out, `VAPID_KEY=${JSON.stringify(jwk)}\n`, { mode: 0o600, flag: 'wx' });
console.log('VAPID_PUBLIC=' + pub);
