// The page's door to the engine worker (engineWorker.ts) and the local games' store. A bot game is the engine's
// record (ruleset hash, seed, seats, transcript) kept in IndexedDB after every turn; the engine re-checks it on open.
import * as db from './db';
import { hex, random, fetchBytes } from './util';
import { send } from './bus';
import type { Req, State, PreviewOut, PuzzleDay, Named } from './engineWorker';
import { ACCOUNTING } from './accounting';
import { standardRuleset, buildLex, LEXICON, BOARD, KOMI_HALVES, shaOf } from './rules';
import type { Lex } from './engineWorker';
import workerUrl from './engineWorker?worker&url';

export type { State, PreviewOut, PuzzleDay };

let w: Promise<Worker> | null = null;
let n = 0;
const pending = new Map<number, { res: (v: unknown) => void; rej: (e: unknown) => void }>();

/** The engine crashed (a wasm panic poisons its instance; a worker script error) or couldn't be loaded: its worker is gone,
 *  with its games. */
class EngineCrash extends Error {}
function crash(msg: string) {
  db.log({ ev: 'engine', msg: 'crashed: ' + String(msg).slice(0, 100) });
  for (const p of pending.values()) p.rej(new EngineCrash(msg));
  pending.clear();
  w?.then(x => x.terminate(), () => {});
  w = null;
}

/** (Its script is fetched first, into the browser's cache: fetchBytes gives up on a stalled request, so it can be asked for
 *  again. A worker's own request outlives the worker, and the next worker waits behind it — in Chrome 20 s.) */
function worker(): Promise<Worker> {
  return (w ??= fetchBytes(workerUrl).then(() => {
    const x = new Worker(workerUrl, { type: 'module' });
    x.onmessage = e => {
      if (e.data.log) { db.log({ ev: 'engine', msg: e.data.log }); return; }
      if (e.data.fatal) { crash(e.data.err); return; }
      const p = pending.get(e.data.n);
      if (!p) return;
      pending.delete(e.data.n);
      'err' in e.data ? p.rej(e.data.err) : p.res(e.data.ok);
    };
    x.onerror = e => crash(e.message || 'couldn’t load the engine');
    return x;
  }));
}

function send1<T>(req: Req): Promise<T> {
  return new Promise<T>((res, rej) => {
    const id = ++n;
    pending.set(id, { res: res as (v: unknown) => void, rej });
    // (Its script couldn't be fetched: every request waiting is told once.)
    worker().then(x => x.postMessage({ n: id, req }), e => { if (pending.has(id)) crash(String((e as Error)?.message ?? e)); });
  });
}

/** One request; a refusal by the rules rejects with its number (rules.ts REFUSAL), any other error with its message. A
 *  fresh worker (the old one crashed) has no games open: the game is reopened from its record and the request retried
 *  once. */
export async function call<T>(req: Req): Promise<T> {
  try { return await send1<T>(req); }
  catch (e) {
    if (!(e instanceof EngineCrash) && String(e) !== 'no such game open') throw e;
    if (req.op === 'open' || req.op === 'close' || !('id' in req) || !req.id) throw e instanceof EngineCrash ? e.message : e;
    const g = await loadGame(req.id);
    if (!g) throw e instanceof EngineCrash ? e.message : e;
    await send1({ op: 'open', id: g.id, seats: ['', ''], seed: '0', record: g.record, ruleset: g.ruleset, lex: g.lex, acc: g.acc });
    return send1<T>(req);
  }
}

/** Warms the engine for a bot game at `level`: its tables (`state` with no game) — word graphs are built on first use
 *  and cached. */
export const warm = (level: Level) => { const lex = lexFor(level); return lex ? call({ op: 'state', id: '', lex }).catch(() => {}) : Promise.resolve(); };

export interface LocalGame {
  id: string;
  /** The game's own rules and tables (a later build may play another board, komi or word list): the ruleset bytes,
   *  the board text and komi it encodes, and its tables (engineWorker.ts Lex). */
  ruleset: Uint8Array;
  board: string;
  komi: number;
  lex: Lex;
  /** My preferred rack order, as tile codes (kept across moves and reloads). */
  order?: number[];
  /** Tiles drafted on the board as [cell, boardCode] pairs (kept across closes and reloads). */
  draft?: [number, number][];
  bot: string;              // the engine's bot spec ("static")
  /** The sealed deal (DESIGN §7c): shown as its commitment during the game, revealed at the end. */
  seal?: { commit: string; secret: string; cut: string };
  /** The accounting it names (DESIGN §6b: every draw steered through it, its luck valued on it): module and leave
   *  table by hash, also in the seal's commitment. */
  acc?: Named;
  level: Level;             // which of BOTS (rungs may share a spec, not a vocabulary)
  /** Whether its result credits skill against its bot (DESIGN §6b; BOTS `credit`, as it began). */
  credit?: boolean;
  me: number;               // my seat (0 moves first)
  record: Uint8Array;
  created: number;
  updated: number;
  over: boolean;
  scores: number[];
  myTurn: boolean;
  last?: { seat: number; score: number; tiles: number[]; kind: 'place' | 'exchange' | 'pass'; words?: string[] };
  /** How it ended: resigned, out of tiles, claimed after the scoreless run (by me / by the bot), the turn cap. */
  end?: 'resigned' | 'out' | 'claimed' | 'claimed-bot' | 'cap';
  /** The moves so far (newest last). */
  history?: { seat: number; kind: 'place' | 'exchange' | 'pass'; words: string[]; score: number; board?: number[]; rack?: number[]; tiles?: number; enc?: number[]; exch?: number[] }[];
  /** This version couldn't open it (an earlier version's game): listed last, removable. */
  broken?: boolean;
  /** Each seat's luck as computed when the game ended (DESIGN §6b: a finished game's numbers never change): the
   *  draws' from the module it names (null: none), the bot's own sampling luck. */
  luck?: { draw: number[] | null; sampling: number[] };
  /** Its even-luck choices re-steered once it ended (the accounting's CHECK): how many, and the turns that differ. */
  check?: { checked: number; differ: { turn: number; gain: number }[] };
}

/** The next bot game's sealed secret and its commitment (made ahead of the tap; a finished game shows the next one),
 *  which names the accounting the game will steer and value its draws with (DESIGN §7c, §6b). */
export async function nextSeal(): Promise<{ secret: string; commit: string; acc: Named }> {
  const acc = { module: ACCOUNTING, leaves: shaOf(LEXICON.leaves) };
  const have = await db.kv.get<{ secret: string; commit: string; acc?: Named }>('nextSeal');
  if (have?.acc && have.acc.module === acc.module && have.acc.leaves === acc.leaves) return have as { secret: string; commit: string; acc: Named };
  const secret = hex(random(32));
  const s = { secret, commit: await commitOf(secret, acc), acc };
  await db.kv.set('nextSeal', s);
  return s;
}

const sha256 = async (s: string) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))));
/** A seal's commitment: SHA-256 of the secret, the accounting module's hash and the leave table's, ':'-joined (hex). */
const commitOf = (secret: string, acc: Named) => sha256(`${secret}:${acc.module}:${acc.leaves}`);
/** A sealed deal's seed (decimal u64): the first 8 bytes of SHA-256(secret ‖ cut), both hex. */
export const sealedSeed = async (s: { secret: string; cut: string }) => BigInt('0x' + (await sha256(s.secret + s.cut)).slice(0, 16)).toString();
/** Whether a revealed seal holds: the secret and the named accounting match its commitment and the game's record
 *  replays under its seed (the engine re-deals every draw from the seed when it restores a record). */
export async function checkSeal(g: LocalGame): Promise<boolean> {
  if (!g.seal || !g.acc || await commitOf(g.seal.secret, g.acc) !== g.seal.commit) return false;
  return call<boolean>({ op: 'sealed', record: g.record, ruleset: g.ruleset!, lex: g.lex!, seed: await sealedSeed(g.seal) });
}

/** A random u64, decimal (the engine's game and bot seeds). */
export const seed = () => { const b = new Uint32Array(2); crypto.getRandomValues(b); return (BigInt(b[0]) << 32n | BigInt(b[1])).toString(); };

/** The bots on the new-game screen, levels 1 to 8 as Lichess numbers its computer's (a scale players read without
 *  words that could rank either way), weakest first (DESIGN §14; PROBES.md 2026-12-25 "Re-calibrated", Final Round,
 *  komi 0, even luck): Limited bots on the familiarity list's first 10,000 and 30,000 words, then the static bot on its
 *  first 30,000, 55,000 and 100,000 and on the bots' vocabulary — each step won ~85–88% of games (self-play means
 *  239 → 449) — each a spec and its own vocabulary, kept with the game by hash; `level` is what a game records.
 *  `credit`: the result credits skill against it (DESIGN §6b): only where taking luck out at β = 1 removes noise under
 *  either draw rule — the bot's fitted β 0.75 / 0.80 and 0.96 / 1.02 under even luck / uniform draws (the same PROBES
 *  entry); levels 5 and 6's 0.30 / 0.53 and 0.47 / 0.63 would credit only with even luck off, for little. */
export const BOTS = [
  { level: 'easiest', name: 'Level 1', spec: 'limited8/500/100', vocab: 'fam10', credit: false },
  { level: 'evenEasier', name: 'Level 2', spec: 'limited8/0/250', vocab: 'fam10', credit: false },
  { level: 'easier', name: 'Level 3', spec: 'limited8/0/225', vocab: 'fam30', credit: false },
  { level: 'easy', name: 'Level 4', spec: 'limited8/0/475', vocab: 'fam30', credit: false },
  { level: 'gentle', name: 'Level 5', spec: 'static', vocab: 'fam30', credit: false },
  { level: 'medium', name: 'Level 6', spec: 'static', vocab: 'fam55', credit: false },
  { level: 'tough', name: 'Level 7', spec: 'static', vocab: 'fam100', credit: true },
  { level: 'strong', name: 'Level 8', spec: 'static', vocab: 'bots', credit: true },
] as const;
export type Level = typeof BOTS[number]['level'];
/** A new player's bot (DESIGN §14: the static one averages ~450 against players' 320–370). */
const DEFAULT_LEVEL: Level = 'gentle';
const byLevel = (level: string | null) => BOTS.find(b => b.level === level);
/** A bot game's bot, by its level (a level no longer offered: a new player's). */
export const botOf = (g: Pick<LocalGame, 'level'>) => byLevel(g.level) ?? byLevel(DEFAULT_LEVEL)!;
/** The level last played (the new-game screen's), else a new player's. */
export const lastLevel = (): Level => byLevel(localStorage.getItem('botLevel'))?.level ?? DEFAULT_LEVEL;
/** Whether a finished game's result credits skill against its bot. */
export const credited = (g: Pick<LocalGame, 'credit'>) => !!g.credit;

/** The tables a bot game at `level` plays with, or null where this build has none: its rung's vocabulary in its own
 *  fields — lex.bots stays the list's bots' vocabulary, which review's "well-attested" reads in every game, after any
 *  lexicon update too. */
function lexFor(level: Level): Lex | null {
  const b = byLevel(level)!;
  if (!LEXICON.graph || !LEXICON.leaves || !LEXICON.bots) return null;
  if (b.vocab === 'bots') return buildLex();
  const rung = LEXICON.rungs[b.vocab];
  return rung && LEXICON.tiers ? { ...buildLex(), rung: rung.hash, tiers: LEXICON.tiers, tier: rung.tier } : null;
}

/** `me`: my seat (0 moves first; random when unset — "Play again" alternates, DESIGN §2); `even`: even luck (DESIGN
 *  §6b: the default for bot games too). */
export async function newBotGame(level: Level, seat?: number, even = true): Promise<string> {
  const id = 'b' + crypto.randomUUID().replace(/-/g, '').slice(0, 20);
  const me = seat ?? (Math.random() < 0.5 ? 0 : 1);
  const b = byLevel(level)!;
  const seats: [string, string] = me === 0 ? ['', b.spec] : [b.spec, ''];
  const lex = lexFor(level);
  if (!lex) throw 'unavailable';
  const ruleset = standardRuleset(even);
  // DESIGN §7c "are the bots rigged?": the deal is sealed ahead of the tap — a secret committed by its hash (nextSeal;
  // shown on Home and before "Play again") — and the player's cut is the tap's time, to the second shown (milliseconds
  // would leave a rigged build hundreds of cuts to choose from); both are shown once it's over, so anyone can recompute.
  const next = await nextSeal();
  await db.kv.del('nextSeal');
  const seal = { secret: next.secret, commit: next.commit, cut: String(Math.floor(Date.now() / 1000) * 1000) };
  const s = await call<State>({ op: 'open', id, seats, seed: await sealedSeed(seal), ruleset, lex, acc: next.acc });
  await save({ id, ruleset, board: BOARD, komi: KOMI_HALVES, lex, bot: b.spec, level, credit: b.credit, me, seal, acc: next.acc, record: s.record, created: Date.now(), updated: Date.now(), over: s.over, scores: s.scores, myTurn: s.toMove === me });
  // Kept from eviction from the first game on Chromium (no prompt there; Firefox asks, so it waits for a finished game).
  if (!/Firefox\//.test(navigator.userAgent)) navigator.storage?.persist?.().catch(() => {});
  return id;
}

/** A game's record stored, its rack order and draft as they are in the database now (the board writes those itself): the
 *  draft gone once my turn or the game ends — as a friend game's (apply.ts keep). */
export async function save(g: LocalGame): Promise<LocalGame> {
  const saved = (await db.update<LocalGame>('local', g.id, c => ({
    ...g, order: c?.order ?? g.order, draft: g.over || (c?.myTurn && !g.myTurn) ? undefined : c?.draft,
  }), true))!;
  send({ t: 'changed', game: g.id });
  return saved;
}

export const loadGame = (id: string) => db.get<LocalGame>('local', id);
export const allGames = () => db.all<LocalGame>('local');

export function openGame(g: LocalGame): Promise<State> {
  return call<State>({ op: 'open', id: g.id, seats: ['', ''], seed: '0', record: g.record, ruleset: g.ruleset, lex: g.lex, acc: g.acc });
}

/** Why a saved game can't open, for players: refused by the rules (1 malformed, 2 another ruleset, 9/11 its draws) or
 *  its tables missing — an earlier version's game either way. (The app's own files missing is a deploy's doing, not the
 *  game's: a reload mends it.) */
export const openError = (e: unknown) => typeof e === 'number' || /^(?!\/assets\/).*(missing|404)/.test(String(e))
  ? 'This game was made by an earlier version of Rejoinder, which this one can’t open.' : 'This game couldn’t be opened (' + String(e) + ').';
