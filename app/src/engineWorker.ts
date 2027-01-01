/// <reference lib="webworker" />
// The engine (crates/engine, wasm-bindgen) in a worker: local games against bots, live previews of placed tiles.
// A lexicon comes as its word graph by content hash from /d/ (DESIGN §3), checked by the engine; its words, the bots'
// vocabulary and their movegen graphs are made here, the graphs once per device and cached (never taken from
// elsewhere). Not consensus: always the latest build.
import init, { Local, Bots, Puzzle, build_kwg, graph_words, suggested_handicap, type Preview } from './wasm-pkg/engine.js';
import wasmUrl from './wasm-pkg/engine_bg.wasm?url';
import { STANDARD_TILES, shaOf, evenLuck } from './rules';
import { fetchBytes, pinned, pinnedPath, hex, unhex } from './util';
import { Accounting, AccountingError, ACCOUNTING, accountingPath, loadInput, type Check } from './accounting';

export type Req =
  | { op: 'open'; id: string; seats: [string, string]; seed: string; record?: Uint8Array; ruleset?: Uint8Array; lex?: Lex; acc?: Named }
  | { op: 'state'; id: string; lex?: Lex }
  | { op: 'preview'; id: string; squares: number[] }
  | { op: 'play'; id: string; encoded: Uint8Array; exchanged: number[] }
  | { op: 'bot'; id: string; seed: string }
  | { op: 'resign'; id: string; seat: number }
  | { op: 'close'; id: string }
  | { op: 'claim'; id: string }
  | { op: 'review'; id?: string; game?: { ruleset: Uint8Array; lex: Lex }; board: Uint8Array; rack: Uint8Array; encoded?: Uint8Array; exchanged?: Uint8Array }
  | { op: 'handicap'; margins: number[]; handicaps: number[]; luck: number[]; cap: number }
  | { op: 'sealed'; record: Uint8Array; ruleset: Uint8Array; lex: Lex; seed: string }
  | { op: 'luck'; id: string }
  | { op: 'check'; id: string }
  | { op: 'words'; graph: string }
  | { op: 'puzzle'; day: Day }
  | { op: 'puzzlePreview'; day: Day; turn: number; squares: number[] }
  | { op: 'puzzleScore'; day: Day; turn: number; encoded: Uint8Array }
  | { op: 'accLoad'; acc: Acc }
  | { op: 'accSteer'; acc: Acc; input: Uint8Array }
  | { op: 'accLuck'; acc: Acc; input: Uint8Array }
  | { op: 'accCheck'; acc: Acc; input: Uint8Array };

export interface State {
  board: Uint8Array; racks: [Uint8Array, Uint8Array]; toMove: number; bag: number; scores: number[]; over: boolean;
  finalTurns?: number; outcome?: number[]; record: Uint8Array;
  /** The player to move may end the game with scores standing (the previous 5 turns were scoreless: DESIGN §2). */
  mayClaimEnd: boolean;
  /** How it ended (engine Local.ended): 0 not yet, 1 last turns played, 2 claimed, 3 agreed, 4 the turn cap, 5 resigned. */
  ended: number;
}
/** A daily puzzle (DESIGN §10): its pack and word graph ("<sha256>/<file>") and the day (local date's day number). */
export interface Day { pack: string; graph: string; day: number }
/** A puzzle's day: the ruleset, the board of each turn and after the last, each turn's rack, top and master moves
 *  (encoded) and their scores. */
export interface PuzzleDay { ruleset: Uint8Array; boards: Uint8Array[]; racks: Uint8Array[]; tops: Uint8Array[]; topScores: number[]; masters: Uint8Array[]; masterScores: number[] }
export interface PreviewOut { encoded: Uint8Array; score: number; bonus: number; words: { letters: number[]; score: number; valid: boolean }[] }

/** A game's tables, files as "<sha256>/<file>" under /d/: the word graph (a bare hash: a friend game's graph that isn't
 *  this build's, named by its manifest), the bots' vocabulary by hash (derived from the graph's words less `vulgar`
 *  and `weak` words of at most `max` letters; empty: the whole list stands in), a rung's own vocabulary (DESIGN §14),
 *  which its bot plays from (rungList), and the leave table. */
export interface Lex { graph: string; bots: string; rung?: string; tiers?: string; tier?: number; leaves: string; vulgar?: string; weak?: string; max?: number }
interface Tables { graph: Uint8Array; kwg: Uint8Array; botKwg: Uint8Array; klv: Uint8Array }
const tables = new Map<string, Promise<Tables>>();
let inited: Promise<unknown> | null = null;
const ready = () => (inited ??= init({ module_or_path: fetchBytes(wasmUrl) }).catch(e => { inited = null; throw e; }));

interface Graph { graph: Uint8Array; words: () => Uint8Array }
const graphs = new Map<string, Promise<Graph>>();
/** A word graph (path or bare hash) and its canonical word list (engine graph_words, its structure checked: made only
 *  when needed — the movegen graphs are usually cached). */
function graphOf(g: string): Promise<Graph> {
  const h = shaOf(g);
  let p = graphs.get(h);
  if (!p) {
    p = (async () => {
      await ready();
      const graph = await pinned(g.length > 64 ? g : await pinnedPath(g));
      let words: Uint8Array | undefined;
      return { graph, words: () => words ??= graph_words(STANDARD_TILES, graph, unhex(h)) };
    })();
    p.catch(() => graphs.delete(h));
    graphs.set(h, p);
  }
  return p;
}

/** The bots' vocabulary (DESIGN §3): the list minus vulgar words minus weak words of at most `max` letters — derived
 *  here from the small files, checked against its hash. */
async function botList(lex: Lex, words: Uint8Array): Promise<Uint8Array> {
  if (!lex.vulgar || !lex.weak || !lex.max) throw new Error('unavailable');
  const [v, w] = await Promise.all([pinned(lex.vulgar), pinned(lex.weak)]);
  const td = new TextDecoder();
  const vulgar = new Set(td.decode(v).split('\n')), weak = new Set(td.decode(w).split('\n'));
  const max = lex.max;
  const out = td.decode(words).split('\n').filter(x => x && !vulgar.has(x) && !(weak.has(x) && x.length <= max)).map(x => x + '\n').join('');
  const b = new TextEncoder().encode(out);
  if (hex(new Uint8Array(await crypto.subtle.digest('SHA-256', b))) !== lex.bots) throw new Error('the bots’ vocabulary derived here has another hash');
  return b;
}

/** A rung's vocabulary (`rung` its list's hash): the words of the bots' vocabulary whose byte in the tier file (one per
 *  word, in its order) is at most `tier`. */
async function rungList(lex: Lex, words: Uint8Array): Promise<Uint8Array> {
  if (!lex.tiers || lex.tier === undefined) throw new Error('tables missing');
  const [tiers, bots] = await Promise.all([pinned(lex.tiers), botList(lex, words)]);
  const all = new TextDecoder().decode(bots).split('\n').slice(0, -1);
  if (all.length !== tiers.length) throw new Error('the tier file doesn’t fit the bots’ vocabulary');
  const b = new TextEncoder().encode(all.filter((_, i) => tiers[i] <= lex.tier!).map(w => w + '\n').join(''));
  if (hex(new Uint8Array(await crypto.subtle.digest('SHA-256', b))) !== lex.rung) throw new Error('the rung’s vocabulary derived here has another hash');
  return b;
}

/** A movegen graph built from a word list, cached in Cache Storage under the list's (or its graph's) hash — and held
 *  here, one copy shared by every game's tables (the whole list's ~3.5 MB). */
const kwgs = new Map<string, Promise<Uint8Array>>();
function kwgOf(hash: string, list: () => Promise<Uint8Array>): Promise<Uint8Array> {
  let p = kwgs.get(hash);
  if (!p) {
    p = cachedKwg(hash, list);
    p.catch(() => kwgs.delete(hash));
    kwgs.set(hash, p);
  }
  return p;
}
async function cachedKwg(hash: string, list: () => Promise<Uint8Array>): Promise<Uint8Array> {
  // Keyed by the words and the movegen format the engine writes (not the engine build: graphs survive deploys).
  const key = `/kwg/${hash}?v=1`;
  const cache = await caches.open('kwg').catch(() => null);
  const hit = await cache?.match(key).catch(() => undefined);
  if (hit) return new Uint8Array(await hit.arrayBuffer());
  const g = build_kwg(STANDARD_TILES, await list());
  // (No room for it: played from memory, built again next time.)
  await cache?.put(key, new Response(g.slice())).catch(() => {});
  return g;
}

/** A game's tables (each lexicon version once per worker; its movegen graphs built once per device and cached). */
function load(lex: Lex): Promise<Tables> {
  const key = [lex.graph, lex.bots, lex.rung, lex.leaves].join();
  let t = tables.get(key);
  if (!t) {
    t = (async () => {
      const t0 = performance.now();
      // (A record from before games pinned their graph has none: an earlier version's game.)
      if (!lex.graph || !lex.leaves) throw new Error('tables missing');
      await ready();
      // Every deploy serves every table a game ever named (DESIGN §4: data/d is add-only); the leave table is checked
      // against its directory's hash like the lists, never swapped for another.
      // (A bare hash: a friend game's leave table that isn't this build's, named by its manifest.)
      const [{ graph, words }, klv] = await Promise.all([graphOf(lex.graph), (async () => pinned(lex.leaves.length > 64 ? lex.leaves : await pinnedPath(lex.leaves)))()]);
      const kwg = await kwgOf(shaOf(lex.graph), async () => words());
      // The bot plays from a rung's own list, else the list's bots' vocabulary (derived), else the whole list (a friend
      // game's graph that isn't this build's has no bots' vocabulary here).
      const botKwg = lex.rung ? await kwgOf(lex.rung, () => rungList(lex, words())) : !lex.bots ? kwg : await kwgOf(lex.bots, () => botList(lex, words()));
      self.postMessage({ log: `engine ready in ${Math.round(performance.now() - t0)} ms` });
      return { graph, kwg, botKwg, klv };
    })();
    t.catch(() => tables.delete(key));
    tables.set(key, t);
  }
  return t;
}

/** The accounting a game names (DESIGN §6b): its module and leave table, by hash. */
export interface Named { module: string; leaves: string }
/** A game's accounting with what it LOADs: the game's ruleset and its word graph (a path, or a bare hash). */
export interface Acc extends Named { graph: string; ruleset: Uint8Array }
const accModules = new Map<string, Promise<WebAssembly.Module>>();
/** The one (module, tables) LOADed (~75 MB). */
let acc: { key: string; p: Promise<Accounting> } | null = null;
function accOf(a: Acc): Promise<Accounting> {
  const key = [a.module, shaOf(a.leaves), shaOf(a.graph), a.ruleset.join()].join(' ');
  if (acc?.key === key) return acc.p;
  let m = accModules.get(a.module);
  if (!m) {
    m = pinned(accountingPath(a.module), 'e').then(b => WebAssembly.compile(b as Uint8Array<ArrayBuffer>));
    m.catch(() => accModules.delete(a.module));
    accModules.set(a.module, m);
  }
  const mod = m;
  const p = (async () => {
    const [md, { graph }, leaves] = await Promise.all([mod, graphOf(a.graph), (async () => pinned(a.leaves.length > 64 ? a.leaves : await pinnedPath(a.leaves)))()]);
    const x = new Accounting(md, loadInput(a.ruleset, graph, leaves));
    const t0 = performance.now();
    x.load();
    self.postMessage({ log: `accounting ${a.module.slice(0, 8)} loaded in ${Math.round(performance.now() - t0)} ms` });
    return x;
  })();
  p.catch(() => { if (acc?.p === p) acc = null; });
  acc = { key, p };
  return p;
}

/** Each seat's draw luck summed (seats in turn order, the starter first), millipoints → points. */
const seatSums = (draws: { seat: number; milli: number }[]) => {
  const sum = [0, 0];
  for (const d of draws) sum[d.seat] += d.milli;
  return sum.map(x => Math.round(x / 1000));
};

/** The day open (one at a time: freed when another opens). */
let open: { key: string; p: Promise<Puzzle> } | null = null;
function puzzleOf(d: Day): Promise<Puzzle> {
  const key = `${d.pack} ${d.graph} ${d.day}`;
  if (open?.key === key) return open.p;
  const old = open?.p;
  const p = (async () => {
    await ready();
    const [pack, { graph }] = await Promise.all([pinned(d.pack), graphOf(d.graph)]);
    return new Puzzle(pack, graph.slice(), d.day);
  })();
  p.catch(() => { if (open?.p === p) open = null; });
  open = { key, p };
  old?.then(x => x.free(), () => {});
  return p;
}

/** A preview's words, unflattened (the engine gives count ‖ letters… per word). */
function previewOut(p: Preview): PreviewOut {
  const words: PreviewOut['words'] = [];
  for (let i = 0, k = 0; i < p.words.length; k++) {
    const n = p.words[i];
    words.push({ letters: [...p.words.slice(i + 1, i + 1 + n)], score: p.word_scores[k], valid: !!p.word_valid[k] });
    i += 1 + n;
  }
  const out: PreviewOut = { encoded: p.encoded, score: p.score, bonus: p.bonus, words };
  p.free();
  return out;
}

const games = new Map<string, Local>();
/** Review (DESIGN §10 "instant static pass"): an engine per ruleset and tables. */
const reviewers = new Map<string, Bots>();
/** Each open bot game's ruleset and tables, and the accounting it names (none: some draw wasn't steered through one —
 *  steered through this build's then, its luck not shown). */
const opened = new Map<string, { ruleset: Uint8Array; lex: Lex; acc?: Named }>();
/** The accounting a bot game steers through. */
const accFor = (o: { ruleset: Uint8Array; lex: Lex; acc?: Named }): Acc => ({ module: o.acc?.module ?? ACCOUNTING, leaves: o.acc && o.acc.leaves !== shaOf(o.lex.leaves) ? o.acc.leaves : o.lex.leaves, graph: o.lex.graph, ruleset: o.ruleset });

/** Even luck's bit for a bot game's next draw, from the game's module (DESIGN §6b: a bot game waits for it, never
 *  drawing plainly). A move the rules refuse isn't a steering failure: `play` throws its refusal number; a legal one
 *  STEER refuses is taken back, never drawn plainly. */
async function botChoice(id: string, g: Local, enc: Uint8Array, exch: Uint8Array): Promise<number> {
  const o = opened.get(id)!;
  if (!evenLuck(o.ruleset)) return 0;
  const input = g.steer_input(enc, exch);
  try { return (await accOf(accFor(o))).steer(input); }
  catch (e) {
    if (!(e instanceof AccountingError && e.status === 2)) throw e;
    g.play(enc, exch, 0);
    g.undo(1);
    throw new Error('the accounting refused a legal move');
  }
}

function state(g: Local): State {
  const o = g.outcome();
  return {
    board: g.board(), racks: [g.rack(0), g.rack(1)], toMove: g.to_move(), bag: g.bag(), scores: [...g.scores()], over: g.over(),
    finalTurns: g.final_turns(), outcome: o ? [...o] : undefined, record: g.record(), mayClaimEnd: !g.over() && g.may_claim_end(), ended: g.ended(),
  };
}

async function handle(m: Req): Promise<unknown> {
  if (m.op === 'close') { games.get(m.id)?.free(); games.delete(m.id); opened.delete(m.id); return null; }
  if (m.op === 'open') {
    // The game's own ruleset and lists (DESIGN §4: dogfood games from before they were stored may break).
    if (!m.lex || !m.ruleset) throw 1;
    const t = await load(m.lex);
    const ruleset = m.ruleset;
    games.get(m.id)?.free();
    const g = m.record
      ? Local.restore(ruleset, t.graph.slice(), t.kwg, t.botKwg, t.klv, m.record)
      : new Local(ruleset, t.graph.slice(), t.kwg, t.botKwg, t.klv, m.seats, BigInt(m.seed));
    games.set(m.id, g);
    opened.set(m.id, { ruleset, lex: m.lex, acc: m.acc });
    return state(g);
  }
  if (m.op === 'accLoad') { await accOf(m.acc); return null; }
  if (m.op === 'accSteer') return (await accOf(m.acc)).steer(m.input);
  if (m.op === 'accLuck') return seatSums((await accOf(m.acc)).luck(m.input));
  if (m.op === 'accCheck') return (await accOf(m.acc)).check(m.input);
  if (m.op === 'review') {
    // A bot game open here, or a friend game's ruleset and lists, once it is over (DESIGN §10: not consensus, so
    // whatever engine this build has).
    const o0 = m.game ?? opened.get(m.id ?? '');
    if (!o0) throw new Error('no such game open');
    // Review's "well-attested" is the list's bots' vocabulary (DESIGN §3), not a rung's own.
    const o = o0.lex.rung ? { ...o0, lex: { ...o0.lex, rung: undefined } } : o0;
    const key = [...o.ruleset].join() + [o.lex.graph, o.lex.bots, o.lex.leaves].join();
    let b = reviewers.get(key);
    if (!b) { const t = await load(o.lex); b = new Bots(o.ruleset, t.kwg, t.botKwg, t.klv); reviewers.set(key, b); }
    const best = b.best(m.board, m.rack).map(c => { const r = { encoded: c.encoded, score: c.score, equity: c.equity }; c.free(); return r; });
    // My move valued the same way (a down opening found as its transpose): its equity loss, and whether it was the best.
    const c = m.encoded ? b.equity_of(m.board, m.rack, m.encoded, m.exchanged ?? new Uint8Array()) : undefined;
    const mine = c ? { equity: c.equity, score: c.score } : null;
    c?.free();
    return { best, mine };
  }
  if (m.op === 'sealed') {
    // A bot game's record holds its seed after the version and the ruleset hash (u64 little-endian); restoring it
    // re-deals every draw from that seed and replays every move.
    const seed = m.record.slice(33, 41).reduceRight((n, b) => n * 256n + BigInt(b), 0n);
    if (seed !== BigInt(m.seed)) return false;
    const t = await load(m.lex);
    try { Local.restore(m.ruleset, t.graph.slice(), t.kwg, t.botKwg, t.klv, m.record).free(); return true; } catch { return false; }
  }
  if (m.op === 'handicap') {
    await ready();
    return suggested_handicap(Int32Array.from(m.margins), Int32Array.from(m.handicaps), Float64Array.from(m.luck), m.cap);
  }
  if (m.op === 'state' && !m.id) { if (m.lex) await load(m.lex); return null; }
  // The word lookup (DESIGN §3): a graph's canonical list, one word a line.
  if (m.op === 'words') return (await graphOf(m.graph)).words();
  if (m.op === 'puzzle') {
    const p = await puzzleOf(m.day), n = p.turns(), turns = [...Array(n).keys()];
    const tops = turns.map(t => p.top(t)), masters = turns.map(t => p.master(t));
    const out: PuzzleDay = { ruleset: p.ruleset(), boards: [...turns, n].map(t => p.board(t)), racks: turns.map(t => p.rack(t)),
      tops, topScores: tops.map((e, t) => p.score(t, e)), masters, masterScores: masters.map((e, t) => p.score(t, e)) };
    return out;
  }
  if (m.op === 'puzzlePreview') return previewOut((await puzzleOf(m.day)).preview(m.turn, Uint8Array.from(m.squares)));
  if (m.op === 'puzzleScore') return (await puzzleOf(m.day)).score(m.turn, m.encoded);
  const g = games.get(m.id);
  if (!g) throw new Error('no such game open');
  switch (m.op) {
    case 'state': return state(g);
    case 'preview': return previewOut(g.preview(Uint8Array.from(m.squares)));
    case 'play': {
      const exch = Uint8Array.from(m.exchanged);
      const score = g.play(m.encoded, exch, await botChoice(m.id, g, m.encoded, exch));
      return { score, state: state(g) };
    }
    case 'bot': {
      // Undefined: the bot claimed the end (it leads after the scoreless run, DESIGN §2).
      const c = g.bot_move(BigInt(m.seed));
      if (!c) return { claimed: true, state: state(g) };
      const { encoded, exchanged } = c;
      c.free();
      const score = g.play(encoded, exchanged, await botChoice(m.id, g, encoded, exchanged));
      return { encoded, exchanged, score, state: state(g) };
    }
    case 'claim': g.claim_end(); return state(g);
    case 'resign': g.resign(m.seat); return state(g);
    case 'luck': {
      // Shown after the game only (DESIGN §6b): the draws' luck from the module the game names (none: not shown), the
      // bots' sampling luck from this engine.
      const o = opened.get(m.id)!;
      const draw = o.acc ? seatSums((await accOf(accFor(o))).luck(g.luck_input())) : null;
      return { draw, sampling: [...g.sampling()].map(x => Math.round(x / 1000)) };
    }
    case 'check': {
      // Every even-luck choice re-steered on the module the game names (DESIGN §7c "are the bots rigged?").
      const o = opened.get(m.id)!;
      return o.acc && evenLuck(o.ruleset) ? (await accOf(accFor(o))).check(g.check_input()) satisfies Check : null;
    }
  }
}

self.onmessage = async (e: MessageEvent<{ n: number; req: Req }>) => {
  const { n, req } = e.data;
  try { self.postMessage({ n, ok: await handle(req) }); }
  // Refusals by the rules arrive as their number (crates/engine wasm.rs); a trap (a panic) or a stack overflow (it unwinds
  // past the module's own stack pointer; Firefox's InternalError) poisons the instance: fatal.
  catch (err) { self.postMessage({ n, err: typeof err === 'number' ? err : String((err as Error)?.message ?? err), fatal: err instanceof WebAssembly.RuntimeError || err instanceof RangeError || (err as Error)?.name === 'InternalError' }); }
};
