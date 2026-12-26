// The board (DESIGN §8): phone portrait first (~24 CSS px cells on a 390 px screen), tap-to-place (WCAG 2.5.7),
// drag-and-drop with the ghost above the finger (touch only), keyboard typing with a direction arrow, drop below the
// board to return a tile, shuffle, recall; an arriving move animates in reading order and stays highlighted. `Play`, a
// turn on it, is the one board of bot games, friend games and the daily puzzle: validity and scores come from whoever
// owns the game (the engine, the referee, the puzzle).
import { createSignal, createMemo, createEffect, on, untrack, For, Show, onCleanup, onMount, type JSX } from 'solid-js';

import { labelOf, valueOf, codeOf, TILES, type Tiles, type Layout, type Premium } from '../rules';
import { useDictNote, DictNote } from './DictNote';

export interface Tile { id: number; letter: string; value: number; blank?: boolean }
/** A tile on the board; `fresh`: part of the move being made; `arrived`: index in the last move (highlighted);
 *  `anim`: it is arriving now (animated in reading order). */
export interface Placed { tile: Tile; fresh?: boolean; arrived?: number; anim?: boolean }

const label = (p: Premium) => p.word > 1 ? `${p.word}W` : p.letter > 1 ? `${p.letter}L` : '';
/** A premium as a screen reader says it. */
const TIMES = ['', '', 'double', 'triple', 'quadruple'];
const spoken = (p: Premium) => p.word > 1 ? `${TIMES[p.word] ?? p.word + ' times'} word` : p.letter > 1 ? `${TIMES[p.letter] ?? p.letter + ' times'} letter` : '';

export function Board(props: {
  layout: Layout;
  cells: Map<number, Placed>;
  rack: Tile[];
  onPlace: (tile: Tile, cell: number) => void;
  onReturn: (cell: number) => void;
  onShuffle: () => void;
  onRecall: () => void;
  onPlay?: () => void;
  canPlay?: boolean;
  /** The Play button's label while it asks for the confirming tap ("Play QUIRE · 28?"). */
  playLabel?: string;
  /** More turn actions, in the same row (Exchange, Pass). */
  actions?: JSX.Element;
  status?: JSX.Element;
  /** The game is over: no rack, no controls. */
  done?: boolean;
  /** A rack tile was dragged to slot `to` (the rack's order, placed tiles' gaps included). */
  onReorder?: (tileId: number, to: number) => void;
  /** A placed blank was tapped (choose its letter again). */
  onBlank?: (cell: number) => void;
  /** Beside the board on wide screens, above the rack (scores, the last move) and below the controls. */
  top?: JSX.Element;
  bottom?: JSX.Element;
}) {
  const [selected, setSelected] = createSignal<number | null>(null);   // a rack tile id
  const [cursor, setCursor] = createSignal<{ cell: number; down: boolean } | null>(null);
  const [focus, setFocus] = createSignal(props.layout.star[0] * props.layout.cols + props.layout.star[1]);
  const [drag, setDrag] = createSignal<{ tile: Tile; x: number; y: number; sx: number; sy: number; from?: number; up: number } | null>(null);
  let grid!: HTMLDivElement;
  let rackEl: HTMLDivElement | undefined;
  const { rows, cols } = props.layout;
  const placedRack = createMemo(() => new Set([...props.cells.values()].filter(p => p.fresh).map(p => p.tile.id)));
  const rack = () => props.rack.filter(t => !placedRack().has(t.id));
  /** Where the dragged tile would land (highlighted): one computation per pointer move, the grid measured at drag start. */
  let rect: DOMRect | null = null;
  const dropAt = createMemo(() => { const d = drag(); return d && Math.hypot(d.x - d.sx, d.y - d.sy) >= 8 ? cellAt(d.x, d.y, d.up) : null; });

  let suppressClick = 0;
  const tap = (cell: number) => {
    if (Date.now() - suppressClick < 400) return;
    const p = props.cells.get(cell);
    // A placed blank is tapped to choose its letter again; any other placed tile goes back to the rack.
    if (p?.fresh && p.tile.blank && props.onBlank) { props.onBlank(cell); return; }
    if (p?.fresh) { props.onReturn(cell); return; }
    if (p) return;
    const id = selected();
    const t = id !== null ? rack().find(x => x.id === id) : undefined;
    if (t) { props.onPlace(t, cell); setSelected(null); advance(cell); return; }
    // Tapping an empty square again turns the typing arrow.
    const c = cursor();
    setCursor({ cell, down: c?.cell === cell ? !c.down : false });
  };

  /** The typing arrow moves on to the next free square in its direction. */
  const advance = (cell: number) => {
    const c = cursor();
    if (!c) return;
    const step = c.down ? cols : 1;
    let n = cell + step;
    while (n < rows * cols && props.cells.has(n) && (c.down || Math.floor(n / cols) === Math.floor(cell / cols))) n += step;
    if (n >= rows * cols || (!c.down && Math.floor(n / cols) !== Math.floor(cell / cols))) setCursor(null);
    else setCursor({ cell: n, down: c.down });
  };

  const onKey = (e: KeyboardEvent) => {
    // (The browser's shortcuts — Ctrl+R, Cmd+C… — stay the browser's.)
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if ((e.target as HTMLElement)?.closest?.('input, textarea, select, button, a, summary, [role=dialog]')) return;
    if (e.key === 'Enter' && props.canPlay && props.onPlay && !(e.target as HTMLElement)?.closest?.('[role=grid]')) { props.onPlay(); e.preventDefault(); return; }
    if (e.key === 'Enter' && (e.target as HTMLElement)?.closest?.('[role=grid]')) return;
    if (e.key === 'Escape') { props.onRecall(); setCursor(null); e.preventDefault(); return; }
    // Letters typed on the focused board start at the focused square, across, when no typing arrow is set.
    const k = e.key.length === 1 ? e.key.toUpperCase() : '';
    if (!cursor() && /[A-Z]/.test(k) && grid.contains(document.activeElement) && !props.cells.has(focus())) setCursor({ cell: focus(), down: false });
    const c = cursor();
    if (!c) return;
    if (e.key === 'Backspace') {
      const prev = [...props.cells.entries()].filter(([i, p]) => p.fresh && i < c.cell && (c.down ? i % cols === c.cell % cols : Math.floor(i / cols) === Math.floor(c.cell / cols))).map(([i]) => i).sort((a, b) => b - a)[0];
      if (prev !== undefined) { props.onReturn(prev); setCursor({ cell: prev, down: c.down }); }
      e.preventDefault();
      return;
    }
    if (!/[A-Z]/.test(k)) return;
    const t = rack().find(x => x.letter === k && !x.blank) ?? rack().find(x => x.blank);
    if (!t || props.cells.has(c.cell)) return;
    props.onPlace(t.blank ? { ...t, letter: k } : t, c.cell);
    advance(c.cell);
    e.preventDefault();
  };
  addEventListener('keydown', onKey);
  onCleanup(() => removeEventListener('keydown', onKey));

  // Drag: the ghost sits above the finger (a finger hides what it covers); the cell under the ghost's centre is the
  // drop target, and anywhere below the board returns the tile.
  const GHOST_UP = 44;
  const cellAt = (x: number, y: number, up = 0): number | null => {
    const r = rect ?? grid.getBoundingClientRect();
    const cx = Math.floor((x - r.left) / (r.width / cols)), cy = Math.floor((y - up - r.top) / (r.height / rows));
    return cx >= 0 && cx < cols && cy >= 0 && cy < rows ? cy * cols + cx : null;
  };
  const start = (e: PointerEvent, tile: Tile, from?: number) => {
    (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
    // A finger hides what it covers: the ghost (and the drop point) sit above it. A mouse drops where it points.
    rect = grid.getBoundingClientRect();
    setDrag({ tile, x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, from, up: e.pointerType === 'touch' ? GHOST_UP : 0 });
  };
  const move = (e: PointerEvent) => { const d = drag(); if (d) setDrag({ ...d, x: e.clientX, y: e.clientY }); };
  const end = (e: PointerEvent) => {
    const d = drag();
    setDrag(null);
    if (!d) return;
    const r0 = rect ?? grid.getBoundingClientRect();
    rect = null;
    // Under 8 px of travel it was a tap: the click handlers place, select or return.
    if (Math.hypot(e.clientX - d.sx, e.clientY - d.sy) < 8) return;
    const target = cellAt(e.clientX, e.clientY, d.up);
    const below = e.clientY - d.up > r0.bottom;
    // A real drag ends here: the click that follows it must not also tap the square or the tile.
    suppressClick = Date.now();
    // A rack tile dropped on the rack moves there (players rearrange constantly).
    const rk = rackEl?.getBoundingClientRect();
    const onRack = !!rk && e.clientY >= rk.top - 10 && e.clientY <= rk.bottom + 10 && e.clientX >= rk.left - 10 && e.clientX <= rk.right + 10;
    if (d.from === undefined && onRack && props.onReorder) {
      const slots = [...rackEl!.children].map(c => c.getBoundingClientRect());
      let to = slots.findIndex(s => e.clientX < s.left + s.width / 2);
      if (to < 0) to = slots.length - 1;
      props.onReorder(d.tile.id, to);
      return;
    }
    if (d.from !== undefined) {
      // A placed tile dropped anywhere off the grid (below it, beside it, on the rack) goes back.
      if (below || onRack || target === null) props.onReturn(d.from);
      else if (target !== null && target !== d.from && !props.cells.has(target)) { props.onReturn(d.from); props.onPlace(d.tile, target); }
      return;
    }
    if (target !== null && !props.cells.has(target)) props.onPlace(d.tile, target);
  };

  // The board as large as the screen allows with the whole turn on screen (DESIGN §8): portrait, the height left
  // after everything above it and the controls below; landscape (controls beside), the height below its top.
  let wrap!: HTMLDivElement, side!: HTMLDivElement, topEnd!: HTMLDivElement;
  let actions: HTMLDivElement | undefined;
  const fit = () => {
    if (!grid || !wrap) return;
    const vh = window.visualViewport?.height ?? innerHeight;
    // (Above a finished board — a finished game's cards — only up to 100 px counts: nothing below it waits for a tap,
    // and the page scrolls to it.)
    const above = wrap.getBoundingClientRect().top + scrollY, top = props.done ? Math.min(above, 100) : above;
    const beside = getComputedStyle(wrap).display === 'grid';
    // Below the board only the turn's controls must fit (scores, rack, status, actions) — on a finished board what is
    // above the rack's place (the scores, the last move, the puzzle's verdict); the rest may scroll.
    const end = !props.done && actions?.isConnected ? actions : topEnd;
    const controls = end.getBoundingClientRect().bottom - side.getBoundingClientRect().top;
    const room = vh - top - (beside ? 20 : controls + 12);
    const across = beside ? wrap.clientWidth - side.offsetWidth - 20 : wrap.clientWidth;
    // (Never under ~19 px a square.)
    const w = `${Math.max(Math.min(across, 280), Math.min(across, room))}px`;
    if (grid.style.width !== w) grid.style.width = w;
  };
  onMount(() => {
    let raf = 0;
    const ro = new ResizeObserver(() => { cancelAnimationFrame(raf); raf = requestAnimationFrame(fit); });
    ro.observe(document.documentElement); ro.observe(side);
    window.visualViewport?.addEventListener('resize', fit);
    fit();
    onCleanup(() => { ro.disconnect(); window.visualViewport?.removeEventListener('resize', fit); });
  });
  return (
    <div class="board-wrap" ref={wrap} onPointerMove={move} onPointerUp={end} onPointerCancel={() => setDrag(null)}>
      <div class="board" ref={grid} style={{ 'grid-template-columns': `repeat(${cols}, 1fr)` }} role="grid" aria-label="Board"
        onKeyDown={e => {
          // Arrow keys move the focus (one tab stop for the whole board); Enter or Space taps the focused square.
          const d = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -cols, ArrowDown: cols }[e.key];
          if (d !== undefined) {
            const n = focus() + d;
            if (n >= 0 && n < rows * cols && (Math.abs(d) !== 1 || Math.floor(n / cols) === Math.floor(focus() / cols))) {
              setFocus(n);
              (grid.querySelectorAll('[role=gridcell]')[n] as HTMLElement | undefined)?.focus();
            }
            e.preventDefault();
          // DESIGN §8 keyboard: letters type, Enter plays (the first press asks for the confirming one), Space taps a square.
          } else if (e.key === 'Enter') { if (props.canPlay && props.onPlay) props.onPlay(); e.preventDefault(); e.stopPropagation(); }
          else if (e.key === ' ') { tap(focus()); e.preventDefault(); }
        }}>
        <For each={Array.from({ length: rows }, (_, r) => r)}>{r => (
          <div role="row" class="contents">
            <For each={props.layout.squares.slice(r * cols, (r + 1) * cols)}>{(p, j) => {
              const i = () => r * cols + j();
              const at = () => props.cells.get(i());
              const star = i() === props.layout.star[0] * cols + props.layout.star[1];
              return (
                <div role="gridcell" tabindex={focus() === i() ? 0 : -1} class={`sq w${p.word} l${p.letter}${star ? ' star' : ''}`}
                  classList={{ cur: cursor()?.cell === i(), down: !!cursor()?.down, drop: dropAt() === i() && !at() }}
                  aria-label={`${String.fromCharCode(65 + j())}${r + 1}: ${at() ? at()!.tile.letter : spoken(p) || (star ? 'centre' : 'empty')}`}
                  onFocus={() => setFocus(i())} onClick={() => { setFocus(i()); tap(i()); }}>
                  <Show when={at()} fallback={<span class="prem" aria-hidden="true">{star ? '★' : label(p)}</span>}>
                    <span class="tile" classList={{ fresh: !!at()!.fresh, arrived: at()!.arrived !== undefined, anim: !!at()!.anim, blank: !!at()!.tile.blank }}
                      style={at()!.anim ? { 'animation-delay': `${at()!.arrived! * 120}ms` } : {}}
                      onPointerDown={e => at()!.fresh && start(e, at()!.tile, i())}>
                      {at()!.tile.letter}<sub>{at()!.tile.blank ? '' : at()!.tile.value}</sub>
                    </span>
                  </Show>
                </div>
              );
            }}</For>
          </div>
        )}</For>
      </div>
      <div class="side" ref={side}>
      {props.top}
      <div ref={topEnd} />
      <Show when={!props.done}>
      <div class="rack" aria-label="Your tiles" ref={rackEl}>
        {/* Fixed slots: a placed tile leaves a gap, so the others don't move under the finger. */}
        <For each={props.rack}>{t => (
          <Show when={!placedRack().has(t.id)} fallback={<span class="slot" />}>
            <button class="tile" classList={{ sel: selected() === t.id, lifted: drag()?.tile.id === t.id && dropAt() !== null }} aria-pressed={selected() === t.id}
              aria-label={t.blank ? 'blank' : `${t.letter}, ${t.value}`} onPointerDown={e => start(e, t)} onClick={() => {
                // With the typing arrow set, a tapped tile goes there (the fast phone flow); else it is selected.
                const c = cursor();
                if (c && !props.cells.has(c.cell)) { props.onPlace(t, c.cell); advance(c.cell); return; }
                setSelected(s => s === t.id ? null : t.id);
              }}>
              {t.blank ? '' : t.letter}<sub>{t.blank ? '' : t.value}</sub>
            </button>
          </Show>
        )}</For>
      </div>
      <Show when={props.status}><div class="muted">{props.status}</div></Show>
      <div class="row board-actions" ref={actions}>
        <button onClick={() => props.onShuffle()}>Shuffle</button>
        <button disabled={placedRack().size === 0} onClick={() => props.onRecall()}>Recall</button>
        {props.actions}
        <span class="spacer" />
        <Show when={props.onPlay}><button class="primary play" classList={{ confirm: !!props.playLabel?.endsWith('?') }} disabled={!props.canPlay} onClick={() => props.onPlay!()}>{props.playLabel ?? 'Play'}</button></Show>
      </div>
      </Show>
      {props.bottom}
      </div>
      <Show when={drag()}>
        <span class="tile ghost" hidden={Math.hypot(drag()!.x - drag()!.sx, drag()!.y - drag()!.sy) < 8} style={{ transform: `translate(${drag()!.x}px, ${drag()!.y - drag()!.up}px) translate(-50%, -50%)` }}>
          {drag()!.tile.blank ? '' : drag()!.tile.letter}<sub>{drag()!.tile.blank ? '' : drag()!.tile.value}</sub>
        </span>
      </Show>
    </div>
  );
}

/** A placement's verdict, from whoever owns the game: the move encoded, its score (words plus `bonus`) and its words. */
export interface Verdict { encoded: Uint8Array; score: number; bonus: number; words: { letters: number[]; score: number; valid: boolean }[] }
const spell = (codes: number[], t: Tiles) => codes.map(c => labelOf(c, t)).join('');

/** The rack's tiles in my preferred order (`pref`, tile codes): indices into `rack`. */
export function arrange(rack: ArrayLike<number>, pref: number[] = []): number[] {
  const left = Array.from(rack, (c, i) => ({ c, i }));
  const out: number[] = [];
  for (const c of pref) { const k = left.findIndex(x => x.c === c); if (k >= 0) out.push(left.splice(k, 1)[0].i); }
  return [...out, ...left.map(x => x.i)];
}

/** A uniform shuffle (Fisher–Yates). */
function shuffled<T>(a: T[]): T[] {
  const b = [...a];
  for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; }
  return b;
}

/** The scores above the rack: mine first, an arrow at whoever is to move (none once it's over). */
export function Scorebar(props: { me: number; opp: number; oppName: string; turn?: 'me' | 'opp'; middle: string }) {
  return (
    <div class="scorebar">
      <span classList={{ turn: props.turn === 'me' }}>{props.turn === 'me' ? '▶ ' : ''}You {props.me}</span>
      <span class="muted">{props.middle}</span>
      <span classList={{ turn: props.turn === 'opp' }}>{props.oppName} {props.opp}{props.turn === 'opp' ? ' ◀' : ''}</span>
    </div>
  );
}

/** A turn on the board: placing (tap, drag, typing), the blank's letter, the live verdict, the confirming tap ("Play
 *  QUIRE · 28?", DESIGN §7c), exchange and pass, the dictionary note (DESIGN §3), the unseen tiles. The owner judges
 *  (`verdict` rejects with the reason to show) and moves (`play`, `exchange`, `pass` reject with the reason). */
export function Play(props: {
  layout: Layout;
  board: ArrayLike<number>;
  rack: ArrayLike<number>;
  /** The last move's new squares, highlighted until tiles are placed; a new one animates in. */
  arrived?: number[];
  myTurn: boolean;
  over: boolean;
  /** Tiles left in the bag (an exchange takes at most that many); undefined: no exchanges or tracker (the puzzle). */
  bag?: number;
  verdict: (squares: [number, number, number][]) => Promise<Verdict>;
  play: (encoded: Uint8Array) => Promise<unknown>;
  exchange?: (tiles: number[]) => Promise<unknown>;
  pass?: () => Promise<unknown>;
  /** A move about to be confirmed (a placement the verdict accepts, an exchange chosen), for work done ahead. */
  pending?: (m: { place: Uint8Array } | { exchange: number[] }) => void;
  /** My preferred rack order (tile codes) and where a change to it goes. */
  order?: number[];
  onOrder?: (codes: number[]) => void;
  /** What the status line says while it's my turn and nothing is placed (default "Your turn."). */
  idle?: string;
  /** The owner's own work in progress ("Bot is thinking…"), shown in the status line. */
  busy?: string;
  /** What the status line says while it's the other side's turn. */
  waiting?: string;
  /** The game's word graph's hash, for the dictionary note's lookup link. */
  list?: string;
  /** The game's tiles (its ruleset's), else this build's. */
  tiles?: Tiles;
  actions?: JSX.Element;
  top?: JSX.Element;
  bottom?: JSX.Element;
}) {
  const [placed, setPlaced] = createSignal(new Map<number, Placed>());
  const [pref, setPref] = createSignal<number[]>(props.order ?? []);
  const [busy, setBusy] = createSignal('');
  const [err, setErr] = createSignal('');
  const [exchanging, setExchanging] = createSignal<Set<number> | null>(null);
  const [blank, setBlank] = createSignal<{ t: Tile; cell: number } | null>(null);
  const [verdict, setVerdict] = createSignal<Verdict | string | null>(null);
  const [confirming, setConfirming] = createSignal(false);
  const [anim, setAnim] = createSignal(false);
  const mine = () => props.myTurn && !props.over && !busy();
  const T = () => props.tiles ?? TILES;
  const order = createMemo(() => arrange(props.rack, pref()));
  const keep = (o: number[]) => { const codes = o.map(i => props.rack[i]); setPref(codes); props.onOrder?.(codes); };
  const rack = createMemo<Tile[]>(() => order().map(i => ({ id: i, letter: props.rack[i] ? labelOf(props.rack[i], T()) : '', value: valueOf(props.rack[i], T()), blank: props.rack[i] === 0 })));
  // Another rack or board (my move, my other device's, a game reopened) or the game's end (a resignation, a claim):
  // nothing of the old placement survives. (Memos: the owner's state is re-read on every change to the game, an ack's
  // included.)
  const rackKey = createMemo(() => Array.from(props.rack).join());
  const boardKey = createMemo(() => Array.from(props.board).join());
  createEffect(on([rackKey, boardKey, () => props.over], () => { setPlaced(new Map()); setExchanging(null); setBlank(null); }, { defer: true }));
  // A move arriving while the board is up animates in (DESIGN §8: proof the app updated).
  let animTimer: ReturnType<typeof setTimeout> | undefined;
  const arrivedKey = createMemo(() => (props.arrived ?? []).join());
  createEffect(on(arrivedKey, (k, prev) => {
    clearTimeout(animTimer);
    if (!k || prev === undefined) return;
    setAnim(true);
    animTimer = setTimeout(() => setAnim(false), 450 + 120 * (props.arrived?.length ?? 0));
  }));
  onCleanup(() => clearTimeout(animTimer));
  const cells = createMemo(() => {
    const m = new Map<number, Placed>();
    const hl = placed().size ? [] : props.arrived ?? [];
    Array.from(props.board).forEach((code, i) => { if (code) m.set(i, { tile: { id: -1 - i, letter: labelOf(code, T()), value: valueOf(code, T()), blank: !!(code & 0x80) }, arrived: hl.includes(i) ? hl.indexOf(i) : undefined, anim: anim() && hl.includes(i) }); });
    for (const [k, v] of placed()) m.set(k, v);
    return m;
  });

  // The verdict on the placement; only the latest request's answer counts (a late one after Recall mustn't re-enable
  // Play), and the old one goes at once (Play must never carry the previous placement's label or encoding).
  let seq = 0;
  createEffect(() => {
    const p = placed();
    const n = ++seq;
    setVerdict(null);
    setConfirming(false);
    if (!p.size) return;
    const cols = props.layout.cols;
    const squares = [...p].map(([cell, x]) => [Math.floor(cell / cols), cell % cols, x.tile.blank ? 0x80 | codeOf(x.tile.letter, T()) : codeOf(x.tile.letter, T())] as [number, number, number]);
    untrack(() => props.verdict(squares)).then(r => { if (n === seq) setVerdict(r); }, e => { if (n === seq) setVerdict(String((e as Error)?.message ?? e)); });
  });
  const ok = () => { const v = verdict(); return !!v && typeof v !== 'string' && v.words.length > 0 && v.words.every(w => w.valid); };
  createEffect(() => { const v = verdict(); if (v && typeof v !== 'string' && ok() && mine()) props.pending?.({ place: v.encoded }); });
  createEffect(() => { const x = exchanging(); if (x?.size && mine()) props.pending?.({ exchange: [...x].map(i => props.rack[i]) }); });
  const [dictNote, closeDictNote] = useDictNote(() => { const v = verdict(); return v && typeof v !== 'string' && v.words.some(w => !w.valid) ? v : null; });
  const playLabel = createMemo(() => {
    const v = verdict();
    if (!v || !mine()) return undefined;
    if (typeof v === 'string') return 'Can’t play this';
    const bad = v.words.filter(w => !w.valid).map(w => spell(w.letters, T()));
    if (bad.length) return `${bad[0]} isn’t a word`;
    return `Play ${spell(v.words[0]?.letters ?? [], T())} · ${v.score}${confirming() ? '?' : ''}`;
  });
  const status = () => {
    // (The owner's own first: "Drawing…" during a move's sending, "Bot is thinking…".)
    if (props.busy || busy()) return props.busy || busy();
    if (!mine()) return props.over ? '' : props.waiting ?? '';
    const v = verdict();
    if (v === null) return props.idle ?? 'Your turn.';
    if (typeof v === 'string') return v;
    const bad = v.words.filter(w => !w.valid).map(w => spell(w.letters, T()));
    if (bad.length) return `${bad.join(', ')} ${bad.length === 1 ? 'isn’t a word' : 'aren’t words'} in this game’s list.`;
    return `${v.words.map(w => `${spell(w.letters, T())} ${w.score}`).join(' + ')}${v.bonus ? ` + ${v.bonus} for all seven` : ''} = ${v.score}`;
  };
  async function move(what: string, f: () => Promise<unknown>) {
    setErr(''); setBusy(what);
    try { await f(); setPlaced(new Map()); setExchanging(null); }
    catch (e) { setErr(String((e as Error)?.message ?? e)); }
    finally { setBusy(''); }
  }
  const onPlay = () => {
    const v = verdict();
    if (!v || typeof v === 'string' || !ok() || !mine()) return;
    // The first tap names the move, the second plays it.
    if (!confirming()) { setConfirming(true); return; }
    setConfirming(false);
    move('Playing…', () => props.play(v.encoded));
  };
  const place = (t: Tile, cell: number) => {
    if (!mine()) return;
    if (t.blank && !t.letter) { setBlank({ t, cell }); return; }
    setPlaced(m => new Map(m).set(cell, { tile: t, fresh: true }));
  };
  /** Tiles neither on the board nor on my rack: the bag and the other rack (DESIGN §8; under even luck counts only). */
  const unseen = createMemo(() => {
    const left = [...T().counts];
    for (const c of Array.from(props.board)) if (c) left[c & 0x80 ? 0 : c]--;
    for (const c of Array.from(props.rack)) left[c]--;
    return { n: left.reduce((a, b) => a + Math.max(0, b), 0), text: left.map((k, i) => k > 0 ? `${i ? T().labels[i] : 'blank'}${k > 1 ? '×' + k : ''}` : '').filter(Boolean).join(' ') };
  });

  // (Memos, not expressions in the props: Board reads these from its key handlers, outside any tracking scope, where
  // the compiler's memo around a conditional would be created unowned.)
  const shownRack = createMemo(() => props.over ? [] : rack());
  const canPlay = createMemo(() => mine() && ok());
  return (
    <Board layout={props.layout} cells={cells()} rack={shownRack()} done={props.over}
      onPlace={place} onReturn={cell => setPlaced(m => { const n = new Map(m); n.delete(cell); return n; })}
      onReorder={(id, to) => { const o = order().filter(x => x !== id); o.splice(Math.min(to, o.length), 0, id); keep(o); }}
      onBlank={cell => { const p = placed().get(cell); if (p) setBlank({ t: { ...p.tile, letter: '' }, cell }); }}
      onShuffle={() => keep(shuffled(order()))} onRecall={() => setPlaced(new Map())}
      onPlay={onPlay} canPlay={canPlay()} playLabel={playLabel()}
      actions={<Show when={mine() && !exchanging()}>
        <Show when={props.exchange && props.bag !== undefined}><button disabled={props.bag! < 1} onClick={() => { setPlaced(new Map()); setExchanging(new Set<number>()); }}>Exchange…</button></Show>
        <Show when={props.pass}><button onClick={() => confirm('Pass this turn?') && move('Passing…', props.pass!)}>Pass</button></Show>
        {props.actions}
      </Show>}
      status={<><span class="status" aria-live="polite">{status()}</span><Show when={err()}><p class="bad" role="alert">{err()}</p></Show>
        <DictNote on={dictNote()} close={closeDictNote} list={props.list} /></>}
      top={props.top}
      bottom={<>
        <Show when={blank()}>
          <div class="blank-pick" role="dialog" aria-label="Letter for the blank">
            <span>Which letter is the blank?</span>
            <div class="letters">{T().labels.slice(1).map(l => <button onClick={() => { const b = blank()!; setBlank(null); setPlaced(m => new Map(m).set(b.cell, { tile: { ...b.t, letter: l }, fresh: true })); }}>{l}</button>)}</div>
            <button onClick={() => setBlank(null)}>Cancel</button>
            {/* (A placed blank: tapping it opens this picker, so its way back to the rack is here.) */}
            <Show when={placed().has(blank()!.cell)}><button onClick={() => { const c = blank()!.cell; setBlank(null); setPlaced(m => { const n = new Map(m); n.delete(c); return n; }); }}>Back to the rack</button></Show>
          </div>
        </Show>
        <Show when={exchanging() && mine()}>
          <div class="exchange gap-top">
            <span>Tap the tiles to exchange:</span>
            <div class="row"><For each={rack()}>{t => (
              <button class="tile" aria-pressed={exchanging()!.has(t.id)} classList={{ sel: exchanging()!.has(t.id) }} aria-label={t.blank ? 'blank' : t.letter}
                onClick={() => setExchanging(s => { const n = new Set(s); if (n.has(t.id)) n.delete(t.id); else if (n.size < (props.bag ?? 0)) n.add(t.id); return n; })}>{t.blank ? '' : t.letter}</button>
            )}</For></div>
            <div class="row gap-top">
              <button class="primary" disabled={!exchanging()!.size} onClick={() => { const tiles = [...exchanging()!].map(i => props.rack[i]); move('Exchanging…', () => props.exchange!(tiles)); }}>Exchange {exchanging()!.size || ''}</button>
              <button onClick={() => setExchanging(null)}>Cancel</button>
            </div>
          </div>
        </Show>
        {props.bottom}
        <Show when={props.bag !== undefined}><details class="gap-top small"><summary>Tiles not yet seen ({unseen().n})</summary><p class="unseen">{unseen().text}</p></details></Show>
      </>} />
  );
}
