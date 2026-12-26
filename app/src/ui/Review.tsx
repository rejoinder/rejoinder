// Review's instant static pass (DESIGN §10, §6b), for bot and friend games alike: per move of mine the engine's best
// static move from the same position against mine, the best of the bots' (well-attested) words beside it when that
// differs (DESIGN §3), and each side's luck. After the game only.
import { createResource, Show } from 'solid-js';
import { labelOf, TILES, type Layout, type Tiles } from '../rules';

const word = (codes: number[], t: Tiles) => codes.map(c => labelOf(c, t)).join('');

/** What an encoded move did, read against the board after it: the new tiles and every word they formed (the main
 *  word and the cross words through new tiles). */
export function describe(enc: Uint8Array, board: Uint8Array, L: Layout, T: Tiles = TILES): { kind: 'place' | 'exchange' | 'pass'; cells: number[]; words: string[]; count: number } {
  if (enc[0] === 0) return { kind: 'pass', cells: [], words: [], count: 0 };
  if (enc[0] === 1) return { kind: 'exchange', cells: [], words: [], count: enc[1] };
  const C = L.cols, R = L.rows;
  const down = enc[0] === 3, row = enc[1], col = enc[2], len = enc[3];
  const tiles = [...enc.slice(4, 4 + len)];
  const at = (r: number, c: number) => r >= 0 && r < R && c >= 0 && c < C ? board[r * C + c] : 0;
  const run = (r: number, c: number, dr: number, dc: number) => {
    while (at(r - dr, c - dc)) { r -= dr; c -= dc; }
    const out: number[] = [];
    while (at(r, c)) { out.push(at(r, c)); r += dr; c += dc; }
    return out;
  };
  const cells = tiles.map((_, i) => (down ? row + i : row) * C + (down ? col : col + i)).filter((_, i) => tiles[i] !== 0);
  const main = run(row, col, down ? 1 : 0, down ? 0 : 1);
  const words = main.length > 1 ? [word(main, T)] : [];
  for (const cell of cells) {
    const cross = run(Math.floor(cell / C), cell % C, down ? 0 : 1, down ? 1 : 0);
    if (cross.length > 1) words.push(word(cross, T));
  }
  return { kind: 'place', cells, words, count: 0 };
}

/** The board after an encoded place move (the tiles it puts down; 0 = a square already holding one). */
export function after(board: Uint8Array | number[], enc: Uint8Array | number[], cols: number): Uint8Array {
  const out = Uint8Array.from(board);
  if (enc[0] >= 2) {
    const down = enc[0] === 3, len = enc[3];
    for (let i = 0; i < len; i++) if (enc[4 + i]) out[(down ? enc[1] + i : enc[1]) * cols + (down ? enc[2] : enc[2] + i)] = enc[4 + i];
  }
  return out;
}

/** crates/rules' Transcript (lp(opening racks in turn order) ×2 ‖ count ‖ (lp(move) ‖ lp(drawn) ‖ lp(returned))… ‖
 *  forfeit) replayed: each turn's position — the board and the mover's rack before it — and the move, in turn order
 *  (turn i is seat (starter + i) % 2). Rack codes 0 blank, 1.. letters; a designated blank on the board is 0x80 | letter. */
export function replay(t: Uint8Array, rows: number, cols: number): { turns: { board: number[]; rack: number[]; enc: number[]; drawn: number[]; returned: number[] }[]; racks: number[][] } {
  let i = 0;
  const varint = () => { let n = 0, k = 0; for (;;) { const b = t[i++]; n += (b & 0x7f) * 2 ** k; k += 7; if (!(b & 0x80)) return n; } };
  const bytes = () => { const n = varint(); const b = [...t.subarray(i, i + n)]; i += n; return b; };
  const racks = [bytes(), bytes()];
  const board = new Array<number>(rows * cols).fill(0);
  const out = [];
  for (let k = 0, n = varint(); k < n; k++) {
    const enc = bytes(), drawn = bytes(), returned = bytes();
    const rack = racks[k % 2];
    out.push({ board: [...board], rack: [...rack], enc, drawn, returned });
    const take = (c: number) => { const j = rack.indexOf(c); if (j >= 0) rack.splice(j, 1); };
    if (enc[0] >= 2) {
      const down = enc[0] === 3, len = enc[3];
      for (let x = 0; x < len; x++) {
        const c = enc[4 + x];
        if (!c) continue;
        board[(down ? enc[1] + x : enc[1]) * cols + (down ? enc[2] : enc[2] + x)] = c;
        take(c & 0x80 ? 0 : c);
      }
    } else if (enc[0] === 1) returned.forEach(take);
    rack.push(...drawn);
  }
  // (racks: what each seat holds at the end, in turn order — DESIGN §2's leftovers.)
  return { turns: out, racks };
}

/** One of my moves as review sees it: the position it was made from and what it was. */
export interface ReviewMove { board: number[]; rack: number[]; enc: number[]; exch?: number[]; kind: 'place' | 'exchange' | 'pass'; words: string[]; score: number; tiles: number }
type Valued = { encoded: Uint8Array; score: number; equity: number };
/** The engine worker's review of one position: the best overall and the best of the bots' words; mine valued alike. */
export type Reviewer = (m: ReviewMove) => Promise<{ best: Valued[]; mine: { equity: number; score: number } | null }>;

/** The "about even" band (DESIGN §6b: about one standard deviation of a game's margin after luck). 28 is the bots'
 *  measurement floor and PROBES.md expects at least 37 for humans; 37 until the tau human games calibrate it. */
export const ABOUT_EVEN = 37;
export const sign = (n: number) => (n > 0 ? '+' : '') + n;

export function Review(props: { moves: ReviewMove[]; review: Reviewer; layout: Layout; tiles?: Tiles; opp: string; luck?: { me: number; opp: number } | null; margin?: number }) {
  type Best = { text: string; score: number; bingo: boolean; same: boolean };
  const [rows] = createResource(async () => {
    const out: { mine: string; score: number; loss?: number; best: Best; attested?: Best; missed: boolean }[] = [];
    for (const h of props.moves) {
      // best[0]: the best overall; best[1]: the best of the bots' words, shown only when it differs. mine: my move
      // valued the same way (its equity loss; the best when it loses nothing).
      const r = await props.review(h);
      const both = r.best;
      if (!both[0]) continue;
      const lossOf = (equity: number) => r.mine ? Math.max(0, Math.round((equity - r.mine.equity) / 1000)) : undefined;
      const view = (c: Valued): Best => {
        const d = describe(c.encoded, after(h.board, c.encoded, props.layout.cols), props.layout, props.tiles);
        return { text: d.kind === 'place' ? d.words.join(', ') : d.kind === 'exchange' ? 'exchange' : 'pass', score: c.score, bingo: d.cells.length === 7, same: lossOf(c.equity) === 0 };
      };
      const sameEnc = (x: Uint8Array, y: Uint8Array) => x.length === y.length && x.every((v, i) => v === y[i]);
      const best = view(both[0]), attested = both[1] && !sameEnc(both[1].encoded, both[0].encoded) ? view(both[1]) : undefined;
      out.push({ mine: h.kind === 'place' ? h.words.join(', ') : h.kind, score: h.score, loss: lossOf(both[0].equity), best, attested, missed: best.bingo && h.tiles < 7 });
    }
    return out;
  });
  const line = (b: Best) => <>{b.text} {b.score}{b.bingo ? ' (bingo)' : ''}</>;
  const byWhom = (adj: number) => adj > 0 ? `you by ${adj}` : `${props.opp} by ${-adj}`;
  return (
    <details class="gap-top review"><summary>Go over the game</summary>
      <Show when={!rows.error} fallback={<p class="muted">The review couldn’t be made on this device.</p>}>
      <Show when={rows()} fallback={<p class="muted">Looking at your moves…</p>}>
        <Show when={props.luck}>{l => <p class="muted">Luck: you {sign(l().me)}, {props.opp} {sign(l().opp)} points{props.margin !== undefined ? ` · the margin after luck: ${props.margin ? byWhom(props.margin) : 'none'}` : ''}.</p>}</Show>
        <p class="muted">{rows()!.filter(r => r.missed).length ? `Missed bingos: ${rows()!.filter(r => r.missed).length}. ` : ''}Best by score and leave from the same position, and what each move gave up (−points of score and leave):</p>
        <ol class="history">{rows()!.map(r => (
          <li classList={{ missed: r.missed }}>You: {r.mine} {r.score}{r.best.same ? ' · the best' : <>{r.loss ? ` (−${r.loss})` : ''} · best: {line(r.best)}</>}{r.attested ? <> · {r.attested.same ? 'the best well-attested' : <>best well-attested: {line(r.attested)}</>}</> : ''}</li>
        ))}</ol>
      </Show>
      </Show>
    </details>
  );
}
