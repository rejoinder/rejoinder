#!/usr/bin/env node
// What a build plays (DESIGN §3, §10), every file named by its content hash and the name its manifest gives it: the
// lexicon's word graph (the pin), the notification blocklist, the vulgar and weak lists the bots' vocabulary is derived
// from on the device (its hash checked against the manifest's), the tier file the rungs' vocabularies are derived from
// (each list's hash beside it), the leave table, the definitions' shards and the daily-puzzle packs. Places the files
// under <out>/d/<sha256>/ — with `--keep` (just build) in data/d too, which every deploy serves forever (DESIGN §4) —
// and prints the build's VITE_LEXICON, a JSON object (app/src/rules.ts LEXICON reads it).
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { gunzipSync, gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';

const out = process.argv[2];
if (!out) { console.error('usage: lexicon.mjs OUTDIR [--keep]'); process.exit(2); }
const keep = process.argv.includes('--keep');
const dir = new URL('../../data/lexicon/', import.meta.url);
const d = new URL('../../data/d/', import.meta.url);
const m = JSON.parse(readFileSync(new URL('open-v0.manifest.json', dir), 'utf8'));
const sha = b => createHash('sha256').update(b).digest('hex');
const fail = msg => { console.error(`lexicon.mjs: ${msg}`); process.exit(1); };
/** A data/lexicon file, unpacked and checked against its manifest hash. */
const read = (f, want) => {
  const b = gunzipSync(readFileSync(new URL(f, dir)));
  if (want && sha(b) !== want) fail(`${f}: sha256 ${sha(b)} ≠ manifest ${want}`);
  return b;
};
/** A manifest-named directory under data/d (its files are what the deploy serves). */
const manifestOf = h => existsSync(new URL(`${h}/manifest.json`, d)) ? JSON.parse(readFileSync(new URL(`${h}/manifest.json`, d), 'utf8')) : null;

const pinned = [];
/** Places a gzipped file as <sha256 of its bytes unpacked>/<name> and returns that path. */
const place = (gz, name) => {
  const h = sha(gunzipSync(gz)), path = `${h}/${name}`;
  mkdirSync(`${out}/d/${h}`, { recursive: true });
  writeFileSync(`${out}/d/${path}`, gz);
  if (keep && !existsSync(new URL(path, d))) { mkdirSync(new URL(`${h}/`, d), { recursive: true }); writeFileSync(new URL(path, d), gz); }
  pinned.push(path);
  return path;
};
/** A placed file's manifest.json beside it (with `--keep` in data/d too, never written over: a deployed one stays). */
const manifest = (path, o) => {
  const h = path.slice(0, 64), text = JSON.stringify(o, null, 2) + '\n';
  writeFileSync(`${out}/d/${h}/manifest.json`, text);
  const kept = new URL(`${h}/manifest.json`, d);
  if (keep && !existsSync(kept)) writeFileSync(kept, text);
  else if (keep && readFileSync(kept, 'utf8') !== text) console.error(`lexicon.mjs: data/d/${h}/manifest.json differs from what this build would write (kept as it is)`);
};
/** A data/lexicon artifact, as its manifest names it. */
const artifact = a => { read(a.file, a.sha256); return place(readFileSync(new URL(a.file, dir)), a.file); };

// The word graph is the lexicon as shipped and pinned (data/d already: the lexicon tool writes it).
const graph = `${m.graph.artifact.sha256}/${m.graph.artifact.file}`;
if (!existsSync(new URL(graph, d)) || sha(gunzipSync(readFileSync(new URL(graph, d)))) !== m.graph.artifact.sha256) fail(`data/d/${graph} missing or not its hash`);
// (Devices take the words from the graph; the bots' vocabulary below is checked from the list: the two must be one.)
if (manifestOf(m.graph.artifact.sha256)?.for?.lexicon?.list_sha256 !== m.list.sha256) fail(`data/d/${graph}: not the graph of ${m.list.file}`);
pinned.push(graph);
const vulgar = artifact(m.vulgar.artifact), weak = artifact(m.weak.artifact), blocklist = artifact(m.blocklist.artifact);

// The bots' vocabulary (the list minus vulgar words minus weak words of at most max_len letters) is derived on the
// device from the graph's words and these two lists; here only checked, so the manifest's hash is what devices get.
const list = read(m.list.file, m.list.sha256);
const set = f => new Set(read(f.file, f.sha256).toString().split('\n').filter(Boolean));
const vulgarSet = set(m.vulgar.artifact), weakSet = set(m.weak.artifact), max = m.bots.max_len;
const bots = Buffer.from(list.toString().split('\n').filter(w => w && !vulgarSet.has(w) && !(weakSet.has(w) && w.length <= max)).map(w => w + '\n').join(''));
if (sha(bots) !== m.bots.sha256) fail(`bots' vocabulary: sha256 ${sha(bots)} ≠ manifest ${m.bots.sha256}`);

// The vocabularies of the rungs below the strong bot (DESIGN §14; PROBES.md 2026-12-25 "Re-calibrated"): the
// familiarity list's first 10,000, 30,000, 55,000 and 100,000 lines (it is in rank order, each word of the bots'
// vocabulary once), each sorted bytewise as a canonical list must be. They ship as one tier file — a byte per word of
// the bots' vocabulary, in its order: the first of TIERS its rank is below (TIERS.length past them all) — from which a
// device derives a rung's list, the words of tier at most the rung's, checked against the list's hash given here
// (engineWorker.ts rungList).
const TIERS = [10000, 30000, 55000, 100000];
const familiar = read(m.familiar.artifact.file, m.familiar.artifact.sha256).toString().split('\n').filter(Boolean);
const rank = new Map(familiar.map((w, i) => [w, i]));
const botWords = bots.toString().split('\n').slice(0, -1);
if (rank.size !== familiar.length || familiar.length !== botWords.length) fail('the familiarity list isn’t the bots’ vocabulary, each word once');
const tierBytes = Buffer.from(botWords.map(w => {
  const r = rank.get(w);
  if (r === undefined) fail(`${w}: not in the familiarity list`);
  const t = TIERS.findIndex(n => r < n);
  return t < 0 ? TIERS.length : t;
}));
const tiers = place(gzipSync(tierBytes, { level: 9 }), `${m.id}.tiers.bin.gz`);
const rungs = Object.fromEntries(TIERS.map((n, tier) => {
  const text = Buffer.from(familiar.slice(0, n).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map(w => w + '\n').join(''));
  if (sha(Buffer.from(botWords.filter((_, i) => tierBytes[i] <= tier).map(w => w + '\n').join(''))) !== sha(text)) fail(`tier ${tier}: not the first ${n} lines`);
  return [`fam${n / 1000}`, { tier, hash: sha(text) }];
}));
// (Its provenance beside it, as every generated artifact's.)
manifest(tiers, {
  kind: 'tiers', file: `${m.id}.tiers.bin.gz`,
  format: 'a byte per word of the bots’ vocabulary, in its order: the index of the first of `tiers` that the word’s line in the familiarity list is before (`tiers.length` past them all); a rung’s list is the words of tier at most its own (`rungs`: each one’s tier and the sha256 of its list); gzipped; the directory is named by the sha256 of the uncompressed bytes',
  tiers: TIERS, rungs, for: { lexicon: { name: m.id, bots_sha256: m.bots.sha256, familiar_sha256: m.familiar.artifact.sha256 } },
  licence: `CC BY-SA 4.0: derived from ${m.familiar.artifact.file}, ranked with wordfreq’s data (the lexicon’s NOTICES.txt)`,
  made: 'app/scripts/lexicon.mjs',
});

// The leave table: one made for this lexicon's words (leaves are a property of the word list), for this board if one
// was made (another board's otherwise, with a warning: leaves steer the bot only). A build never ships without a bot.
const board = sha(readFileSync(new URL('../../data/board.txt', import.meta.url)));
const tables = readdirSync(d).map(h => ({ h, j: manifestOf(h) })).filter(x => x.j?.kind === 'leaves' && (x.j.for?.lexicon?.sha256 ?? x.j.made?.lexicon?.sha256) === m.list.sha256);
const exact = tables.find(x => (x.j.for?.board?.sha256 ?? x.j.made?.board?.sha256) === board);
const table = exact ?? tables[0];
if (!table) fail('no leave table for this lexicon under data/d: run `just leaves`');
if (!exact) console.error(`lexicon.mjs: no leave table for the provisional board yet (run \`just leaves\`): using ${table.h.slice(0, 12)}…, made for another board`);
const leaves = `${table.h}/${table.j.file}`;
pinned.push(leaves);

// The daily-puzzle packs (DESIGN §10): every `kind: "puzzles"` manifest, with its graph's file; a date plays from the
// newest pack (highest seq) covering it. Warned: today's pack made on another graph or bots' vocabulary than this
// build's (a lexicon commit regenerates the pack in the same commit).
const packs = readdirSync(d).map(h => ({ h, j: manifestOf(h) })).filter(x => x.j?.kind === 'puzzles').map(({ h, j }) => {
  const g = manifestOf(j.lexicon.graph_sha256);
  if (!g) fail(`puzzles ${h.slice(0, 12)}…: its graph ${j.lexicon.graph_sha256.slice(0, 12)}… isn't under data/d`);
  pinned.push(`${h}/${j.file}`, `${j.lexicon.graph_sha256}/${g.file}`);
  return { pack: `${h}/${j.file}`, seq: j.seq, first: j.first_day, days: j.days, graph: `${j.lexicon.graph_sha256}/${g.file}`, bots: j.made?.bots_sha256 };
}).sort((a, b) => b.seq - a.seq);
const t = new Date(), today = Math.floor(Date.UTC(t.getFullYear(), t.getMonth(), t.getDate()) / 864e5);
{
  const p = packs.find(x => x.first <= today && today < x.first + x.days);
  if (!p) console.error('lexicon.mjs: warning: no puzzle pack covers today (run `just puzzles`)');
  else if (p.graph !== graph || p.bots !== m.bots.sha256) console.error(`lexicon.mjs: warning: today's puzzle pack (${p.pack.slice(0, 12)}…) was made on ${p.graph !== graph ? 'another graph' : 'another bots’ vocabulary'} than this build's`);
}
// The build plays (and precaches) only the packs that play some day from yesterday on — a player's local date may be a
// day behind this machine's — each day going to the newest covering pack (packs stay in data/d forever: DESIGN §10).
const playing = packs.filter(p => { for (let day = Math.max(today - 1, p.first); day < p.first + p.days; day++) if (packs.find(x => x.first <= day && day < x.first + x.days) === p) return true; return false; });

// Definitions for the word lookup (DESIGN §3, §14): the Wiktionary rows, then the Open English WordNet row, sharded by the
// word's first two letters ("defs-QU.tsv": WORD ⇥ part of speech ⇥ text), all in one directory named by the sha256 of the
// shards' format and the two source files' bytes. Not a game's pin (a missing shard only means no definition shown): written to the build's
// output only, never kept in data/d.
const defsW = read(m.definitions.wiktionary.artifact.file), defsO = read(m.definitions.fallback.artifact.file);
for (const f of [m.definitions.wiktionary.artifact, m.definitions.fallback.artifact]) {
  const gz = readFileSync(new URL(f.file, dir));
  if (sha(gz) !== f.gzip_sha256) fail(`${f.file}: gzip sha256 ${sha(gz)} ≠ manifest ${f.gzip_sha256}`);
}
// (The shards' format named in the hash too: devices keep a directory's shards forever.)
const defs = sha(Buffer.concat([Buffer.from('shards v1: WORD ⇥ pos ⇥ text, by first two letters\n'), defsW, Buffer.from('\n'), defsO]));
{
  const shards = new Map();
  for (const l of [...defsW.toString().split('\n'), ...defsO.toString().split('\n')]) {
    if (!l) continue;
    const k = l.slice(0, 2).replace(/[^A-Z]/g, '_');
    if (!shards.has(k)) shards.set(k, []);
    shards.get(k).push(l);
  }
  mkdirSync(`${out}/d/${defs}`, { recursive: true });
  for (const [k, ls] of shards) writeFileSync(`${out}/d/${defs}/defs-${k}.tsv`, Buffer.from(ls.join('\n') + '\n'));
}

// What this build pins and isn't committed: games made with it name these by hash, and a clean checkout lacks them
// (DESIGN §4: data/d is add-only and kept forever) — said loudly, not blocked (dev stacks run on work in progress).
{
  const { execFileSync } = await import('node:child_process');
  let tracked = '';
  try { tracked = execFileSync('git', ['ls-files', '--', ...pinned.map(p => `data/d/${p}`)], { cwd: new URL('../../', import.meta.url), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { /* no git: say nothing */ }
  const missing = tracked ? pinned.filter(p => !tracked.includes(p)) : [];
  if (missing.length) console.error(`lexicon.mjs: not committed (commit them before anyone plays this build):\n  ${missing.map(p => 'data/d/' + p).join('\n  ')}`);
}
console.log(JSON.stringify({ name: m.id, graph, bots: m.bots.sha256, leaves, vulgar, weak, max, blocklist, defs, tiers, rungs,
  puzzles: playing.map(({ bots: _, ...p }) => p) }));
