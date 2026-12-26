#!/usr/bin/env node
// The protocol-version → referee-module manifest every build ships (DESIGN §4: a game runs on its own protocol
// version's module, loaded by content hash from /e/<hash>/, forever). Append-only and tracked: app/src/protocols.json.
// Adds every module pinned under data/e/<hash>/ (the referee pins them) under the protocol version it reports; a
// version already mapped to another module is an error (a pinned version can't change). Prints this build's module's
// version (argv[2]: its referee.wasm), which isn't added unless pinned.
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';

const R = await import(new URL('../../crates/referee/js/referee.ts', import.meta.url).href);
const version = async (bytes) => R.info(await R.Referee.fromBytes(bytes, createHash('sha256').update(bytes).digest('hex'))).version;
const file = new URL('../src/protocols.json', import.meta.url);
const man = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
const pinned = new URL('../../data/e/', import.meta.url);
let bad = false;
for (const h of existsSync(pinned) ? readdirSync(pinned) : []) {
  const f = new URL(`${h}/referee.wasm`, pinned);
  const bytes = existsSync(f) ? readFileSync(f) : existsSync(new URL(`${h}/referee.wasm.gz`, pinned)) ? gunzipSync(readFileSync(new URL(`${h}/referee.wasm.gz`, pinned))) : null;
  if (!bytes) continue;
  const v = String(await version(bytes));
  if (man[v] && man[v] !== h) { console.error(`protocols.mjs: version ${v} is pinned as ${man[v]} and as ${h}`); bad = true; }
  else man[v] ??= h;
}
if (bad) process.exit(1);
// Writes only with --write (a build must not change a tracked file); otherwise says what is missing.
const before = existsSync(file) ? readFileSync(file, 'utf8') : '';
const text = JSON.stringify(man, null, 2) + '\n';
if (process.argv.includes('--write')) writeFileSync(file, text);
else if (text !== before) console.error('protocols.mjs: app/src/protocols.json lacks pinned modules: run node --experimental-strip-types app/scripts/protocols.mjs --write');
const wasm = process.argv.slice(2).find(a => !a.startsWith('--'));
if (wasm) console.log(await version(readFileSync(wasm)));
