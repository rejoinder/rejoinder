// The rules data the app needs before any engine loads: Standard's tile set and the provisional board (DESIGN §2,
// §9.4), and the canonical ruleset encoding of Standard on them (crates/rules Ruleset::standard + encode). The engine's
// strict decoder accepts only bytes `encode` could have produced, so a mismatch here fails loudly at the first game,
// never silently.
// The shipped board: finalist A (DESIGN §2, §9.4), final round, no komi, ties standing.
import boardText from '../../data/board.txt?raw';
export const KOMI_HALVES = 0;

/** crates/rules STANDARD_TILES: label, blank label, count, score, vowel, 0, 0 — the blank first. */
export const STANDARD_TILES = '?\t?\t3\t0\t0\t0\t0\nA\ta\t9\t1\t1\t0\t0\nB\tb\t2\t4\t0\t0\t0\nC\tc\t2\t3\t0\t0\t0\nD\td\t4\t2\t0\t0\t0\nE\te\t12\t1\t1\t0\t0\nF\tf\t2\t4\t0\t0\t0\nG\tg\t3\t4\t0\t0\t0\nH\th\t3\t3\t0\t0\t0\nI\ti\t8\t1\t1\t0\t0\nJ\tj\t1\t10\t0\t0\t0\nK\tk\t1\t6\t0\t0\t0\nL\tl\t4\t2\t0\t0\t0\nM\tm\t2\t3\t0\t0\t0\nN\tn\t5\t1\t0\t0\t0\nO\to\t8\t1\t1\t0\t0\nP\tp\t2\t3\t0\t0\t0\nQ\tq\t1\t10\t0\t0\t0\nR\tr\t6\t1\t0\t0\t0\nS\ts\t5\t1\t0\t0\t0\nT\tt\t6\t1\t0\t0\t0\nU\tu\t3\t2\t1\t0\t0\nV\tv\t2\t6\t0\t0\t0\nW\tw\t2\t5\t0\t0\t0\nX\tx\t1\t8\t0\t0\t0\nY\ty\t2\t4\t0\t0\t0\nZ\tz\t1\t10\t0\t0\t0\n';

export interface Premium { word: number; letter: number }
export interface Layout { rows: number; cols: number; star: [number, number]; squares: Premium[] }

const SQUARES: Record<string, Premium> = {
  '~': { word: 4, letter: 1 }, '=': { word: 3, letter: 1 }, '-': { word: 2, letter: 1 }, '^': { word: 1, letter: 4 },
  '"': { word: 1, letter: 3 }, "'": { word: 1, letter: 2 }, ' ': { word: 1, letter: 1 }, '#': { word: 0, letter: 0 },
};

/** crates/rules' board format: "star R C" then one "|…|" line per row. */
export function parseLayout(text: string): Layout {
  const [head, ...rows] = text.trimEnd().split('\n');
  const [, r, c] = head.split(' ');
  const squares: Premium[] = [];
  for (const line of rows) for (const ch of line.slice(1, -1)) squares.push(SQUARES[ch] ?? SQUARES[' ']);
  return { rows: rows.length, cols: rows[0].length - 2, star: [Number(r), Number(c)], squares };
}

export const BOARD = boardText;
export const LAYOUT = parseLayout(boardText);

/** A tile set as crates/rules' tiles text gives it (label, blank label, count, score, …; the blank first): a game's own,
 *  from its ruleset (tilesOf), else this build's. Tile codes: rack 0 = blank, letters 1..; on the board a designated
 *  blank is 0x80 | letter, 0 is empty. */
export interface Tiles { labels: string[]; values: number[]; counts: number[] }
export function tileSet(text: string): Tiles {
  const rows = text.trim().split('\n').map(l => l.split('\t'));
  return { labels: rows.map(r => r[0]), values: rows.map(r => Number(r[3])), counts: rows.map(r => Number(r[2])) };
}
export const TILES = tileSet(STANDARD_TILES);
export const codeOf = (letter: string, t = TILES) => t.labels.indexOf(letter.toUpperCase());
export const labelOf = (code: number, t = TILES) => code & 0x80 ? t.labels[code & 0x7f] : t.labels[code];
export const valueOf = (code: number, t = TILES) => code & 0x80 ? 0 : t.values[code];

/** What this build plays (scripts/lexicon.mjs): files as "<sha256>/<file>" under /d/ — the word graph (the pin), the
 *  leave table, the vulgar and weak lists (the bots' vocabulary is derived from them and the graph's words, `bots` its
 *  hash), the notification blocklist, the tier file the rungs' vocabularies are derived from (`rungs`: each one's tier
 *  and its list's hash, by name: fam10, fam30, fam55, fam100) — the weak words' max length, the definitions' directory
 *  (shards defs-<AB>.tsv) and the daily-puzzle packs (`first`: day number, DESIGN §10). Empty without one. */
export interface Pack { pack: string; seq: number; first: number; days: number; graph: string }
export const LEXICON: { name: string; graph: string; bots: string; leaves: string; vulgar: string; weak: string; max: number; blocklist: string; defs: string; tiers: string; rungs: Record<string, { tier: number; hash: string } | undefined>; puzzles: Pack[] } =
  { name: '', graph: '', bots: '', leaves: '', vulgar: '', weak: '', max: 0, blocklist: '', defs: '', tiers: '', rungs: {}, puzzles: [], ...JSON.parse((import.meta.env.VITE_LEXICON as string | undefined) || '{}') };
/** A pinned path's content hash. */
export const shaOf = (path: string) => path.slice(0, 64);
/** This build's tables for the engine (engineWorker.ts Lex), with a leave table (a friend game's Offer may name another). */
export const buildLex = (leaves = LEXICON.leaves) => ({ graph: LEXICON.graph, bots: LEXICON.bots, leaves, vulgar: LEXICON.vulgar, weak: LEXICON.weak, max: LEXICON.max });

class W {
  b: number[] = [];
  u8(x: number) { this.b.push(x & 0xff); return this; }
  varint(v: number) { do { let x = v & 0x7f; v = Math.floor(v / 128); if (v) x |= 0x80; this.b.push(x); } while (v); return this; }
  raw(a: Uint8Array) { this.b.push(...a); return this; }
  bytes(a: Uint8Array) { return this.varint(a.length).raw(a); }
}

/** Ruleset::standard(board, lexicon) encoded: version 1, board, tiles, rack 7, bingo 40, exchange Standard, end
 *  FinalRound (1), 6 scoreless turns, live validation, lexicon (name, form Dawg = 0: lexicons ship as their word
 *  graph, pinned by its hash, DESIGN §3), komi (zigzag half points, 0), the draw rule — uniform, or `even` luck's
 *  TwoBlock (crates/rules ruleset.rs). */
export function standardRuleset(even = false, board = BOARD, lexName = LEXICON.name, graph = shaOf(LEXICON.graph), komi = KOMI_HALVES): Uint8Array {
  const t = new TextEncoder();
  const hash = Uint8Array.from(graph.match(/../g)!.map(h => parseInt(h, 16)));
  return Uint8Array.from(new W().u8(1).bytes(t.encode(board)).bytes(t.encode(STANDARD_TILES)).u8(7).varint(40).u8(0).u8(1).u8(6)
    .u8(0).bytes(t.encode(lexName)).u8(0).raw(hash).varint(komi >= 0 ? 2 * komi : -2 * komi - 1).u8(even ? 1 : 0).b);
}
/** A v1 ruleset's `n`th field after the version (lp: varint length, bytes), as text. */
function field(ruleset: Uint8Array, nth: number): string {
  let i = 1;
  for (let f = 0; ; f++) {
    let n = 0, k = 0;
    for (;;) { const b = ruleset[i++]; n += (b & 0x7f) * 2 ** k; k += 7; if (!(b & 0x80)) break; }
    if (f === nth) return new TextDecoder().decode(ruleset.subarray(i, i + n));
    i += n;
  }
}
/** A v1 ruleset's board (lp(layout text)) and tiles (lp(tiles text)) — a game's own, whatever this build plays. */
export const layoutOf = (ruleset: Uint8Array): Layout => parseLayout(field(ruleset, 0));
export const tilesOf = (ruleset: Uint8Array): Tiles => tileSet(field(ruleset, 1));
/** Even luck (DESIGN §6b): a v1 ruleset's last byte is its draw rule, 1 = TwoBlock. */
export const evenLuck = (ruleset: Uint8Array) => ruleset[0] === 1 && ruleset[ruleset.length - 1] === 1;

/** A refusal by the rules (REFUSAL), said for the case at hand: one line on a phone. */
export function refusal(code: number, tiles: number, empty: boolean): string {
  if (code === 6 && tiles === 1 && empty) return 'The first word needs at least two letters.';
  if (code === 7) return empty ? 'The first word must cover the star.' : 'Words must touch the tiles on the board.';
  return REFUSAL[code] ?? 'Not a valid placement.';
}
/** rules::Error numbers, for players. */
export const REFUSAL: Record<number, string> = {
  4: 'It isn’t your turn.', 5: 'Choose a letter for the blank.', 6: 'Tiles must be in one line, with no gaps.',
  7: 'Words must touch the tiles on the board.', 8: 'Not a word in this game’s list.',
  9: 'Those tiles aren’t on your rack.', 10: 'You can’t exchange that many tiles now.',
};
