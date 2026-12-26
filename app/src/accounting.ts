// The pinned luck accounting (DESIGN §6b; crates/engine src/accounting.rs on abi.rs): a glue-free module a game names by
// hash with its leave table, LOADed with the game's ruleset, word graph and leaves — review's luck, even luck's steering
// and its re-check, so both phones show the same numbers. Bytes in, status-first bytes out; this file only frames them.
import pinnedHash from '../../crates/engine/accounting.pinned?raw';

/** The module new games name (crates/engine/accounting.pinned; served at /e/<hash>/accounting.wasm.gz). */
export const ACCOUNTING = pinnedHash.trim();
export const accountingPath = (module: string) => `${module}/accounting.wasm.gz`;

const OP = { load: 1, luck: 2, steer: 3, check: 4 } as const;

export class AccountingError extends Error {
  /** accounting.rs Status: 1 malformed, 2 the rules refuse the transcript or move, 3 tables, 4 nothing loaded. */
  constructor(readonly status: number, op: number) { super(`accounting op ${op} failed with status ${status}`); }
}

interface Exports { memory: WebAssembly.Memory; alloc(len: number): number; call(op: number, ptr: number, len: number): bigint }

/** One instance LOADed with one game's tables; a trap discards the instance and the next call loads a fresh one. */
export class Accounting {
  private ex: Exports | null = null;
  constructor(private readonly module: WebAssembly.Module, private readonly tables: Uint8Array) {}

  private raw(ex: Exports, op: number, input: Uint8Array): Uint8Array {
    const p = ex.alloc(input.length);
    new Uint8Array(ex.memory.buffer, p, input.length).set(input);
    const r = ex.call(op, p, input.length);
    const out = new Uint8Array(ex.memory.buffer, Number(r & 0xffffffffn), Number(r >> 32n)).slice();
    if (out[0] !== 0) throw new AccountingError(out[0], op);
    return out.subarray(1);
  }

  /** Instantiates and LOADs (~1 s building the move generator's tables) unless done. */
  load(): Exports {
    if (this.ex) return this.ex;
    const ex = new WebAssembly.Instance(this.module, {}).exports as unknown as Exports;
    this.raw(ex, OP.load, this.tables);
    return this.ex = ex;
  }

  private call(op: number, input: Uint8Array): Uint8Array {
    try { return this.raw(this.load(), op, input); }
    catch (e) {
      if (e instanceof WebAssembly.RuntimeError) this.ex = null;
      throw e;
    }
  }

  /** Even luck's bit for the mover's draw (STEER's input as `steerInput` or the engine's `steer_input` frame it). */
  steer(input: Uint8Array): 0 | 1 { return this.call(OP.steer, input)[0] ? 1 : 0; }

  /** Each draw's luck, openings first: the drawing seat in turn order (0 the starter) and millipoints. */
  luck(input: Uint8Array): { seat: number; milli: number }[] {
    const rd = new Rd(this.call(OP.luck, input));
    return Array.from({ length: rd.varint() }, () => ({ seat: rd.u8(), milli: rd.i64() }));
  }

  /** Every even-luck choice re-steered (DESIGN §6b): how many were checked, and each turn whose choice differs with
   *  V(keep + block taken) − V(keep + block not taken), millipoints (above 0: the drawer took the better block). */
  check(input: Uint8Array): Check {
    const rd = new Rd(this.call(OP.check, input));
    const checked = rd.varint();
    const differ = Array.from({ length: rd.varint() }, () => { const turn = rd.varint(), z = rd.varint(); return { turn, gain: z % 2 ? -(z + 1) / 2 : z / 2 }; });
    return { checked, differ };
  }
}

export interface Check { checked: number; differ: { turn: number; gain: number }[] }

// ---- frames (accounting.rs: `lp` is a varint length then bytes) ----------------------------------------------------

function varint(out: number[], n: number) {
  while (n >= 0x80) { out.push((n % 0x80) | 0x80); n = Math.floor(n / 0x80); }
  out.push(n);
}
function frame(parts: (Uint8Array | number[] | { lp: Uint8Array })[]): Uint8Array {
  const out: number[] = [];
  for (const p of parts) {
    if ('lp' in p) { varint(out, p.lp.length); out.push(...p.lp); } else out.push(...p);
  }
  return Uint8Array.from(out);
}

/** LOAD's input: lp(ruleset) ‖ lp(lexicon, in the ruleset's form: the word graph) ‖ lp(leave table, unpacked). */
export const loadInput = (ruleset: Uint8Array, graph: Uint8Array, leaves: Uint8Array) => {
  const head: number[] = [];
  varint(head, ruleset.length); head.push(...ruleset); varint(head, graph.length);
  const mid: number[] = [];
  varint(mid, leaves.length);
  const out = new Uint8Array(head.length + graph.length + mid.length + leaves.length);
  out.set(head); out.set(graph, head.length); out.set(mid, head.length + graph.length); out.set(leaves, head.length + graph.length + mid.length);
  return out;
};
/** STEER's input from the referee's Steer reply: lp(move) ‖ lp(exchanged) ‖ lp(block 0) ‖ lp(block 1) ‖ lp(transcript) ‖ key. */
export const steerInput = (move: Uint8Array, exchanged: Uint8Array, blocks: [Uint8Array, Uint8Array], transcript: Uint8Array, key: Uint8Array) =>
  frame([{ lp: move }, { lp: exchanged }, { lp: blocks[0] }, { lp: blocks[1] }, { lp: transcript }, key]);
/** LUCK's input: lp(transcript) ‖ key. */
export const luckInput = (transcript: Uint8Array, key: Uint8Array) => frame([{ lp: transcript }, key]);
/** CHECK's input: LUCK's ‖ count ‖ (choice u8 ‖ lp(the block not taken))… per turn (the referee's Deal tail). */
export function checkInput(transcript: Uint8Array, key: Uint8Array, choices: { choice: number; other: Uint8Array }[]): Uint8Array {
  const n: number[] = [];
  varint(n, choices.length);
  return frame([{ lp: transcript }, key, n, ...choices.flatMap(c => [[c.choice], { lp: c.other }])]);
}

class Rd {
  private i = 0;
  constructor(private readonly b: Uint8Array) {}
  u8(): number { if (this.i >= this.b.length) throw new AccountingError(1, -1); return this.b[this.i++]; }
  varint(): number { let n = 0, m = 1, x; do { x = this.u8(); n += (x & 0x7f) * m; m *= 0x80; } while (x & 0x80); return n; }
  i64(): number { if (this.i + 8 > this.b.length) throw new AccountingError(1, -1); const v = new DataView(this.b.buffer, this.b.byteOffset + this.i, 8).getBigInt64(0, true); this.i += 8; return Number(v); }
}
