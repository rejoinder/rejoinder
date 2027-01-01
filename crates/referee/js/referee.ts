// Loader for the referee (crates/referee): fetch + WebAssembly.instantiate, then bytes-in/bytes-out calls. No glue and
// no imports, so it runs the same in pages, workers and service workers. Op codes and byte formats are the doc
// comments of `Op` in crates/referee/src/ops.rs; the helpers below cover each op once.
//
// One module per protocol version, pinned by content hash under /e/<hash>/ (DESIGN §4): every game runs on its own
// version's module, and these helpers speak to all of them — an op's number and layout never change once shipped (a
// newer op on an older module fails with Status.UnknownOp). Route by `protocolVersion`: an Offer and a state blob both
// begin with their version.

export class RefereeError extends Error {
  readonly status: number;
  readonly op: number;
  /** Preview's refusal: the crates/rules Error code (5 tile, 6 placement, 7 not connected), with status 9. */
  readonly rule?: number;
  constructor(status: number, op: number, rule?: number) {
    super(`referee op ${op} failed with status ${status}${rule ? ` (rule ${rule})` : ''}`);
    this.status = status;
    this.op = op;
    this.rule = rule;
  }
}

/** Status codes (crates/referee/src/lib.rs `Error`); what each op answers with is in its ops.rs doc. */
export const Status = {
  Malformed: 1, BadKey: 2, BadSignature: 3, BadMac: 4, UnknownVersion: 5, BadLength: 6, OutOfOrder: 7, Illegal: 8,
  RulesReject: 9, UnknownOp: 10, Missing: 11, Clock: 14,
} as const;

type Exports = {
  memory: WebAssembly.Memory;
  alloc(len: number): number;
  call(op: number, ptr: number, len: number): bigint;
};

/** Chrome and Edge before 115 refuse to compile or instantiate a module over 4 KB synchronously on a page's main thread
 * (asked once with an empty 5 KB module via a custom section). */
let noSync: boolean | undefined;
function refusesSync(): boolean {
  if (noSync !== undefined) return noSync;
  const m = new Uint8Array(5008);
  m.set([0, 97, 115, 109, 1, 0, 0, 0, 0, 133, 39]);
  try { new (WebAssembly.Module as unknown as new (b: BufferSource) => WebAssembly.Module)(m); return noSync = false; } catch (e) { return noSync = e instanceof RangeError; }
}

export class Referee {
  readonly module: WebAssembly.Module;
  private readonly ahead: Exports[];
  private ex: Exports | null = null;
  private words: Uint8Array | null = null;
  private wordsHash: Uint8Array | null = null;

  private constructor(module: WebAssembly.Module, ahead: Exports[] = []) {
    this.module = module;
    this.ahead = ahead;
  }

  private async makeAhead(): Promise<void> {
    while (this.ahead.length < 2) this.ahead.push((await WebAssembly.instantiate(this.module, {})).exports as unknown as Exports);
  }

  /** A module's bytes (fetched, or the service worker's cache), checked against `sha256` — its content hash (hex), the
   * /e/<hash>/ it's pinned under in the manifest — then compiled; a module that doesn't match is refused. Every game
   * runs on a checked module. */
  static async fromBytes(bytes: BufferSource, sha256: string): Promise<Referee> {
    if (hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))) !== sha256) {
      throw new Error("referee module hash mismatch");
    }
    const r = new Referee(await WebAssembly.compile(bytes));
    if (refusesSync()) await r.makeAhead();
    return r;
  }

  /** Raw call: returns the op's output or throws RefereeError. A trap (WebAssembly.RuntimeError) discards the
   * instance — the next call starts a fresh one — and is rethrown. A trap isn't a verdict (it can depend on the
   * device): retry once, then keep the event pending (no ack, no blame) and offer "Report a problem". */
  call(op: number, input: Uint8Array): Uint8Array {
    const ex = this.ex ?? this.instantiate();
    try {
      // alloc starts a call (it discards earlier buffers), so nothing needs freeing afterwards.
      const p = ex.alloc(input.length);
      if (p === 0) throw new WebAssembly.RuntimeError("referee out of memory");
      new Uint8Array(ex.memory.buffer, p, input.length).set(input);
      const r = ex.call(op, p, input.length);
      const out = new Uint8Array(ex.memory.buffer, Number(r & 0xffffffffn), Number(r >> 32n)).slice();
      if (out[0] !== 0) throw new RefereeError(out[0], op);
      return out.subarray(1);
    } catch (e) {
      if (e instanceof WebAssembly.RuntimeError) this.ex = null;
      throw e;
    }
  }

  private instantiate(): Exports {
    const made = this.ahead.pop();
    if (made) this.makeAhead().catch(() => {});
    const ex = made ?? new WebAssembly.Instance(this.module, {}).exports as unknown as Exports;
    this.ex = ex;
    if (this.words) {
      try { this.wordsHash = this.call(op.loadWordList, this.words).slice(); }
      catch (e) { this.ex = null; throw e; }
    }
    return ex;
  }

  /** Keeps a lexicon's bytes resident (ops.rs LoadWordList: the word graph, or a word list, in the form the game's
   * ruleset names; the view's `lexicon` hash); reloaded into any fresh instance. One lexicon per Referee: use
   * `withLexicon` to serve games on several. */
  setWordList(text: Uint8Array): Uint8Array {
    if (this.words) throw new Error("this Referee already holds a word list");
    this.words = text;
    if (this.ex) this.wordsHash = this.call(op.loadWordList, text).slice();
    else this.instantiate();
    return this.wordsHash!;
  }

  /** Gives the instance's memory back (a Rebuild under a flood can take tens of MiB, kept for the instance's
   * life): the next call instantiates afresh from the compiled module and reloads the resident lexicon. */
  reset(): void {
    this.ex = null;
    for (const r of this.lexicons.values()) r.reset();
  }

  private lexicons = new Map<string, Referee>();
  /** The Referee whose resident lexicon is `hash` (hex: a game view's `lexicon`), over this same compiled module,
   * cached; `bytes` loads it the first time. One module serves games pinned to different lexicons side by side (a
   * lexicon update mints no protocol version; games in progress finish on theirs). */
  withLexicon(hash: string, bytes: () => Uint8Array): Referee {
    let r = this.lexicons.get(hash);
    if (!r) {
      r = new Referee(this.module, this.ahead);
      if (hex(r.setWordList(bytes())) !== hash) throw new Error("lexicon bytes don't match their hash");
      this.lexicons.set(hash, r);
    }
    return r;
  }
}

// ---- byte helpers -------------------------------------------------------------------------------------------------

const te = new TextEncoder();
const td = new TextDecoder();

export class W {
  private buf = new Uint8Array(256);
  private n = 0;
  private room(k: number): void {
    if (this.n + k <= this.buf.length) return;
    const b = new Uint8Array(Math.max(this.buf.length * 2, this.n + k));
    b.set(this.buf.subarray(0, this.n));
    this.buf = b;
  }
  u8(v: number): this { this.room(1); this.buf[this.n++] = v & 0xff; return this; }
  raw(b: Uint8Array): this { this.room(b.length); this.buf.set(b, this.n); this.n += b.length; return this; }
  varint(v: number | bigint): this {
    // Times are integer ms: a corrected clock (a round-trip midpoint) may come fractional.
    let n = typeof v === "number" ? BigInt(Math.floor(v)) : v;
    if (n < 0n) throw new RangeError("varint < 0");
    for (;;) {
      const b = Number(n & 0x7fn);
      n >>= 7n;
      if (n === 0n) return this.u8(b);
      this.u8(b | 0x80);
    }
  }
  bytes(b: Uint8Array): this { return this.varint(b.length).raw(b); }
  str(s: string): this { return this.bytes(te.encode(s)); }
  done(): Uint8Array { return this.buf.slice(0, this.n); }
}

export class R {
  private p = 0;
  readonly b: Uint8Array;
  constructor(b: Uint8Array) { this.b = b; }
  take(n: number): Uint8Array {
    if (this.p + n > this.b.length) throw new RangeError("short referee output");
    const s = this.b.subarray(this.p, this.p + n);
    this.p += n;
    return s;
  }
  u8(): number { return this.take(1)[0]; }
  varint(): number {
    let v = 0n, s = 0n;
    for (;;) { const b = this.u8(); v |= BigInt(b & 0x7f) << s; s += 7n; if (b < 0x80) return Number(v); }
  }
  zigzag(): number { const v = this.varint(); return v % 2 === 0 ? v / 2 : -(v + 1) / 2; }
  bytes(): Uint8Array { return this.take(this.varint()).slice(); }
  id(): Uint8Array { return this.take(32).slice(); }
  rest(): Uint8Array { return this.take(this.b.length - this.p).slice(); }
  /** Whether bytes remain: read a field a later module appends only when it's there (older modules' outputs are
   * shorter — the stable ABI, crates/referee/src/ops.rs). */
  more(): boolean { return this.p < this.b.length; }
}

/** The protocol version an Offer or a state blob belongs to (its leading LEB128 varint): which module runs it. */
export const protocolVersion = (bytes: Uint8Array): number => new R(bytes).varint();

export const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
export const unhex = (s: string): Uint8Array => Uint8Array.from(s.match(/../g) ?? [], (h) => parseInt(h, 16));
const cat = (...a: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(a.reduce((n, x) => n + x.length, 0));
  let i = 0;
  for (const x of a) { out.set(x, i); i += x.length; }
  return out;
};

export const op = {
  publicKey: 1, info: 2, conversationKey: 3, nip44Encrypt: 4, nip44Decrypt: 5, nostrSign: 6, nostrVerify: 7,
  friendKeys: 9, selfTag: 10, selfKey: 11, storeKey: 12, preview: 13, identityFromPhrase: 14, linkId: 15, linkKeys: 16,
  offer: 20, readOffer: 21, accept: 22, apply: 23, move: 24, declare: 25, view: 26, note: 27, events: 29,
  loadWordList: 30, rebuild: 31, check: 32, deal: 33, ack: 34, gameTag: 36, join: 37, share: 38, expand: 39, published: 40,
  steer: 41, record: 42, discard: 43, delete: 44, stub: 45,
} as const;

// ---- Nostr and NIP-44 ---------------------------------------------------------------------------------------------

export type NostrEvent = { id: string; pubkey: string; created_at: number; kind: number; tags: string[][]; content: string; sig: string };
export type Unsigned = { created_at: number; kind: number; tags: string[][]; content: string };

function fields(e: Unsigned): Uint8Array {
  const w = new W().varint(e.created_at).varint(e.kind).varint(e.tags.length);
  for (const t of e.tags) { w.varint(t.length); for (const s of t) w.str(s); }
  return w.str(e.content).done();
}

const okHex = (s: unknown, n: number) => typeof s === "string" && s.length === 2 * n && /^[0-9a-f]*$/.test(s);
const okUint = (n: unknown, max: number) => Number.isSafeInteger(n) && (n as number) >= 0 && (n as number) <= max;

/** A relay event in the referee's binary form (id ‖ sig ‖ pubkey ‖ fields); throws TypeError on malformed JSON. */
export function encodeEvent(e: NostrEvent): Uint8Array {
  if (!okHex(e.id, 32) || !okHex(e.sig, 64) || !okHex(e.pubkey, 32) || !okUint(e.created_at, Number.MAX_SAFE_INTEGER) || !okUint(e.kind, 0xffff)
    || !Array.isArray(e.tags) || !e.tags.every((t) => Array.isArray(t) && t.every((s) => typeof s === "string")) || typeof e.content !== "string") {
    throw new TypeError("not a Nostr event");
  }
  return cat(unhex(e.id), unhex(e.sig), unhex(e.pubkey), fields(e));
}

const json = (b: Uint8Array): NostrEvent => JSON.parse(td.decode(b));

/** The protocol version this module creates and plays games of, and its game events' kind (read it from here). */
export function info(r: Referee): { version: number; kind: number } {
  const rd = new R(r.call(op.info, new Uint8Array()));
  return { version: rd.varint(), kind: rd.varint() };
}
export const publicKey = (r: Referee, sk: Uint8Array) => r.call(op.publicKey, sk);
export const conversationKey = (r: Referee, sk: Uint8Array, pk: Uint8Array) => r.call(op.conversationKey, cat(sk, pk));
/** `nonce`: 32 bytes from crypto.getRandomValues. */
export const nip44Encrypt = (r: Referee, key: Uint8Array, nonce: Uint8Array, plaintext: string) =>
  td.decode(r.call(op.nip44Encrypt, cat(key, nonce, te.encode(plaintext))));
export const nip44Decrypt = (r: Referee, key: Uint8Array, payload: string) =>
  td.decode(r.call(op.nip44Decrypt, cat(key, te.encode(payload))));
/** `aux`: 32 random bytes (BIP-340 auxiliary randomness). For the app's own events (self-index, backup). */
export const nostrSign = (r: Referee, sk: Uint8Array, aux: Uint8Array, e: Unsigned): NostrEvent =>
  json(r.call(op.nostrSign, cat(sk, aux, fields(e))));
/** False for anything that isn't a valid, correctly signed event, including malformed relay JSON. */
export function nostrVerify(r: Referee, e: NostrEvent): boolean {
  try {
    r.call(op.nostrVerify, encodeEvent(e));
    return true;
  } catch (x) {
    if (x instanceof RefereeError || x instanceof RangeError || x instanceof TypeError) return false;
    throw x;
  }
}
/** ops.rs FriendKeys: `conv`, this player's sending `sk`, and its `pk` to announce inside the friendship's setup. */
export function friendKeys(r: Referee, identity: Uint8Array, friend: Uint8Array): { conv: Uint8Array; sk: Uint8Array; pk: Uint8Array } {
  const o = r.call(op.friendKeys, cat(identity, friend));
  return { conv: o.slice(0, 32), sk: o.slice(32, 64), pk: o.slice(64, 96) };
}
/** ops.rs IdentityFromPhrase: `seed` the 11-byte phrase seed (the passkey's user.id). */
export function identityFromPhrase(r: Referee, seed: Uint8Array): { sk: Uint8Array; pk: Uint8Array } {
  const o = r.call(op.identityFromPhrase, seed);
  return { sk: o.slice(0, 32), pk: o.slice(32, 64) };
}
/** `label` names the use: "game" with the game id (self-index d tag), "topic" / "link" with a counter (the player's
 * push topic and link topic; the counter rotates them). */
export const selfTag = (r: Referee, identity: Uint8Array, label: string, data: Uint8Array) => r.call(op.selfTag, cat(identity, new W().str(label).done(), data));
export const selfKey = (r: Referee, identity: Uint8Array) => r.call(op.selfKey, identity);
/** The key that signs self-index records (so relays can't tie the identity's update times to its games). */
export function storeKey(r: Referee, identity: Uint8Array): { sk: Uint8Array; pk: Uint8Array } {
  const o = r.call(op.storeKey, identity);
  return { sk: o.slice(0, 32), pk: o.slice(32, 64) };
}
/** One word a placement forms; its `score` excludes the all-tiles bonus. */
export type PreviewWord = { down: boolean; row: number; col: number; tiles: Uint8Array; label: string; score: number; valid: boolean };
/** ops.rs Preview (the word list loaded): `ruleset` and `board` from the view, squares as [row, col, board code];
 * the move's `score` is its words' plus `bonus` (show `score`). A placement the rules refuse throws RefereeError 9
 * with `rule`, the rules' code (as the engine's preview throws). */
export function preview(r: Referee, ruleset: Uint8Array, board: Uint8Array, squares: [number, number, number][]): { move: Uint8Array; score: number; bonus: number; words: PreviewWord[] } {
  const w = new W().bytes(ruleset).bytes(board).varint(squares.length);
  for (const [row, col, code] of squares) w.u8(row).u8(col).u8(code);
  const rd = new R(r.call(op.preview, w.done()));
  const rule = rd.u8();
  if (rule) throw new RefereeError(9, op.preview, rule);
  const move = rd.bytes(), score = rd.varint(), bonus = rd.varint();
  const words = Array.from({ length: rd.varint() }, () => ({
    down: rd.u8() === 1, row: rd.u8(), col: rd.u8(), tiles: rd.bytes(), label: td.decode(rd.bytes()), score: rd.varint(), valid: rd.u8() === 1,
  }));
  return { move, score, bonus, words };
}

// ---- games --------------------------------------------------------------------------------------------------------

/** A move in crates/rules' encoding: pass, exchange of the listed rack codes, or a place along a row (`down` false) or
 * column from (row, col), `tiles` the board codes per square (0 = already occupied, 0x80 | t for a blank as t). */
export type Move = { pass: true } | { exchange: number[] } | { place: { down: boolean; row: number; col: number; tiles: number[] } };
export function encodeMove(m: Move): Uint8Array {
  if ("pass" in m) return Uint8Array.of(0);
  if ("exchange" in m) return Uint8Array.of(1, m.exchange.length);
  const p = m.place;
  return new W().u8(p.down ? 3 : 2).u8(p.row).u8(p.col).bytes(Uint8Array.from(p.tiles)).done();
}
/** A played move from the view (an exchange shows only its count). */
export type PlayedMove = { pass: true } | { exchanged: number } | { place: { down: boolean; row: number; col: number; tiles: number[] } };
export function decodeMove(b: Uint8Array): PlayedMove {
  if (b[0] === 0) return { pass: true };
  if (b[0] === 1) return { exchanged: b[1] };
  const rd = new R(b.subarray(1));
  return { place: { down: b[0] === 3, row: rd.u8(), col: rd.u8(), tiles: Array.from(rd.bytes()) } };
}

/** Durations in ms; v1's clock is correspondence only (ops.rs `tc`). The default 3 days per move + 7-day bank:
 * { limit: 3 d, bank: 7 d }; untimed: { limit: 0, bank: 0 }. The bank is never refilled. */
export type TimeControl = { limit: number; bank: number };
const writeTc = (w: W, t: TimeControl) => w.varint(t.limit).varint(t.bank);
const readTc = (rd: R): TimeControl => ({ limit: rd.varint(), bank: rd.varint() });

/** View flags (crates/referee/src/game.rs `flag`). `held`: an event waits for one it builds on, a cap pushed one out
 * (held, or a sibling in a flood) and it hasn't been given again, or `rebuild` deferred one dated ahead — once per
 * open, fetch the game's events and `rebuild` with them, the word list loaded (ops.rs View: when it stays). `had`: she
 * is known to have my newest events and a finished game's end (her ack of each, or an event of hers built on it): once
 * the game is over, Forget me may `deleteEvents`. */
export const Flag = {
  unchecked: 1, claimable: 4, abortMine: 8, abortTheirs: 16, provisional: 32, held: 64, endMine: 128,
  endTheirs: 256, mayEnd: 512, had: 1024,
} as const;
/** The game's end (ops.rs Terminal): `end` 0 rules, 1 resigned, 2 timeout, 3 abort, 4 surplus, 5 switched, 6 claimed
 * after the scoreless turns, 7 agreed to end now, 8 the turn cap (6–8: scores stand); seats 0 inviter, 1 taker, 2 none.
 * `provisional`: a claimed timeout the mover hasn't conceded — an in-time move can still resume the game (the mover
 * is still to move; Deal is closed): show it as a claim, not a result. */
export type Terminal = { end: number; seat: number; winner: number; scores: [number, number]; margin: number; provisional: boolean };
/** Times: `createdAt` unix seconds (Nostr's), `receivedAt` ms — as everywhere in this file: created/expires/headTime
 * seconds, every other time (now, deadline, acked, banks, received) ms. */
export type Played = { seat: number; move: Uint8Array; returned: Uint8Array; word: string; score: number; createdAt: number; receivedAt: number; id: Uint8Array };
export type View = {
  version: number; me: number; offerId: Uint8Array; gameId: Uint8Array; keys: [Uint8Array, Uint8Array]; identities: [Uint8Array, Uint8Array];
  /** `headTime`: the head's signing time, unix seconds. */
  seq: number; head: Uint8Array; headTime: number; starter: number; toMove: number; flags: number;
  bag: number; rackCounts: [number, number]; rack: number[]; scores: [number, number]; board: Uint8Array;
  /** ms. */
  banks: [number, number];
  /** ms; see ops.rs View (0 none). */
  deadline: number;
  terminal: Terminal | null;
  lexicon: Uint8Array; ruleset: Uint8Array;
  /** `expires`: the Offer's, unix seconds. */
  first: number; tc: TimeControl; expires: number; terms: [Uint8Array, Uint8Array]; moves: Played[];
  /** While the opponent is to move: the earliest receipt its acks stated for this player's last move. */
  acked: number | null;
  /** The Offer's signing time (unix s); query Accepts with `since: created − 1 h` (one may be dated an hour before). */
  created: number;
  /** Half-points to the taker at the end (negative: to the inviter). */
  handicap: number;
  /** The ruleset's komi (half-points to the second player). */
  komi: number;
  /** Order one Offer's games by (key, id), the earliest first (ops.rs View). */
  accept: { id: Uint8Array; key: number } | null;
};
function readView(rd: R): View {
  const version = rd.varint(), me = rd.u8(), offerId = rd.id(), gameId = rd.id();
  const keys: [Uint8Array, Uint8Array] = [rd.id(), rd.id()];
  const identities: [Uint8Array, Uint8Array] = [rd.id(), rd.id()];
  const seq = rd.varint(), head = rd.id(), headTime = rd.varint(), starter = rd.u8(), toMove = rd.u8(), flags = rd.varint();
  const bag = rd.varint();
  const rackCounts: [number, number] = [rd.varint(), rd.varint()];
  const rack = Array.from(rd.bytes());
  const scores: [number, number] = [rd.zigzag(), rd.zigzag()];
  const board = rd.bytes();
  const banks: [number, number] = [rd.zigzag(), rd.zigzag()];
  const deadline = rd.varint();
  const terminal = rd.u8() ? { end: rd.u8(), seat: rd.u8(), winner: rd.u8(), scores: [rd.zigzag(), rd.zigzag()] as [number, number], margin: rd.zigzag(), provisional: (flags & Flag.provisional) !== 0 } : null;
  const lexicon = rd.id(), ruleset = rd.bytes(), first = rd.u8(), tc = readTc(rd), expires = rd.varint();
  const terms: [Uint8Array, Uint8Array] = [rd.bytes(), rd.bytes()];
  const moves = Array.from({ length: rd.varint() }, () => ({
    seat: rd.u8(), move: rd.bytes(), returned: rd.bytes(), word: td.decode(rd.bytes()), score: rd.varint(), createdAt: rd.varint(),
    receivedAt: rd.varint(), id: rd.id(),
  }));
  const acked = rd.u8() ? rd.varint() : null;
  const created = rd.varint(), handicap = rd.zigzag(), komi = rd.zigzag();
  const accept = rd.u8() ? { id: rd.id(), key: rd.varint() } : null;
  return { version, me, offerId, gameId, keys, identities, seq, head, headTime, starter, toMove, flags, bag, rackCounts, rack, scores, board, banks, deadline, terminal, lexicon, ruleset, first, tc, expires, terms, moves, acked, created, handicap, komi, accept };
}

/** A state change: the new state and the event to publish. */
export type Step = { state: Uint8Array; event: NostrEvent };
const step = (rd: R): Step => ({ state: rd.bytes(), event: json(rd.bytes()) });

/** ops.rs Offer: `terms` ≤ 512 bytes, the app's — its first byte the terms format's version (frozen at the beta), then
 * name, relay-list hash, topics, endpoint, the accounting module's and leave table's hashes…; `expires` unix seconds
 * (after now, within 7 days); `tc` ms. */
export type OfferParams = { first: 0 | 1 | 2; handicap?: number; tc: TimeControl; expires: number; terms: Uint8Array; ruleset: Uint8Array };
const zz = (v: number) => (v < 0 ? -2 * v - 1 : 2 * v);

/** `nonce`: 32 random bytes; `now`: the corrected clock (ms). Returns the Offer state and the Offer bytes for the link
 * (send the ruleset beside them unless the taker's app ships it). */
export function offer(r: Referee, identity: Uint8Array, now: number, nonce: Uint8Array, p: OfferParams): { state: Uint8Array; offer: Uint8Array } {
  const w = new W().raw(identity).varint(now).raw(nonce).u8(p.first).varint(zz(p.handicap ?? 0));
  writeTc(w, p.tc);
  const rd = new R(r.call(op.offer, cat(w.varint(p.expires).bytes(p.terms).done(), p.ruleset)));
  return { state: rd.bytes(), offer: rd.bytes() };
}
export type OfferSummary = { version: number; offerId: Uint8Array; inviterKey: Uint8Array; inviter: Uint8Array; rulesetId: Uint8Array; first: number; tc: TimeControl; expires: number; terms: Uint8Array; expired: boolean; rulesetKnown: boolean; created: number; handicap: number };
/** What a taker sees before accepting; `ruleset` when the host has it (checked against the Offer's id). */
export function readOffer(r: Referee, now: number, offerBytes: Uint8Array, ruleset = new Uint8Array()): OfferSummary {
  const rd = new R(r.call(op.readOffer, cat(new W().varint(now).bytes(offerBytes).done(), ruleset)));
  return {
    version: rd.varint(), offerId: rd.id(), inviterKey: rd.id(), inviter: rd.id(), rulesetId: rd.id(), first: rd.u8(), tc: readTc(rd),
    expires: rd.varint(), terms: rd.bytes(), expired: rd.u8() === 1, rulesetKnown: rd.u8() === 1, created: rd.varint(), handicap: rd.zigzag(),
  };
}
/** The taker knows its rack at once (`view`) but shows it only once relays took the Accept (DESIGN §6). */
export function accept(r: Referee, identity: Uint8Array, now: number, terms: Uint8Array, offerBytes: Uint8Array, ruleset: Uint8Array): Step {
  return step(new R(r.call(op.accept, cat(new W().raw(identity).varint(now).bytes(terms).bytes(offerBytes).done(), ruleset))));
}

export type Applied = {
  state: Uint8Array; fresh: boolean; unchecked: boolean; held: boolean; newGame: boolean; type: number;
  seat: number; seq: number; id: Uint8Array; rolledBack: Uint8Array[]; app: Uint8Array; ack: { id: Uint8Array; received: number } | null;
  word: string; score: number; settled: { id: Uint8Array; seat: number; type: number; seq: number }[]; acks: NostrEvent[];
  /** Held events this call refused once their parent arrived: re-sync and show them refused (as for status 8/9). */
  refusals: { status: number; id: Uint8Array }[];
  forks: Fork[];
};
/** ops.rs `forks`: this player's stored events at a seq where it has a link and another event (another device's at the
 * seq of one made here) — an own move made offline that nobody has, beside another device's link or final
 * declaration, is withheld and `discard`ed (DESIGN §7b). */
export type Fork = { seq: number; type: number; id: Uint8Array };
const forks = (rd: R): Fork[] => Array.from({ length: rd.varint() }, () => ({ seq: rd.varint(), type: rd.u8(), id: rd.id() }));
/** Event types (crates/referee/src/event.rs `ty`). */
export const Type = { offer: 1, accept: 2, turn: 3, resign: 4, abort: 5, note: 7, ack: 8, claim: 9, end: 10 } as const;
/** ops.rs Apply: `now` the corrected clock (never 0); `received` when this player first had the event — `now` for a
 * push or fetch, 0 for an own event from the outbox or a link, 0 when a restore can't know. Flag bits become `fresh`,
 * `unchecked`, `held`, `newGame`; with `ackPayload`, publish `acks`. */
export function apply(r: Referee, identity: Uint8Array, now: number, received: number, state: Uint8Array, event: NostrEvent, ackPayload?: Uint8Array): Applied {
  const w = new W().raw(identity).varint(now).varint(received).bytes(state);
  if (ackPayload) w.u8(1).bytes(ackPayload); else w.u8(0);
  const rd = new R(r.call(op.apply, cat(w.done(), encodeEvent(event))));
  const st = rd.bytes(), f = rd.u8(), type = rd.u8(), seat = rd.u8(), seq = rd.varint(), id = rd.id();
  const rolledBack = Array.from({ length: rd.varint() }, () => rd.id());
  const app = rd.bytes();
  const ack = rd.u8() ? { id: rd.id(), received: rd.varint() } : null;
  const word = td.decode(rd.bytes()), score = rd.varint();
  const settled = Array.from({ length: rd.varint() }, () => ({ id: rd.id(), seat: rd.u8(), type: rd.u8(), seq: rd.varint() }));
  const acks = Array.from({ length: rd.varint() }, () => json(rd.bytes()));
  const refusals = Array.from({ length: rd.varint() }, () => ({ status: rd.u8(), id: rd.id() }));
  return { state: st, fresh: (f & 1) !== 0, unchecked: (f & 4) !== 0, held: (f & 8) !== 0, newGame: (f & 16) !== 0, type, seat, seq, id, rolledBack, app, ack, word, score, settled, acks, refusals, forks: forks(rd) };
}
/** ops.rs Move; `dry`: only the checks (the confirm step: nothing signed, `step` null); `choice`: even luck's block
 * (from `steer` and the drawer's engine; 0 with the uniform draw rule). */
export function move(r: Referee, identity: Uint8Array, now: number, state: Uint8Array, m: Move, dry = false, choice: 0 | 1 = 0): { score: number; step: Step | null } {
  const returned = "exchange" in m ? Uint8Array.from(m.exchange) : new Uint8Array();
  const w = new W().raw(identity).varint(now).u8(dry ? 1 : 0).bytes(state).bytes(encodeMove(m)).bytes(returned).u8(choice);
  const rd = new R(r.call(op.move, w.done()));
  const score = rd.varint();
  return { score, step: dry ? null : step(rd) };
}
/** ops.rs Declare. */
export const Declare = { resign: 0, abort: 1, claim: 2, concede: 3, surplus: 4, switched: 5, endNow: 6, claimEnd: 7 } as const;
export function declare(r: Referee, identity: Uint8Array, now: number, state: Uint8Array, what: number): Step {
  return step(new R(r.call(op.declare, cat(new W().raw(identity).varint(now).u8(what).done(), state))));
}
/** ops.rs Ack: `payload` the app's (path, delay…), ≤ 512 bytes. */
export function ack(r: Referee, identity: Uint8Array, now: number, state: Uint8Array, id: Uint8Array, payload: Uint8Array): Step {
  return step(new R(r.call(op.ack, cat(new W().raw(identity).varint(now).bytes(state).done(), id, payload))));
}
/** Chat, nudges. Never stored; the state is unchanged. (Presence is friend traffic: `friendKeys`.) */
export const note = (r: Referee, identity: Uint8Array, now: number, state: Uint8Array, payload: Uint8Array): NostrEvent =>
  json(r.call(op.note, cat(new W().raw(identity).varint(now).bytes(state).done(), payload)));
/** ops.rs Check (the word list loaded). */
export function check(r: Referee, identity: Uint8Array, state: Uint8Array): { state: Uint8Array; refused: { status: number; id: Uint8Array }[] } {
  const rd = new R(r.call(op.check, cat(identity, state)));
  return { state: rd.bytes(), refused: Array.from({ length: rd.varint() }, () => ({ status: rd.u8(), id: rd.id() })) };
}
/** Every stored event, for byte-identical republishing (the Offer isn't one). */
export function events(r: Referee, identity: Uint8Array, state: Uint8Array): NostrEvent[] {
  const rd = new R(r.call(op.events, cat(identity, state)));
  return Array.from({ length: rd.varint() }, () => json(rd.bytes()));
}
/** ops.rs Rebuild: restore, re-sync, and (no events) the union of this player's states before a self-index write.
 * `now` the corrected clock (as Apply's); `refusals` every event refused for good (each once) — pass them
 * again in later Rebuilds (what was built on them is dropped only when they're given). `received`: when this player first had the event, 0 when this device can't know and for an own event not fetched from
 * a relay (the outbox). Memory grows with the batch (PROBES.md:
 * a few MiB for a whole game, ~4.5 KB more a forged twin in a flood), which the instance keeps: call
 * `reset()` after a large Rebuild to give it back, and run it off the page's main thread. */
export function rebuild(r: Referee, identity: Uint8Array, now: number, blobs: Uint8Array[], evs: { event: NostrEvent; received: number }[]): { state: Uint8Array; refusals: { status: number; id: Uint8Array }[]; forks: Fork[] } {
  const w = new W().raw(identity).varint(now).varint(blobs.length);
  for (const b of blobs) w.bytes(b);
  w.varint(evs.length);
  for (const e of evs) w.bytes(encodeEvent(e.event)).varint(e.received);
  const rd = new R(r.call(op.rebuild, w.done()));
  const state = rd.bytes();
  const refusals = Array.from({ length: rd.varint() }, () => ({ status: rd.u8(), id: rd.id() }));
  return { state, refusals, forks: forks(rd) };
}
/** ops.rs Discard: an own event no relay holds and she hasn't seen dropped (a withheld offline move), so the other
 * device's event at its seq is the head; `dropped`: it and the own declarations at its position (off the outbox too).
 * RefereeError 8: it can't go — send it (and what it declared there) as usual. */
export function discard(r: Referee, identity: Uint8Array, state: Uint8Array, id: Uint8Array): { state: Uint8Array; dropped: Uint8Array[] } {
  const rd = new R(r.call(op.discard, cat(identity, new W().bytes(state).done(), id)));
  const st = rd.bytes();
  return { state: st, dropped: Array.from({ length: rd.varint() }, () => rd.id()) };
}
/** ops.rs Delete ("Forget me", DESIGN §1): NIP-09 deletion requests signed by this player's per-game key, naming its
 * events in the game — the stored and held ones, then `extra`: every id a relay query `{ authors: [keys[me]], '#p':
 * [keys[other]] }` (View's keys) returns — its acks and notes, other devices' events this state lacks; never by author
 * alone: an inviter's key is shared by every game of its Offer. */
export function deleteEvents(r: Referee, identity: Uint8Array, now: number, state: Uint8Array, extra: Uint8Array[] = []): NostrEvent[] {
  const w = new W().raw(identity).varint(now).bytes(state).varint(extra.length);
  for (const x of extra) w.raw(x);
  const rd = new R(r.call(op.delete, w.done()));
  return Array.from({ length: rd.varint() }, () => json(rd.bytes()));
}
/** ops.rs Join. */
export const join = (r: Referee, identity: Uint8Array, offerBytes: Uint8Array, ruleset: Uint8Array) =>
  new R(r.call(op.join, cat(identity, new W().bytes(offerBytes).done(), ruleset))).bytes();
/** A value both players of the game compute and nobody else: the push timer's sequence id ("timer", seat byte). */
export const gameTag = (r: Referee, identity: Uint8Array, state: Uint8Array, label: string, data: Uint8Array) =>
  r.call(op.gameTag, cat(new W().raw(identity).bytes(state).str(label).done(), data));
export const view = (r: Referee, identity: Uint8Array, now: number, state: Uint8Array) => readView(new R(r.call(op.view, cat(new W().raw(identity).varint(now).done(), state))));
/** `transcript` is crates/rules' Transcript encoding (opening racks in turn order, each turn's move, draw and returned
 * tiles); `luck`: the luck sampler's key (engine `luck_seed_of`; one per game, DESIGN §6b). */
export type Deal = { gameId: Uint8Array; starter: number; terminal: Terminal; transcript: Uint8Array; /** createdAt s, receivedAt ms */ times: { createdAt: number; receivedAt: number }[]; luck: Uint8Array; choices: { choice: 0 | 1; other: Uint8Array }[] };
/** ops.rs Deal: review and luck accounting. */
export function deal(r: Referee, identity: Uint8Array, state: Uint8Array): Deal {
  const rd = new R(r.call(op.deal, cat(identity, state)));
  const gameId = rd.id(), starter = rd.u8();
  const terminal = { end: rd.u8(), seat: rd.u8(), winner: rd.u8(), scores: [rd.zigzag(), rd.zigzag()] as [number, number], margin: rd.zigzag(), provisional: false };
  const transcript = rd.bytes();
  const times = Array.from({ length: rd.varint() }, () => ({ createdAt: rd.varint(), receivedAt: rd.varint() }));
  const luck = rd.id();
  const choices = Array.from({ length: rd.varint() }, () => ({ choice: rd.u8() as 0 | 1, other: rd.bytes() }));
  return { gameId, starter, terminal, transcript, times, luck, choices };
}
/** ops.rs Share: `ids` of one author's stored events, in the order to apply them (base64url the result into the
 * link's fragment). */
export function share(r: Referee, identity: Uint8Array, state: Uint8Array, ids: Uint8Array[]): Uint8Array {
  const w = new W().raw(identity).bytes(state).varint(ids.length);
  for (const id of ids) w.raw(id);
  return r.call(op.share, w.done());
}
/** ops.rs Expand: the link's events as relay events, to `apply` in order; route by the link's first 32 bytes. */
export function expand(r: Referee, identity: Uint8Array, state: Uint8Array, link: Uint8Array): NostrEvent[] {
  const rd = new R(r.call(op.expand, cat(new W().raw(identity).bytes(state).done(), link)));
  return Array.from({ length: rd.varint() }, () => {
    const ev = new R(rd.bytes());
    const id = hex(ev.take(32)), sig = hex(ev.take(64)), pubkey = hex(ev.take(32));
    const created_at = ev.varint(), kind = ev.varint();
    const tags = Array.from({ length: ev.varint() }, () => Array.from({ length: ev.varint() }, () => td.decode(ev.bytes())));
    return { id, pubkey, created_at, kind, tags, content: td.decode(ev.bytes()), sig };
  });
}
/** ops.rs Published: this player's first relay OK (ms) of its own event `id` — call it when a relay accepts the publish;
 * the waiting side's clock (deadline, CLAIMABLE) counts from it. */
export const published = (r: Referee, state: Uint8Array, id: Uint8Array, ms: number): Uint8Array =>
  r.call(op.published, new W().bytes(state).raw(id).varint(ms).done());
/** ops.rs Steer, for the drawer's engine worker only (never UI state): the two blocks this move's draw chooses between
 * (the second empty: choice 0), the game so far (crates/rules Transcript bytes) and the luck key — engine
 * `Bots.steer(transcript, move, exchanged, block0, block1, key)`'s inputs. */
export function steer(r: Referee, identity: Uint8Array, state: Uint8Array, m: Move): { blocks: [Uint8Array, Uint8Array]; transcript: Uint8Array; key: Uint8Array } {
  const returned = "exchange" in m ? Uint8Array.from(m.exchange) : new Uint8Array();
  const rd = new R(r.call(op.steer, cat(new W().raw(identity).bytes(state).bytes(encodeMove(m)).done(), returned)));
  return { blocks: [rd.bytes(), rd.bytes()], transcript: rd.bytes(), key: rd.take(32) };
}
/** ops.rs LinkId: a short invite link's k (16 bytes) for an Offer. */
export const linkId = (r: Referee, offer: Uint8Array): Uint8Array => r.call(op.linkId, offer);
/** ops.rs LinkKeys: a short link's record tag (hex it for the single-letter relay tag) and NIP-44 key. */
export function linkKeys(r: Referee, k: Uint8Array): { tag: Uint8Array; key: Uint8Array } {
  const out = r.call(op.linkKeys, k);
  return { tag: out.slice(0, 32), key: out.slice(32, 64) };
}
/** ops.rs Record: the self-index record of a game's state (minimal form; encrypt it to self). `rebuild` takes records
 * among its blobs. */
export const record = (r: Referee, state: Uint8Array): Uint8Array => r.call(op.record, state);
/** ops.rs Stub: the record cut to the game's Accept — written in place of a record over budget (`record`'s status 6). */
export const stub = (r: Referee, state: Uint8Array): Uint8Array => r.call(op.stub, state);
