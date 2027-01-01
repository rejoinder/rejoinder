// The board (DESIGN §8): phone portrait first (~24 CSS px cells on a 390 px screen), tap-to-place (WCAG 2.5.7),
// drag-and-drop with the ghost above the finger (touch only), keyboard typing with a direction arrow, drop below the
// board to return a tile, shuffle, recall; an arriving move animates in reading order and stays highlighted. `Play`, a
// turn on it, is the one board of bot games, friend games and the daily puzzle: validity and scores come from whoever
// owns the game (the engine, the referee, the puzzle).
import { batch, createSignal, createMemo, createEffect, on, untrack, For, Show, onCleanup, onMount, type JSX } from 'solid-js';

import { labelOf, valueOf, codeOf, TILES, type Tiles, type Layout, type Premium } from '../rules';
import { useDictNote, DictNote } from './DictNote';
import { holdReload } from '../app';

export interface Tile { id: number; letter: string; value: number; blank?: boolean }
/** A tile on the board; `fresh`: part of the move being made; `arrived`: index in the last move (highlighted);
 *  `anim`: it is arriving now (animated in reading order). */
export interface Placed { tile: Tile; fresh?: boolean; arrived?: number; anim?: boolean }

const label = (p: Premium) => p.word > 1 ? `${p.word}W` : p.letter > 1 ? `${p.letter}L` : '';
/** A premium as a screen reader says it. */
const TIMES = ['', '', 'double', 'triple', 'quadruple'];
const spoken = (p: Premium) => p.word > 1 ? `${TIMES[p.word] ?? p.word + ' times'} word` : p.letter > 1 ? `${TIMES[p.letter] ?? p.letter + ' times'} letter` : '';

/** While `open`, Back does `close` instead of leaving the game (CloseWatcher: Chrome 126+, Firefox 149+, Safari 27.3+: MDN,
 *  2026-12-29; Firefox for Android 162.0.2 hands Back to it only when the tab has an earlier history entry). */
function onBack(open: () => boolean, close: () => void) {
  createEffect(on(createMemo(open), o => {
    const CW = (globalThis as { CloseWatcher?: new () => { onclose: (() => void) | null; destroy(): void } }).CloseWatcher;
    if (!o || !CW) return;
    let w: { onclose: (() => void) | null; destroy(): void };
    try { w = new CW(); } catch { return; }
    w.onclose = close;
    onCleanup(() => w.destroy());
  }));
}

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
  /** The Play button's label (e.g. "Play QUIRE · 28", then "Confirm: QUIRE · 28"). */
  playLabel?: string;
  /** True while Play is asking for the confirming tap (distinct .confirm styling). */
  confirming?: boolean;
  /** What stands in Play's place meanwhile (NetBoard's `meanwhile`). */
  meanwhile?: { label: string; go: () => void };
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
  /** The last arrived move (zoom returns to 1× when it changes, once no pointer is down). */
  arrivedKey?: string;
}) {
  const [selected, setSelected] = createSignal<number | null>(null);   // a rack tile id
  const [cursor, setCursor] = createSignal<{ cell: number; down: boolean } | null>(null);
  const [focus, setFocus] = createSignal(props.layout.star[0] * props.layout.cols + props.layout.star[1]);
  type Drag = { finger: number; tile: Tile; x: number; y: number; sx: number; sy: number; from?: number; up: number };
  const [drag, setDrag] = createSignal<Drag | null>(null);
  // A slip isn't the confirming tap: the second half of a double tap, Enter pressed twice or held down.
  let asked = 0;
  createEffect(() => { if (props.confirming) asked = performance.now(); });
  const play = () => { if (!props.confirming || performance.now() - asked > 300) props.onPlay?.(); };
  let viewport!: HTMLDivElement;
  let grid!: HTMLDivElement;
  let rackEl: HTMLDivElement | undefined;
  const { rows, cols } = props.layout;
  const [zoom, setZoom] = createSignal({ s: 1, x: 0, y: 0, smooth: false });
  const zoomed = () => zoom().s > 1.01;
  const clampZ = (s: number, x: number, y: number, smooth = false) => {
    const W = viewport?.clientWidth || 0, H = viewport?.clientHeight || 0;
    return s <= 1.01 || !W || !H ? { s: 1, x: 0, y: 0, smooth }
      : { s, x: Math.min(0, Math.max(W - W * s, x)), y: Math.min(0, Math.max(H - H * s, y)), smooth };
  };
  /** Scale `s` with the board point now under (cx, cy) moved to (tx, ty), viewport pixels. */
  const zoomAbout = (s: number, cx: number, cy: number, tx: number, ty: number, smooth = false) => {
    const z = zoom();
    setZoom(clampZ(s, tx - (cx - z.x) / z.s * s, ty - (cy - z.y) / z.s * s, smooth));
  };
  const placedRack = createMemo(() => new Set([...props.cells.values()].filter(p => p.fresh).map(p => p.tile.id)));
  // The typing arrow moves on once a tile stands on its square (tapped, typed, a blank with its letter chosen) and goes when a
  // move covers it, or with the tiles it typed (played, recalled: left past them, the next tile tapped would land there).
  createEffect(on(() => props.cells, cells => { const c = cursor(), p = c && cells.get(c.cell); if (p) p.fresh ? advance(c.cell) : setCursor(null); }));
  createEffect(on(() => placedRack().size, (n, was) => { if (was && !n) setCursor(null); }));
  createEffect(() => { if (props.done) { setCursor(null); setSelected(null); } });
  const rack = () => props.rack.filter(t => !placedRack().has(t.id));
  // A picked tile stays picked only until it's put down, by whatever means, or the rack changes (played, exchanged): what is
  // in its slot after that wasn't picked, and the next tap on a square would put it there.
  createEffect(() => { if (placedRack().has(selected() ?? -1)) setSelected(null); });
  const rackKey = createMemo(() => props.rack.map(t => t.id + t.letter).sort().join());
  createEffect(on(rackKey, () => { setSelected(null); setDrag(null); }, { defer: true }));
  // A tile in hand is let go once it isn't where it was taken from any more (her move sent the draft back).
  createEffect(() => { const d = drag(); if (d && (d.from === undefined ? placedRack().has(d.tile.id) : props.cells.get(d.from)?.tile.id !== d.tile.id)) setDrag(null); });
  /** Where the dragged tile would land (highlighted): live over the board viewport (`zoom()` read so edge auto-pan updates it). */
  const dropAt = createMemo(() => { const d = drag(); zoom(); return d && travelled(d) ? cellAt(d.x, d.y, d.up) : null; });

  // (`dragged`: when the last drag ended, until the next press: a click that comes after it, on the tile it took, is no tap.
  // `far`: it went as far as a drag does, back where it began or not: 8 px, a finger on a placed tile 16 — rolled over the
  // tile it taps, it would take it two rows up, where a finger's tile hangs.)
  let dragged = 0, far = false, mouse = false;
  const travelled = (d: Drag, x = d.x, y = d.y) => Math.hypot(x - d.sx, y - d.sy) >= (d.up && d.from !== undefined ? 16 : 8);

  // In-board zoom (touch/pen double-tap, 2-finger pinch on the board, 1-finger pan while zoomed, auto-return on tile play/own exchange/end).
  const pointers = new Set<number>();
  let lastTap: { t: number; x: number; y: number; tile?: boolean; undo?: () => void } = { t: 0, x: 0, y: 0 }, tapDown = { t: 0, x: 0, y: 0 }, pinchEnd = 0, wantReturn = false, tapped = false;
  let pan: { id: number; x: number; y: number; zx: number; zy: number; on: boolean } | null = null;
  let pinch: { ids: [number, number]; d: number; s: number; bx: number; by: number } | null = null;
  // (The page itself zoomed, by a pinch off the board: two fingers are the browser's then, on the board too — nothing else there
  // could zoom the page back out.)
  const [paged, setPaged] = createSignal(false);
  const settle = () => { if (wantReturn && !drag() && !pointers.size) { wantReturn = false; setZoom({ s: 1, x: 0, y: 0, smooth: true }); } };
  const vpDown = (e: PointerEvent) => {
    if (e.pointerType !== 'mouse') tapDown = { t: e.timeStamp, x: e.clientX, y: e.clientY };
    if (zoomed() && !e.button && !pinch && !drag() && !(e.target as Element).closest('.tile.fresh'))
      pan = { id: e.pointerId, x: e.clientX, y: e.clientY, zx: zoom().x, zy: zoom().y, on: false };
  };
  const vpMove = (e: PointerEvent) => {
    if (e.pointerType === 'mouse' && !e.buttons) { pan = null; return; }
    if (!pan && e.pointerType === 'touch' && zoomed() && !pinch && !drag() && pointers.size === 1) pan = { id: e.pointerId, x: e.clientX, y: e.clientY, zx: zoom().x, zy: zoom().y, on: false };
    if (!pan || pan.id !== e.pointerId || pinch || drag()) return;
    const dx = e.clientX - pan.x, dy = e.clientY - pan.y;
    if (!pan.on && Math.hypot(dx, dy) < 8) return;
    if (!pan.on) { pan.on = true; try { viewport.setPointerCapture?.(e.pointerId); } catch { /* synthetic or ended pointer */ } }
    setZoom(clampZ(zoom().s, pan.zx + dx, pan.zy + dy));
  };
  const vpUp = (e: PointerEvent) => {
    const wasPan = pan?.id === e.pointerId ? pan : null;
    if (wasPan) pan = null;
    if (wasPan?.on) { dragged = Date.now(); lastTap.t = 0; return; }
    // Touch/pen double-tap zoom (WebKit reports "mouse" on click events, so detect via pointerup; gap measured release → next press).
    const none = { t: 0, x: 0, y: 0 };
    if (e.pointerType === 'mouse' || pinch || paged() || Date.now() - pinchEnd < 300 || Math.hypot(e.clientX - tapDown.x, e.clientY - tapDown.y) >= 16) { lastTap = none; return; }
    const t = e.timeStamp, r = viewport.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top, tile = !!(e.target as Element).closest('.tile.fresh');
    // (Where a drafted tile is, or was just put, only within half a square: adjacent ones are tapped in quick succession.)
    const reach = tile || lastTap.tile ? viewport.clientWidth / cols * zoom().s / 2 : 40;
    if (lastTap.t && tapDown.t - lastTap.t < 300 && t - tapDown.t < 300 && Math.hypot(x - lastTap.x, y - lastTap.y) < reach) {
      const undo = lastTap.undo;
      lastTap = none; dragged = Date.now();
      if (zoomed()) { setZoom({ s: 1, x: 0, y: 0, smooth: true }); undo?.(); }
      else { undo?.(); zoomAbout(2.1, x, y, r.width / 2, r.height / 2, true); }
    } else lastTap = t - tapDown.t < 300 ? { t, x, y, tile: tile || selected() !== null } : none;
  };
  const vpCancel = (e: PointerEvent) => { if (pan?.id === e.pointerId) pan = null; lastTap.t = 0; };
  onMount(() => {
    // A pinch's fingers: those on the board, or one on it and one beside it that came down together (a thumb resting there is no
    // pinch, nor is a finger that has a tile). `down`: how many were down as of the last event; `first`: since when.
    let down = 0, first = 0, beside = false;
    const boardTouches = (e: TouchEvent) => { const all = [...e.touches], on = all.filter(t => viewport.contains(t.target as Node)); return beside && on.length ? all : on; };
    const two = (bt: Touch[]) => {
      const r = viewport.getBoundingClientRect(), [a, b] = [bt[0], bt[1]];
      return { d: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), x: (a.clientX + b.clientX) / 2 - r.left, y: (a.clientY + b.clientY) / 2 - r.top };
    };
    const anchor = (bt: Touch[]) => {
      const t = two(bt), z = zoom();
      pinch = { ids: [bt[0].identifier, bt[1].identifier], d: Math.max(1, t.d), s: z.s, bx: (t.x - z.x) / z.s, by: (t.y - z.y) / z.s };
    };
    const ts = (e: TouchEvent) => {
      const d = drag(), t = Date.now(), alone = !down || e.touches.length === e.changedTouches.length;
      if (alone) first = t;
      down = e.touches.length; beside = !d && t - first < 300;
      const bt = boardTouches(e);
      pinch = null;
      // (Another finger while one has a tile is kept from Chrome: sliding by, it has the drop taken for a flick and the next tap lost.)
      if (d && !alone && e.cancelable) e.preventDefault();
      if (bt.length < 2 || paged() || (d && travelled(d))) return;   // a tile in the air stays in hand
      if (e.cancelable) e.preventDefault();
      setDrag(null); pan = null; anchor(bt);
    };
    const tm = (e: TouchEvent) => {
      const bt = boardTouches(e);
      if (!pinch || bt.length < 2) { if (pan?.on && e.cancelable) e.preventDefault(); return; }
      if (e.cancelable) e.preventDefault();
      if (pinch.ids[0] !== bt[0].identifier || pinch.ids[1] !== bt[1].identifier) { anchor(bt); return; }
      const t = two(bt), s = Math.min(2.6, Math.max(1, pinch.s * t.d / pinch.d));
      setZoom(clampZ(s, t.x - pinch.bx * s, t.y - pinch.by * s));
    };
    const te = (e: TouchEvent) => {
      const bt = boardTouches(e);
      down = e.touches.length;
      if (bt.length < 2 && pinch) { pinch = null; pinchEnd = Date.now(); dragged = pinchEnd; if (zoom().s < 1.15) setZoom({ s: 1, x: 0, y: 0, smooth: true }); }
      else if (bt.length >= 2 && pinch && (pinch.ids[0] !== bt[0].identifier || pinch.ids[1] !== bt[1].identifier)) anchor(bt);
    };
    const pDown = (e: PointerEvent) => { pointers.add(e.pointerId); if (!viewport.contains(e.target as Node)) lastTap.t = 0; };
    const pUp = (e: PointerEvent) => { if (pan?.id === e.pointerId) pan = null; if (mineIs(e)) setDrag(null); pointers.delete(e.pointerId); queueMicrotask(settle); };
    // (Narrower than the page as well: with an iPhone's Safari zoomed by its own "aA" the scale isn't 1 at rest — react-native-web
    // issue 2779, read 2026-12-30.)
    const pz = () => { const V = visualViewport, z = !!V && V.scale > 1.01 && V.width * 1.01 < document.documentElement.clientWidth; if (z && zoomed()) setZoom({ s: 1, x: 0, y: 0, smooth: false }); setPaged(z); };
    pz();
    visualViewport?.addEventListener('resize', pz);
    addEventListener('touchstart', ts, { passive: false }); addEventListener('touchmove', tm, { passive: false });
    addEventListener('touchend', te); addEventListener('touchcancel', te);
    addEventListener('pointerdown', pDown, true); addEventListener('pointerup', pUp); addEventListener('pointercancel', pUp);
    onCleanup(() => {
      visualViewport?.removeEventListener('resize', pz);
      removeEventListener('touchstart', ts); removeEventListener('touchmove', tm);
      removeEventListener('touchend', te); removeEventListener('touchcancel', te);
      removeEventListener('pointerdown', pDown, true); removeEventListener('pointerup', pUp); removeEventListener('pointercancel', pUp);
    });
  });
  /** While zoomed: the board moved just far enough that `cell`, with `by` squares around it, is in sight. */
  const reveal = (cell: number, by: number) => {
    if (!zoomed()) return;
    const z = zoom(), W = viewport.clientWidth, H = viewport.clientHeight, cw = W / cols * z.s, ch = H / rows * z.s;
    const keep = (o: number, i: number, q: number, S: number) => { const a = o + i * q, k = by * q; return a < k ? o + (k - a) : a + q > S - k ? o - (a + q - (S - k)) : o; };
    setZoom(clampZ(z.s, keep(z.x, cell % cols, cw, W), keep(z.y, Math.floor(cell / cols), ch, H), true));
  };
  // (The typing arrow here; a square focused from the keyboard in its onFocus: the browser scrolls no `overflow: clip` box to it.)
  createEffect(() => { const c = cursor(); if (c) untrack(() => { reveal(c.cell, tapped ? 0 : 1); tapped = false; }); });
  // (Android reads a pan begun within ~24 px of the screen's edge as Back.)
  onBack(zoomed, () => { pan = null; setZoom({ s: 1, x: 0, y: 0, smooth: true }); });
  // Edge auto-pan while dragging a tile on a zoomed board: once the tile has been 48 px inside the viewport, or is taken toward
  // that edge, and has stayed within 24 px of it or past it for 250 ms (so entering from the rack never pans prematurely).
  const holding = createMemo(() => !!drag() && zoomed());
  createEffect(on(holding, h => {
    if (!h) return;
    let raf = 0, inside = false, since = 0, prevT = performance.now();
    const EDGE = 24, PX_PER_MS = 0.5;
    const f = (nowT: number) => {
      raf = requestAnimationFrame(f);
      const dt = Math.min(50, Math.max(0, nowT - prevT));
      prevT = nowT;
      const d = drag(); if (!d) return;
      const r = viewport.getBoundingClientRect(), x = d.x - r.left, y = d.y - d.up - r.top, m = Math.min(x, y, r.width - x, r.height - y);
      if (m > 48) inside = true;
      // How hard an edge pulls, by how far into its zone the tile is (one held over a square there hardly moves the board), and
      // fully past it: a finger pushed to the side of a phone's screen is. Not below the board, nor well right of it: the rack.
      const near = (v: number) => Math.min(1, Math.max(0, 1 - v / EDGE));
      const pull = (v: number, size: number, went: number) => {
        const p = y > r.height || x > r.width + EDGE ? 0 : near(v) - near(size - v);
        return inside || went * Math.sign(p) < -8 ? p : 0;
      };
      const px = pull(x, r.width, d.x - d.sx), py = pull(y, r.height, d.y - d.sy);
      if (!px && !py) { since = 0; return; }
      since ||= nowT;
      if (nowT - since < 250) return;
      const z = zoom(), step = dt * PX_PER_MS;
      setZoom(clampZ(z.s, z.x + px * step, z.y + py * step));
    };
    raf = requestAnimationFrame(f);
    onCleanup(() => cancelAnimationFrame(raf));
  }));
  // The whole board again once my move is in (the rack changes), hers arrives or the game is over. (One memo: the game is read
  // again every 30 s, changed or not, and a zoom must outlast that.)
  createEffect(on(createMemo(() => `${rackKey()}|${props.arrivedKey}|${!!props.done}`), () => { if (zoomed()) { wantReturn = true; settle(); } }, { defer: true }));
  const tap = (cell: number) => {
    if (Date.now() - dragged < 400) return;
    const p = props.cells.get(cell), c = cursor();
    const undone = (f?: () => void) => { lastTap.undo = () => batch(() => { f?.(); setCursor(c); }); };
    // A placed blank is tapped to choose its letter again; any other placed tile goes back to the rack.
    if (p?.fresh) undone(() => { const at = props.cells.get(cell); if (at ? at.tile.id === p.tile.id : rack().some(k => k.id === p.tile.id && k.blank === p.tile.blank && k.letter === p.tile.letter)) props.onPlace(p.tile, cell); });
    if (p?.fresh && p.tile.blank && props.onBlank) { props.onBlank(cell); return; }
    if (p?.fresh) { props.onReturn(cell); return; }
    if (p) return;
    const id = selected();
    const t = id !== null ? rack().find(x => x.id === id) : undefined;
    if (t) {
      undone(() => {
        if (props.cells.get(cell)?.tile.id === t.id || t.blank) props.onReturn(cell);
        if (rack().some(k => k.id === t.id && k.blank === t.blank && k.letter === t.letter)) setSelected(t.id);
      });
      props.onPlace(t, cell); setSelected(null); return;
    }
    // Tapping an empty square again turns the typing arrow.
    if (props.done) return;
    undone();
    tapped = zoomed();
    setCursor({ cell, down: c?.cell === cell ? !c.down : false });
  };

  /** The typing arrow moves on to the next free square in its direction. */
  const advance = (cell: number) => {
    const c = cursor();
    if (!c) return;
    const step = c.down ? cols : 1;
    let n = cell + step;
    while (n < rows * cols && props.cells.has(n) && (c.down || Math.floor(n / cols) === Math.floor(cell / cols))) n += step;
    // (At the board's edge it stays on the tile just placed, unseen: Backspace still takes that one back. Not set again there:
    // every re-read of the game comes through here, and setting it moves a zoomed board to it.)
    if (n < rows * cols && (c.down || Math.floor(n / cols) === Math.floor(cell / cols))) setCursor({ cell: n, down: c.down });
  };

  const onKey = (e: KeyboardEvent) => {
    // (The browser's shortcuts — Ctrl+R, Cmd+C… — stay the browser's.)
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (wrap.querySelector('[role=dialog], .exchange') || (e.target as HTMLElement)?.closest?.('input, textarea, select, [role=dialog]')) return;
    // (A button keeps the focus once clicked — Shuffle, say. Enter is its own; a key the board takes gives the focus back.)
    const button = (e.target as HTMLElement)?.closest?.<HTMLElement>('button, a, summary');
    if (button && e.key === 'Enter') return;
    const taken = () => { e.preventDefault(); button?.blur(); };
    if (e.key === 'Enter' && props.canPlay && !(e.target as HTMLElement)?.closest?.('[role=grid]')) { if (!e.repeat) play(); e.preventDefault(); return; }
    if (e.key === 'Enter' && (e.target as HTMLElement)?.closest?.('[role=grid]')) return;
    if (e.key === 'Escape') { if (!placedRack().size && !cursor() && selected() === null && zoomed()) setZoom({ s: 1, x: 0, y: 0, smooth: true }); else { props.onRecall(); setCursor(null); setSelected(null); } taken(); return; }
    // Letters typed on the focused board start at the focused square, across, when no typing arrow is set.
    const k = e.key.length === 1 ? e.key.toUpperCase() : '';
    if (!props.done && !cursor() && /^[A-Z]$/.test(k) && grid.contains(document.activeElement) && !props.cells.has(focus())) setCursor({ cell: focus(), down: false });
    const c = cursor();
    if (!c) return;
    if (e.key === 'Backspace') {
      const prev = [...props.cells.entries()].filter(([i, p]) => p.fresh && i <= c.cell && (c.down ? i % cols === c.cell % cols : Math.floor(i / cols) === Math.floor(c.cell / cols))).map(([i]) => i).sort((a, b) => b - a)[0];
      if (prev !== undefined) { props.onReturn(prev); setCursor({ cell: prev, down: c.down }); }
      taken();
      return;
    }
    if (!/^[A-Z]$/.test(k)) return;
    const t = rack().find(x => x.letter === k && !x.blank) ?? rack().find(x => x.blank);
    if (!t || props.cells.has(c.cell)) return;
    props.onPlace(t.blank ? { ...t, letter: k } : t, c.cell);
    taken();
  };
  addEventListener('keydown', onKey);
  onCleanup(() => removeEventListener('keydown', onKey));

  // Drag: the ghost sits above the finger (a finger hides what it covers); the cell under the ghost's centre inside the
  // visible viewport is the drop target, and anywhere below the board returns the tile.
  const GHOST_UP = 44;
  /** How far above a finger at `y` its tile hangs: less near the foot of the screen, where a landscape board ends. */
  const lift = (y: number) => {
    const foot = viewport.getBoundingClientRect().bottom;
    return foot < innerHeight - GHOST_UP - 16 ? GHOST_UP : Math.max(1, y - foot + 6, Math.min(GHOST_UP, innerHeight - 16 - y));
  };
  const cellAt = (x: number, y: number, up = 0): number | null => {
    const vr = viewport.getBoundingClientRect();
    if (x < vr.left || x >= vr.right || y - up < vr.top || y - up >= vr.bottom) return null;
    const r = grid.getBoundingClientRect();
    const cx = Math.floor((x - r.left) / (r.width / cols)), cy = Math.floor((y - up - r.top) / (r.height / rows));
    return cx >= 0 && cx < cols && cy >= 0 && cy < rows ? cy * cols + cx : null;
  };
  const start = (e: PointerEvent, tile: Tile, from?: number) => {
    // (The left button only: where a right press opens the menu, the menu takes its release, and the tile would follow the pointer.)
    if (e.button || pinch || (drag() && !e.isPrimary)) return;
    try { (e.currentTarget as Element).setPointerCapture?.(e.pointerId); } catch { /* synthetic or ended pointer */ }
    // A finger hides what it covers: the ghost (and the drop point) sit above it. A mouse drops where it points.
    far = false; mouse = e.pointerType !== 'touch';
    setDrag({ finger: e.pointerId, tile, x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, from, up: e.pointerType === 'touch' ? lift(e.clientY) : 0 });
  };
  // (Another finger on the screen meanwhile moves, drops and cancels nothing.)
  const mineIs = (e: PointerEvent) => { const d = drag(); return d?.finger === e.pointerId ? d : null; };
  const move = (e: PointerEvent) => { const d = mineIs(e); if (d) { if (e.pointerType === 'mouse' && !e.buttons) { setDrag(null); return; } far ||= travelled(d, e.clientX, e.clientY); setDrag({ ...d, x: e.clientX, y: e.clientY, up: d.up && lift(e.clientY) }); } };
  /** Chrome takes a finger's drag for a flick of the page, and ignores the taps of the next half second (they'd "stop" it):
   *  kept from it. (It sends touchmove only once a touch is no tap; other browsers might lose taps by this.) */
  const touchmove = { handleEvent: (e: TouchEvent) => { if (drag() && /Chrome\//.test(navigator.userAgent) && e.cancelable) e.preventDefault(); }, passive: false };
  const end = (e: PointerEvent) => {
    const d = mineIs(e);
    if (!d) return;
    setDrag(null);
    const r0 = viewport.getBoundingClientRect();
    // Under 8 px from where it began nothing moves: a tap (the click handlers place, select or return), or by mouse, having
    // gone further, a drag called off.
    const went = travelled(d, e.clientX, e.clientY);
    if (went || (mouse && far)) dragged = Date.now();
    if (!went) return;
    const target = cellAt(e.clientX, e.clientY, d.up);
    const below = e.clientY - d.up > r0.bottom;
    // A rack tile dropped on the rack moves there (players rearrange constantly).
    const rk = rackEl?.getBoundingClientRect();
    const onRack = !!rk && e.clientY >= rk.top - 10 && e.clientY <= rk.bottom + 10 && e.clientX >= rk.left - 10 && e.clientX <= rk.right + 10;
    if (d.from === undefined && onRack && props.onReorder) {
      const slots = [...rackEl!.children].filter((_, i) => props.rack[i]?.id !== d.tile.id).map(c => c.getBoundingClientRect());
      let to = slots.findIndex(s => e.clientX < s.left + s.width / 2);
      if (to < 0) to = slots.length;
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
  let fitted = 0;
  const fit = () => {
    if (!viewport || !wrap?.isConnected) return;
    // (The page's own height, the browser's bars shown: zooming in, the keyboard or a bar sliding away mustn't resize the board.)
    const vh = document.documentElement.clientHeight;
    // (Above a finished board — a finished game's cards — only up to 100 px counts: nothing below it waits for a tap,
    // and the page scrolls to it.)
    const above = wrap.getBoundingClientRect().top + scrollY, top = props.done ? Math.min(above, 100) : above;
    const beside = getComputedStyle(wrap).display === 'grid';
    // Below the board only the turn's controls must fit (scores, rack, status, actions) — on a finished board what is
    // above the rack's place (the scores, the last move, the puzzle's verdict); the rest may scroll.
    const end = !props.done && actions?.isConnected ? actions : topEnd;
    const controls = end.getBoundingClientRect().bottom - side.getBoundingClientRect().top;
    const room = vh - top - (beside ? 20 : controls + Math.max(12, parseFloat(getComputedStyle(wrap.closest('main')!).paddingBottom) || 0));
    // (260–400 px side column + 20 px gap match style.css `.board-wrap` grid.)
    const across = beside ? wrap.clientWidth - Math.min(400, Math.max(260, wrap.clientWidth * 0.34)) - 20 : wrap.clientWidth;
    // (Never under ~16 px a square, or 80% of a narrow screen so Play stays on screen.)
    const w = `${Math.max(Math.min(across * 0.8, 240), Math.min(across, room))}px`;
    if (viewport.style.width !== w) viewport.style.width = w;
    // (The same squares stay in sight. Against the last fit's width: in a narrower window max-width has already cut this one's.)
    const cw = viewport.clientWidth;
    if (cw && cw !== fitted) {
      const r = fitted ? cw / fitted : 1;
      fitted = cw;
      if (zoomed()) setZoom(z => clampZ(z.s, z.x * r, z.y * r));
    }
  };
  onMount(() => {
    let raf = 0;
    const ro = new ResizeObserver(() => { cancelAnimationFrame(raf); raf = requestAnimationFrame(fit); });
    ro.observe(document.documentElement); ro.observe(side);
    addEventListener('resize', fit);
    fit();
    onCleanup(() => { cancelAnimationFrame(raf); ro.disconnect(); removeEventListener('resize', fit); });
  });
  return (
    <div class="board-wrap" ref={wrap} onPointerDown={() => { dragged = 0; }} onPointerMove={move} onPointerUp={end}>
      <div class="board-viewport" ref={viewport} classList={{ zoomed: zoomed(), paged: paged() }} onPointerDown={vpDown} onPointerMove={vpMove} onPointerUp={vpUp} onPointerCancel={vpCancel}>
      <div class="board" ref={grid} classList={{ smooth: zoom().smooth }} style={{ 'grid-template-columns': `repeat(${cols}, 1fr)`, transform: zoomed() || zoom().smooth ? `translate(${zoom().x}px, ${zoom().y}px) scale(${zoom().s})` : 'none' }} role="grid" aria-label="Board"
        onKeyDown={e => {
          // Arrow keys move the focus (one tab stop for the whole board); Enter or Space taps the focused square.
          const d = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -cols, ArrowDown: cols }[e.key];
          if (d !== undefined) {
            // (The typing arrow, where there is one, goes along: the next letter lands where the keys went.)
            const c = cursor(), at = c?.cell ?? focus(), n = at + d;
            if (n >= 0 && n < rows * cols && (Math.abs(d) !== 1 || Math.floor(n / cols) === Math.floor(at / cols))) {
              setFocus(n);
              if (c) setCursor({ cell: n, down: c.down });
              (grid.querySelectorAll('[role=gridcell]')[n] as HTMLElement | undefined)?.focus({ preventScroll: zoomed() });
            }
            e.preventDefault();
          // DESIGN §8 keyboard: letters type, Enter plays (the first press asks for the confirming one), Space taps a square.
          } else if (e.key === 'Enter') { if (!e.repeat && props.canPlay) play(); e.preventDefault(); e.stopPropagation(); }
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
                  classList={{ cur: cursor()?.cell === i() && !at(), down: !!cursor()?.down, drop: dropAt() === i() && !at() }}
                  aria-label={`${String.fromCharCode(65 + j())}${r + 1}: ${at() ? at()!.tile.letter : spoken(p) || (star ? 'centre' : 'empty')}`}
                  onFocus={e => { setFocus(i()); if (e.currentTarget.matches(':focus-visible')) reveal(i(), 1); }} onClick={() => { setFocus(i()); tap(i()); }}>
                  <Show when={at()} fallback={<span class="prem" aria-hidden="true">{star ? '★' : label(p)}</span>}>
                    <span class="tile" classList={{ fresh: !!at()!.fresh, arrived: at()!.arrived !== undefined, anim: !!at()!.anim, blank: !!at()!.tile.blank }}
                      style={at()!.anim ? { 'animation-delay': `${at()!.arrived! * 120}ms` } : {}}
                      onPointerDown={e => at()!.fresh && start(e, at()!.tile, i())} on:touchmove={untrack(() => at()!.fresh) ? touchmove : undefined}>
                      {at()!.tile.letter}<sub>{at()!.tile.blank ? '' : at()!.tile.value}</sub>
                    </span>
                  </Show>
                </div>
              );
            }}</For>
          </div>
        )}</For>
      </div>
      </div>
      <div class="side" ref={side}>
      {props.top}
      <div ref={topEnd} />
      <Show when={props.done && zoomed()}><div class="row gap-top"><button onClick={() => setZoom({ s: 1, x: 0, y: 0, smooth: true })}>Whole board (1×)</button></div></Show>
      <Show when={!props.done}>
      <div class="rack" role="group" aria-label="Your tiles" ref={rackEl}>
        {/* Fixed slots: a placed tile leaves a gap, so the others don't move under the finger. */}
        <For each={props.rack}>{t => (
          <Show when={!placedRack().has(t.id)} fallback={<span class="slot" />}>
            <button class="tile" classList={{ sel: selected() === t.id, lifted: drag()?.tile.id === t.id && dropAt() !== null }} aria-pressed={selected() === t.id}
              aria-label={t.blank ? 'blank' : `${t.letter}, ${t.value}`} onPointerDown={e => start(e, t)} on:touchmove={touchmove} onClick={() => {
                if (mouse && Date.now() - dragged < 400) return;
                // With the typing arrow set, a tapped tile goes there (the fast phone flow); else it is selected.
                const c = cursor();
                if (c && !props.cells.has(c.cell)) { props.onPlace(t, c.cell); return; }
                setSelected(s => s === t.id ? null : t.id);
              }}>
              {t.blank ? '' : t.letter}<sub>{t.blank ? '' : t.value}</sub>
            </button>
          </Show>
        )}</For>
      </div>
      <div class="muted status-line" classList={{ zoomed: zoomed() }}>{props.status}<Show when={zoomed()}><button class="unzoom" aria-label="1×, whole board" onClick={() => setZoom({ s: 1, x: 0, y: 0, smooth: true })}>1×</button></Show></div>
      <div class="row board-actions" ref={actions}>
        <button onClick={() => props.onShuffle()}>Shuffle</button>
        <button disabled={placedRack().size === 0} onClick={() => props.onRecall()}>Recall</button>
        {props.actions}
        <Show when={props.meanwhile} fallback={<button class="primary play" classList={{ confirm: !!props.confirming }} disabled={!props.canPlay}
          onClick={play} onKeyDown={e => { if (e.repeat) e.preventDefault(); }}>{props.playLabel ?? 'Play'}</button>}>
          {m => <button class="primary play" onClick={() => m().go()}>{m().label}</button>}</Show>
      </div>
      </Show>
      {props.bottom}
      </div>
      <Show when={drag()}>
        <span class="tile ghost" hidden={!travelled(drag()!)} style={{ transform: `translate(${drag()!.x}px, ${drag()!.y - drag()!.up}px) translate(-50%, -50%)` }}>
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

/** Updates a record's draft, clearing only when it still matches `was` (so a waking tab can't wipe a newer draft). */
export const mergeDraft = <T extends { draft?: [number, number][] }>(c: T | undefined, draft: [number, number][] | undefined, was: string): T | undefined =>
  c && (draft || JSON.stringify(c.draft ?? null) === was) ? { ...c, draft } : undefined;

/** The turns left once the bag is empty, in the bag's place on the bar (both scores must fit a phone beside it): `n` by the
 *  rule, one when the player not to move holds no tiles (`out`: DESIGN §2). */
export const turnsLeft = (n: number, out: boolean) => out || n === 1 ? '1 turn left' : `${n} turns left`;

/** The scores above the rack: mine first, an arrow at whoever is to move (none once it's over). */
export function Scorebar(props: { me: number; opp: number; oppName: string; turn?: 'me' | 'opp'; middle: string }) {
  return (
    <div class="scorebar">
      <span classList={{ turn: props.turn === 'me' }}><Show when={props.turn}><span class="arrow" classList={{ off: props.turn !== 'me' }} aria-hidden="true">{'▶\uFE0E '}</span></Show>You {props.me}</span>
      <span class="muted">{props.middle}</span>
      <span class="her" classList={{ turn: props.turn === 'opp' }}><span class="name">{props.oppName}</span> {props.opp}<Show when={props.turn}><span class="arrow" classList={{ off: props.turn !== 'opp' }} aria-hidden="true">{'◀\uFE0E'}</span></Show></span>
    </div>
  );
}

/** A turn on the board: placing (tap, drag, typing), the blank's letter, the live verdict, the confirming tap
 *  ("Confirm: QUIRE · 28", DESIGN §7c), exchange and pass, the dictionary note (DESIGN §3), the unseen tiles. The owner judges
 *  (`verdict` rejects with the reason to show) and moves (`play`, `exchange`, `pass` reject with the reason). */
export function Play(props: {
  layout: Layout;
  board: ArrayLike<number>;
  rack: ArrayLike<number>;
  /** The last move's new squares, highlighted (including while drafting); a new one animates in. */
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
  /** Tiles drafted on the board as [cell, boardCode] pairs, persisted across closes/reloads. */
  draft?: [number, number][];
  onDraft?: (draft: [number, number][] | undefined, was: string) => void;
  /** What the status line says while it's my turn and nothing is placed (default "Your turn."). */
  idle?: string;
  /** The owner's own work in progress ("Bot is thinking…"), shown in the status line. */
  busy?: string;
  /** What the status line says while it's the other side's turn. */
  waiting?: string;
  /** Play button label while it's the other side's turn (e.g. "Ana’s turn"). */
  waitingPlay?: string;
  /** What to do while it's the other side's turn, in Play's place (NetBoard's `meanwhile`). */
  meanwhile?: { label: string; go: () => void };
  /** The game's word graph's hash, for the dictionary note's lookup link. */
  list?: string;
  /** The game's tiles (its ruleset's), else this build's. */
  tiles?: Tiles;
  actions?: JSX.Element;
  top?: JSX.Element;
  bottom?: JSX.Element;
}) {
  const T = () => props.tiles ?? TILES;
  const restoreDraft = (draft: [number, number][] | undefined): Map<number, Placed> => {
    const out = new Map<number, Placed>();
    if (props.over || !draft?.length) return out;
    const t = T(), used = new Set<number>();
    for (const [cell, code] of draft) {
      if (cell < 0 || cell >= props.board.length || props.board[cell]) return new Map();
      const isBlank = !!(code & 0x80), need = isBlank ? 0 : code, letter = labelOf(code, t);
      if (!letter || (isBlank && !(code & 0x7f))) return new Map();
      let slot = -1;
      for (let i = 0; i < props.rack.length; i++) if (!used.has(i) && props.rack[i] === need) { slot = i; break; }
      if (slot < 0) return new Map();
      used.add(slot);
      out.set(cell, { tile: { id: slot, letter, value: isBlank ? 0 : valueOf(code, t), blank: isBlank }, fresh: true });
    }
    return out;
  };
  const initialDraft = restoreDraft(props.draft);
  const [placed, setPlaced] = createSignal(initialDraft);
  const [pref, setPref] = createSignal<number[]>(props.order ?? []);
  const [busy, setBusy] = createSignal('');
  const [err, setErr] = createSignal('');
  const [exchanging, setExchanging] = createSignal<Set<number> | null>(null);
  const [blank, setBlank] = createSignal<{ t: Tile; cell: number } | null>(null);
  const [verdict, setVerdict] = createSignal<Verdict | string | null>(null);
  const [confirming, setConfirming] = createSignal(false);
  const [anim, setAnim] = createSignal(false);
  const mine = () => props.myTurn && !props.over && !busy();
  const canDraft = () => !props.over && !busy();
  const order = createMemo(() => arrange(props.rack, pref()));
  const keep = (o: number[]) => { const codes = o.map(i => props.rack[i]); setPref(codes); props.onOrder?.(codes); };
  // (The same tiles, the same buttons: made anew at every re-read of the game — a receipt, a line of chat — they would drop
  // the click or the drag under way on one.)
  const rack = createMemo<Tile[]>(() => order().map(i => ({ id: i, letter: props.rack[i] ? labelOf(props.rack[i], T()) : '', value: valueOf(props.rack[i], T()), blank: props.rack[i] === 0 })), [],
    { equals: (a, b) => JSON.stringify(a) === JSON.stringify(b) });
  const boardCode = (tile: Tile, t: Tiles) => tile.blank ? 0x80 | codeOf(tile.letter, t) : codeOf(tile.letter, t);
  // Every draft change is saved to IDB at once: a write begun during pagehide never finishes (it reads before writing).
  const encodeDraft = (m: Map<number, Placed>, t: Tiles): [number, number][] | undefined =>
    m.size ? [...m].map(([cell, p]) => [cell, boardCode(p.tile, t)]) : undefined;
  let draftSaved = JSON.stringify(props.draft?.length ? props.draft : null);
  const saveDraft = () => {
    if (!props.onDraft) return;
    const enc = encodeDraft(untrack(placed), untrack(T)), key = JSON.stringify(enc ?? null), was = draftSaved;
    if (key === was) return;
    draftSaved = key;
    props.onDraft(enc, was);
  };
  /** A draft her move covered, back on the rack spelled as it stood: the word found isn't lost. */
  const spellOut = (d: [number, number][]) => keep(arrange(props.rack, [...[...d].sort((a, b) => a[0] - b[0]).map(([, c]) => c & 0x80 ? 0 : c), ...pref()]));
  if (props.draft?.length && !initialDraft.size) { if (!props.over) spellOut(props.draft); saveDraft(); }
  createEffect(on(placed, saveDraft, { defer: true }));
  // Opponent's move arrived while rack is unchanged: keep the draft intact unless any drafted square was covered (then
  // return the whole draft spelled in order on the rack, avoiding half-word fragments). Plain vars track previous
  // rack/over because `on(..., { defer })` passes `undefined` as `prev` on its first run.
  const rackKey = createMemo(() => Array.from(props.rack).join());
  const boardKey = createMemo(() => Array.from(props.board).join());
  const isOver = createMemo(() => props.over);
  let rackWas = untrack(rackKey), overWas = untrack(isOver);
  createEffect(on([rackKey, boardKey, isOver], ([r, , o]) => {
    const same = r === rackWas && o === overWas;
    rackWas = r; overWas = o;
    if (same) {
      if (blank() && props.board[blank()!.cell]) setBlank(null);
      const m = placed();
      if ([...m.keys()].some(c => props.board[c])) { spellOut(encodeDraft(m, T())!); setPlaced(new Map()); }
      return;
    }
    setPlaced(new Map()); setExchanging(null); setBlank(null);
  }, { defer: true }));
  createEffect(() => { if (!props.myTurn) setExchanging(null); });
  const hold = {};
  // Drafts persist in IDB, so auto-reload waits only for unsaved blank/exchange pickers or moves in flight.
  createEffect(() => { if ((!props.onDraft && placed().size) || blank() || exchanging()?.size || busy() || props.busy) holdReload.add(hold); else holdReload.delete(hold); });
  onCleanup(() => holdReload.delete(hold));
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
    const hl = props.arrived ?? [];
    Array.from(props.board).forEach((code, i) => { if (code) m.set(i, { tile: { id: -1 - i, letter: labelOf(code, T()), value: valueOf(code, T()), blank: !!(code & 0x80) }, arrived: hl.includes(i) ? hl.indexOf(i) : undefined, anim: anim() && hl.includes(i) }); });
    for (const [k, v] of placed()) m.set(k, v);
    return m;
  });

  // The verdict on the placement: asked again, the old one gone at once, when the placed tiles, the board, the layout or the
  // tiles change (all stable across background acks and shuffles); only the latest request's answer counts.
  let seq = 0;
  createEffect(() => {
    const p = placed();
    boardKey();
    const layout = props.layout;
    const t = T();
    // Re-evaluate once the word list finishes loading or recovers after Retry.
    props.idle;
    const n = ++seq;
    setVerdict(null);
    setConfirming(false);
    if (!p.size) return;
    const cols = layout.cols;
    const squares = [...p].map(([cell, x]) => [Math.floor(cell / cols), cell % cols, boardCode(x.tile, t)] as [number, number, number]);
    untrack(() => props.verdict(squares)).then(r => { if (n === seq) setVerdict(r); }, e => { if (n === seq) setVerdict(String((e as Error)?.message ?? e)); });
  });
  const ok = () => { const v = verdict(); return !!v && typeof v !== 'string' && v.words.length > 0 && v.words.every(w => w.valid); };
  createEffect(() => { const v = verdict(); if (v && typeof v !== 'string' && ok() && mine()) props.pending?.({ place: v.encoded }); });
  createEffect(() => { const x = exchanging(); if (x?.size && mine()) props.pending?.({ exchange: [...x].map(i => props.rack[i]) }); });
  const [dictNote, closeDictNote] = useDictNote(() => { const v = verdict(); return v && typeof v !== 'string' && v.words.some(w => !w.valid) ? v : null; });
  const playLabel = createMemo(() => {
    if (!props.myTurn && !props.over) return props.waitingPlay;
    const v = verdict();
    if (!v || !mine()) return undefined;
    if (typeof v === 'string') return 'Can’t play this';
    const bad = v.words.filter(w => !w.valid).map(w => spell(w.letters, T()));
    if (bad.length) return `${bad[0]} isn’t a word`;
    const main = spell(v.words[0]?.letters ?? [], T());
    return confirming() ? `Confirm: ${main} · ${v.score}` : `Play ${main} · ${v.score}`;
  });
  const status = () => {
    // (The owner's own first: "Playing…", "Bot is thinking…".)
    if (props.busy || busy()) return props.busy || busy();
    if (props.over) return '';
    const v = verdict();
    if (v === null) return mine() ? props.idle ?? (placed().size ? '\u00a0' : 'Your turn.') : placed().size ? '\u00a0' : props.waiting ?? '';
    if (typeof v === 'string') return v;
    const bad = v.words.filter(w => !w.valid).map(w => spell(w.letters, T()));
    if (bad.length) return `${bad.join(', ')} ${bad.length === 1 ? 'isn’t a word' : 'aren’t words'} in this game’s list.`;
    if (v.words.length === 1 && !v.bonus) return `${spell(v.words[0].letters, T())} · ${v.score}`;
    // (The total first: a long line is cut at its end, and on her turn no Play button says it.)
    return `${v.score} = ${v.words.map(w => `${spell(w.letters, T())} ${w.score}`).join(' + ')}${v.bonus ? ` + ${v.bonus} for all seven` : ''}`;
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
    if (!canDraft()) return;
    setExchanging(null); setBlank(null);
    if (t.blank && !t.letter) setBlank({ t, cell }); else setPlaced(m => new Map(m).set(cell, { tile: t, fresh: true }));
  };
  /** The tile on `cell` back to the rack, or all of them (not while a move is in flight; a blank's letter being chosen is
   *  dropped: it would land a second time). */
  const takeBack = (cell?: number) => {
    if (!canDraft()) return;
    setBlank(null);
    setPlaced(m => { const n = new Map(cell === undefined ? [] : m); if (cell !== undefined) n.delete(cell); return n; });
  };
  /** The letter chosen for the blank. */
  const choose = (letter: string) => { const b = blank()!; setBlank(null); setPlaced(m => new Map(m).set(b.cell, { tile: { ...b.t, letter }, fresh: true })); };
  // The keys while the blank's letters or an exchange is open (the board takes none then): a letter is the blank's, Escape
  // closes either.
  const onKey = (e: KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey || !(blank() || exchanging()) || (e.target as HTMLElement)?.closest?.('input, textarea, select')) return;
    const letter = e.key.length === 1 ? e.key.toUpperCase() : '';
    if (e.key === 'Escape') { setBlank(null); setExchanging(null); }
    else if (blank() && codeOf(letter, T()) > 0) choose(letter);
    else return;
    // (The board's own listener comes after this one, the picker closed: it would type the letter once more.)
    e.preventDefault(); e.stopImmediatePropagation();
  };
  addEventListener('keydown', onKey);
  onCleanup(() => removeEventListener('keydown', onKey));
  onBack(() => !!blank() || (!!exchanging() && mine()), () => { setBlank(null); setExchanging(null); });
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
  const canPlay = createMemo(() => mine() && ok() && !exchanging());
  return (
    <Board layout={props.layout} cells={cells()} rack={shownRack()} done={props.over}
      onPlace={place} onReturn={cell => takeBack(cell)}
      onReorder={(id, to) => { const o = order().filter(x => x !== id); o.splice(Math.min(to, o.length), 0, id); keep(o); }}
      onBlank={cell => { const p = canDraft() && placed().get(cell); if (p) setBlank({ t: { ...p.tile, letter: '' }, cell }); }}
      onShuffle={() => keep(shuffled(order()))} onRecall={() => takeBack()}
      onPlay={onPlay} canPlay={canPlay()} playLabel={playLabel()} confirming={confirming()} arrivedKey={arrivedKey()} meanwhile={props.myTurn || props.busy || busy() ? undefined : props.meanwhile}
      actions={<Show when={mine() && !exchanging()}>
        <Show when={props.exchange && props.bag !== undefined}><button disabled={props.bag! < 1} onClick={() => { setBlank(null); setConfirming(false); setExchanging(new Set<number>()); }}>Exchange…</button></Show>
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
            <div class="letters">{T().labels.slice(1).map(l => <button onClick={() => choose(l)}>{l}</button>)}</div>
            <div class="row"><button onClick={() => setBlank(null)}>Cancel</button>
              {/* (A placed blank: tapping it opens this picker, so its way back to the rack is here.) */}
              <Show when={placed().has(blank()!.cell)}><button onClick={() => takeBack(blank()!.cell)}>Back to the rack</button></Show></div>
          </div>
        </Show>
        <Show when={exchanging() && mine()}>
          <div class="exchange gap-top">
            <span>Tap the tiles to exchange{props.bag! < rack().length ? ` (${props.bag} at most: the bag has no more)` : ''}:</span>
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
        <Show when={props.bag !== undefined && !props.over}><details class="gap-top small"><summary>Tiles not yet seen ({unseen().n})</summary><p class="unseen">{unseen().text}</p></details></Show>
      </>} />
  );
}
