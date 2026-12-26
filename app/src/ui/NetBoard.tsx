// A networked game's board (DESIGN §8): the referee's view of the game's state — board, my rack, scores, the bag, the
// moves — with the same placing UI as bot games; the live preview is the referee's (its word list loaded), the move
// signed by the game's protocol module (games.ts play), refusals said plainly.
import { createSignal, createResource, createMemo, createEffect, For, Show, onCleanup, ErrorBoundary, type JSX } from 'solid-js';
import * as RF from '../../../crates/referee/js/referee.ts';
import { Play, Scorebar, type Verdict } from './Board';
import * as db from '../db';
import { on } from '../bus';
import { identity } from '../keys';
import { refFor, viewOf, lexiconBytes } from '../apply';
import { play, declare, checkGame, dryRun, steerChoice, accWarm, friendLex, luckOf } from '../games';
import { withIntent } from '../intent';
import { Chat } from './Chat';
import { call as engine } from '../engine';
import { Review, replay, ABOUT_EVEN, type ReviewMove } from './Review';
import { LAYOUT as BUILD_LAYOUT, TILES, labelOf, evenLuck, layoutOf, tilesOf, refusal } from '../rules';
import { leveled, type Game } from '../model';

/** The referee's Preview statuses (ops.rs) other than a rule's refusal (9 with its rule: rules.ts refusal). */
const PREVIEW_REFUSAL: Record<number, string> = { 11: 'The word list isn’t loaded yet.' };

/** `clock`: whose time and how much (GameView's); `delivery`: my last move's delivery line, while it's hers to move. */
export function NetBoard(props: { id: string; clock?: string; delivery?: JSX.Element }) {
  const [tick, setTick] = createSignal(0);
  onCleanup(on(m => { if (m.t === 'changed' && (!m.game || m.game === props.id)) setTick(t => t + 1); }));
  const [data] = createResource(() => [props.id, tick()] as const, async ([id]) => {
    const g = await db.get<Game>('games', id);
    if (!g?.state) return null;
    return { g, v: await viewOf(g) };
  });
  // The word list for the preview and the move (and to check plays applied unchecked).
  const [words] = createResource(() => data()?.g.lexicon, async h => { await lexiconBytes(h); return true; });
  // Her plays applied unchecked (the worker has no word list) are checked once it is here (DESIGN §4: Check).
  // (Read safely: a list that can't be fetched shows why instead of breaking the board.)
  const wordsOk = () => words.state === 'ready' && !!words();
  createEffect(() => { if (wordsOk() && (data()?.g.flags ?? 0) & RF.Flag.unchecked) checkGame(props.id).catch(() => {}); });
  const v = () => data()?.v;
  const g = () => data()?.g;
  // The game's own board (its ruleset's), whatever this build plays.
  const LAYOUT = createMemo(() => v() ? layoutOf(v()!.ruleset) : BUILD_LAYOUT);
  const tiles = createMemo(() => v() ? tilesOf(v()!.ruleset) : TILES);
  const me = () => v()?.me ?? 0;
  const over = () => !!v()?.terminal && !v()!.terminal!.provisional;
  const [busy, setBusy] = createSignal('');
  const [err, setErr] = createSignal('');
  const myTurn = () => !!v() && !over() && v()!.toMove === me() && !busy();
  // Her last move's tiles stay highlighted until I place tiles.
  const arrived = createMemo(() => {
    const ms = v()?.moves ?? [];
    const last = ms[ms.length - 1];
    if (!last || last.seat === me()) return [] as number[];
    const pm = RF.decodeMove(last.move);
    if (!('place' in pm)) return [];
    const { down, row, col, tiles } = pm.place;
    return tiles.map((t, i) => t ? (down ? row + i : row) * LAYOUT().cols + (down ? col : col + i) : -1).filter(x => x >= 0);
  });
  /** The referee's verdict on a placement (its word list loaded). */
  const verdict = async (squares: [number, number, number][]): Promise<Verdict> => {
    const x = v(), game = g();
    if (!x || !game) throw 'Not a valid placement.';
    const r = await refFor(game, true).catch(e => { throw String((e as Error)?.message ?? e); });
    try {
      const p = RF.preview(r, x.ruleset, x.board, squares);
      return { encoded: p.move, score: p.score, bonus: p.bonus, words: p.words.map(w => ({ letters: [...w.tiles], score: w.score, valid: w.valid })) };
    } catch (e) {
      // (The rules' refusal, said as bot games say it.)
      throw e instanceof RF.RefereeError ? e.rule ? refusal(e.rule, squares.length, !x.board.some(c => c)) : PREVIEW_REFUSAL[e.status] ?? 'Not a valid placement.' : String(e);
    }
  };
  // Even luck (DESIGN §6b): the choice bit is worked out while a move is previewed (debounced) — and, warming the engine
  // and its running balance, for a stand-in move as the turn starts — so the confirm tap rarely waits for it.
  const even = createMemo(() => !!v() && evenLuck(v()!.ruleset));
  const choices = new Map<string, Promise<0 | 1>>();
  // (An exchange's encoding names only how many tiles: the tiles themselves go in the key — the kept ones decide.)
  const keyOf = (m: RF.Move) => `${g()?.head}:${[...RF.encodeMove(m)].join()}:${'exchange' in m ? [...m.exchange].sort().join() : ''}`;
  const choiceFor = (m: RF.Move) => {
    const k = keyOf(m);
    let c = choices.get(k);
    if (!c) {
      if (choices.size > 20) choices.clear();
      c = steerChoice(props.id, m);
      c.catch(() => choices.delete(k));
      choices.set(k, c);
    }
    return c;
  };
  let steerTimer: ReturnType<typeof setTimeout> | undefined;
  const ahead = (m: { place: Uint8Array } | { exchange: number[] }) => {
    clearTimeout(steerTimer);
    if (!even() || !myTurn()) return;
    let mv: RF.Move;
    if ('exchange' in m) mv = { exchange: m.exchange };
    else { const pm = RF.decodeMove(m.place); if (!('place' in pm)) return; mv = { place: pm.place }; }
    steerTimer = setTimeout(() => choiceFor(mv).catch(() => {}), 300);
  };
  onCleanup(() => clearTimeout(steerTimer));
  let warmed = '';
  // The head whose warm-up answered: until then the game's steering history is still being worked out (cold).
  let warm = '';
  createEffect(() => {
    const r = v()?.rack, head = g()?.head ?? '';
    if (!even() || !myTurn() || !r?.length || v()!.bag < 2 || warmed === head) return;
    warmed = head;
    setTimeout(() => choiceFor({ exchange: [r[0]] }).then(() => { warm = head; }, () => {}), 500);
  });
  /** The bit for this move (DESIGN §6b): the precomputed one, else computed now — waiting ~2 s from the confirm tap, up
   *  to ~10 s with "Drawing…" shown while the engine is cold (its tables not loaded, or this game's steering history not
   *  yet worked out by the turn's warm-up) — drawing plainly (0) past that or on failure, logged with the wait (the
   *  beta's report shows whether slow devices degrade even luck: `row`, logged once the move is signed here). */
  async function choose(m: RF.Move): Promise<{ bit: 0 | 1; row?: Record<string, unknown> }> {
    if (!even()) return { bit: 0 };
    // (No choice to make — a pass draws nothing; a draw of n tiles from fewer than 2n has one block (rules may_choose): its
    // STEER only settles the balance ahead of the next, and nothing waits for it.)
    const n = 'pass' in m ? 0 : 'exchange' in m ? m.exchange.length : m.place.tiles.filter(t => t).length;
    if (!n || (v()?.bag ?? 0) < 2 * n) { choiceFor(m).catch(() => {}); return { bit: 0 }; }
    const t0 = performance.now();
    let why = '', refused = false;
    // (A move the referee refuses fails as it is — play() says why — not as a steering failure.)
    const c = choiceFor(m).catch(e => { refused = e instanceof RF.RefereeError; why = String((e as Error)?.message ?? e).slice(0, 80); return null; });
    // The page going away (swiped off, the phone locked) mustn't lose the confirmed move: drawn plainly at once.
    // (pagehide counts whatever visibilityState still says: WebKit can fire it before the state turns hidden.)
    let away: (e?: Event) => void = () => {};
    const hidden = new Promise<null>(r => { away = e => { if (e?.type === 'pagehide' || document.visibilityState === 'hidden') { why = 'the page was hidden'; r(null); } }; });
    document.addEventListener('visibilitychange', away);
    addEventListener('pagehide', away);
    away();
    const within = (ms: number) => Promise.race([c, hidden, new Promise<undefined>(r => setTimeout(r, ms))]);
    let bit = await within(2000);
    if (bit === undefined && (!accWarm(g()!, v()!) || warm !== g()!.head)) {
      setBusy('Drawing…');
      try { bit = await within(8000); } finally { setBusy(''); }
      if (bit === undefined) why = 'over 10 s, the engine cold';
    } else if (bit === undefined) why = 'over 2 s';
    document.removeEventListener('visibilitychange', away);
    removeEventListener('pagehide', away);
    const ms = Math.round(performance.now() - t0);
    if (bit == null) return { bit: 0, row: refused ? undefined : { msg: 'plain draw: ' + why, ms } };
    return { bit, row: { choice: bit, ms } };
  }
  const say = (e: unknown) => e instanceof RF.RefereeError ? ({ 8: 'Not your turn now (another device moved, or the game ended).', 9: 'That move isn’t allowed.', 11: 'The word list isn’t loaded yet.', 14: 'This device’s clock looks wrong: check its date and time.' } as Record<number, string>)[e.status] ?? `Refused (${e.status}).` : String((e as Error)?.message ?? e);
  /** A move or a declaration on its way (the declarations' buttons wait for it: one thing at a time). */
  const [sending, setSending] = createSignal(false);
  /** A move, the confirming tap done (no fetch first, DESIGN §7c: a stale device's move forks, and the branch the
   *  opponent extends wins, §7b). Checked, then stored as an intent before even luck's wait (DESIGN §6b: a page swiped
   *  away in it doesn't lose the move — intent.ts), then signed. Rejects with what to say. */
  async function send(m: RF.Move) {
    setSending(true);
    try {
      await withIntent(await dryRun(props.id, m), m, async it => {
        const { bit, row } = await choose(m);
        const ev = await play(props.id, m, bit, it);
        // (Undefined from play: the service worker signed it meanwhile, drawn plainly — its own row says so.)
        if (ev && row) db.log({ game: props.id, ev: 'steer', hash: ev.id, ...row });
        return ev;
      });
    } catch (e) { throw say(e); }
    finally { setSending(false); }
  }
  const act = async (what: number, ask: string) => {
    if (sending() || !confirm(ask)) return;
    setErr(''); setBusy('Sending…'); setSending(true);
    try { await declare(props.id, what); } catch (e) { setErr(say(e)); } finally { setBusy(''); setSending(false); }
  };
  const flags = () => v()?.flags ?? 0;
  /** A proposal to end now, standing (DESIGN §2): hers to answer, or mine waiting. */
  const proposal = () => over() ? '' : flags() & RF.Flag.endTheirs ? `${g()!.oppName} proposes ending the game now, scores standing.` : flags() & RF.Flag.endMine ? `You proposed ending the game now: waiting for ${g()!.oppName}.` : '';
  /** Her last move in a line, while it's the newest. */
  const herLast = () => {
    const ms = v()?.moves ?? [], m = ms[ms.length - 1];
    if (!m || m.seat === me()) return '';
    const pm = RF.decodeMove(m.move), who = g()!.oppName;
    return 'pass' in pm ? `${who} passed.` : 'exchanged' in pm ? `${who} exchanged ${pm.exchanged} tile${pm.exchanged === 1 ? '' : 's'}.` : `${who} played ${m.word} for ${m.score}.`;
  };
  /** A move in the list; its word a link to its definition in the game's own list (DESIGN §8). */
  const moveLine = (m: RF.Played) => {
    const pm = RF.decodeMove(m.move);
    const who = m.seat === me() ? 'You' : g()!.oppName;
    if ('pass' in pm) return `${who} passed`;
    if ('exchanged' in pm) return `${who} exchanged ${pm.exchanged}`;
    return <>{who}: <a href={`#/words/${g()!.lexicon}/${m.word}`}>{m.word}</a> {m.score}</>;
  };
  // DESIGN §6b, §10: once the game is over for good, the whole deal (the referee's Deal) — review's static pass of my
  // moves and each side's luck, computed once and kept with the game (a finished game's numbers never change here).
  // (Not while her last play awaits Check: Deal answers 11 then — the Check effect above writes, and this follows.)
  const [deal] = createResource(() => over() && wordsOk() && !(flags() & RF.Flag.unchecked) && (v()?.moves.length ?? 0) > 1 && props.id, async id => {
    const x = await db.get<Game>('games', id);
    return x ? RF.deal(await refFor(x, true), await identity(), x.state) : null;
  });
  const dealt = () => deal.error ? null : deal();
  const [luck] = createResource(() => dealt() && props.id, luckOf);
  const myMoves = createMemo<ReviewMove[]>(() => {
    const d = dealt(), ms = v()?.moves ?? [];
    if (!d) return [];
    return replay(d.transcript, LAYOUT().rows, LAYOUT().cols).turns.flatMap((t, k) => (d.starter + k) % 2 !== me() || ms[k]?.seat !== me() ? [] : [{
      board: t.board, rack: t.rack, enc: t.enc, exch: t.enc[0] === 1 ? t.returned : undefined, kind: t.enc[0] >= 2 ? 'place' as const : t.enc[0] === 1 ? 'exchange' as const : 'pass' as const,
      words: ms[k].word ? [ms[k].word] : [], score: ms[k].score, tiles: t.enc[0] >= 2 ? t.enc.slice(4).filter(c => c).length : 0,
    }]);
  });
  /** DESIGN §2: the tiles left on each rack at the end (from the Deal's transcript; rack code 0 is a blank). */
  const leftovers = createMemo(() => {
    const d = dealt();
    if (!d) return '';
    const racks = replay(d.transcript, LAYOUT().rows, LAYOUT().cols).racks;
    const bySeat = d.starter === 0 ? racks : [racks[1], racks[0]];
    const l = (r: number[]) => r.map(c => c ? labelOf(c, tiles()) : 'blank').join(' ') || 'none';
    return `Tiles left: you ${l(bySeat[me()])} · ${g()!.oppName} ${l(bySeat[1 - me()])}`;
  });
  /** A seat's start, counted in its score as it plays (DESIGN §2: the second player's komi; §6b: a head start — model.ts
   *  fromView's `starts`). */
  const start = (seat: number) => g()?.starts?.[seat] ?? 0;
  const startLine = () => {
    const x = v();
    if (!x) return '';
    const who = (s: number) => s === me() ? 'Your start' : `${g()!.oppName}’s start`;
    // (Its parts: the second player's points and a head start.)
    const parts = (s: number) => { const k = s !== x.starter ? x.komi / 2 : 0, h = start(s) - k; return k && h ? ` (${k} as the second player, ${h} head start)` : ''; };
    return [0, 1].filter(s => start(s)).map(s => `${who(s)}: ${start(s)} point${start(s) === 1 ? '' : 's'}${parts(s)}`).join(' · ');
  };
  /** My margin after luck, net of any head start (DESIGN §6b: β = 1, so spread = margin + luck difference + handicap). */
  const skill = createMemo(() => {
    const t = v()?.terminal, l = luck.error ? null : luck();
    if (!t || !l || t.provisional || [1, 2, 3, 4, 5].includes(t.end)) return null;
    const spread = (me() === 0 ? t.margin : -t.margin) / 2;
    const mine = (me() === 1 ? v()!.handicap : -v()!.handicap) / 2;
    return { adj: Math.round(spread - mine - (l.me - l.opp)), head: mine };
  });
  /** The result screen credits skill rather than blaming the bag (DESIGN §6b): only the side that outplayed is told so,
   *  outside the "about even" band; a head-start game's line is about the head start, never "you outplayed"; nothing
   *  below the level gate (the score alone there, the luck numbers in review). */
  const credit = () => {
    const s = skill(), name = g()?.oppName, t = v()?.terminal;
    if (!s || !t || !leveled(t.scores)) return '';
    if (s.head === 0) return s.adj >= ABOUT_EVEN ? `You outplayed ${name} by ${s.adj}.` : '';
    // The receiver of the head start: how far above it they played.
    const x = s.head > 0 ? s.adj + s.head : -s.adj - s.head;
    return x >= ABOUT_EVEN ? (s.head > 0 ? `You played ${x} points above your head start.` : `${name} played ${x} points above the head start.`) : '';
  };
  return (
    <Show when={v()} fallback={<div class="card">Setting up the board…</div>}>
      {/* DESIGN §6b: the skill credit beside the result, above the board. */}
      <Show when={credit() || leftovers()}><div class="card"><Show when={credit()}><p class="skill">{credit()}</p></Show><Show when={leftovers()}><p class="muted small">{leftovers()}</p></Show></div></Show>
      <div class="card game">
        <Play layout={LAYOUT()} tiles={tiles()} board={v()!.board} rack={v()!.rack} arrived={arrived()} myTurn={myTurn()} over={over()} bag={v()!.bag}
          verdict={verdict} play={enc => { const pm = RF.decodeMove(enc); return 'place' in pm ? send({ place: pm.place }) : Promise.reject('Not a valid placement.'); }}
          exchange={tiles => send({ exchange: tiles })} pass={() => send({ pass: true })} pending={ahead} busy={busy()} list={g()?.lexicon}
          order={g()?.order} onOrder={order => db.update<Game>('games', props.id, c => c && { ...c, order })}
          waiting={`Waiting for ${g()!.oppName}’s move.`}
          idle={words.error ? 'This game’s word list isn’t on this device yet: connect once and reopen the game.' : words.loading ? 'Loading the word list…' : undefined}
          // DESIGN §2: after five scoreless turns the player to move may end it, scores standing.
          actions={<Show when={flags() & RF.Flag.mayEnd}><button disabled={sending()} onClick={() => act(RF.Declare.claimEnd, 'End the game now? The scores stand.')}>End the game</button></Show>}
          top={<>
            <Scorebar me={v()!.scores[me()] + start(me())} opp={v()!.scores[1 - me()] + start(1 - me())} oppName={g()!.oppName}
              turn={over() ? undefined : v()!.toMove === me() ? 'me' : 'opp'} middle={`${v()!.bag} in the bag`} />
            {/* Her last move, said (from a notification, the first thing wanted), else my last move's delivery; then the
                clock — two lines always (nbsp when empty), so the board doesn't change size between turns. */}
            {/* (The live region a wrapper that's always there: one inserted with its text isn't read out.) */}
            <div aria-live="polite"><Show when={proposal() || herLast()} fallback={props.delivery ?? <p class="muted small lastmove">{'\u00a0'}</p>}><p class="muted small lastmove">{proposal() || herLast()}</p></Show></div>
            <p class="muted small clock">{props.clock || '\u00a0'}</p>
          </>}
          bottom={<>
            <Show when={err()}><p class="bad" role="alert">{err()}</p></Show>
            <Show when={startLine()}><p class="muted small">{startLine()}{over() ? '' : ' (in the scores above)'}.</p></Show>
            <Show when={!over()}>
              <div class="row gap-top">
                <button class="link" disabled={sending()} onClick={() => act(RF.Declare.resign, 'Resign this game?')}>Resign</button>
                <Show when={flags() & RF.Flag.endTheirs}><button disabled={sending()} onClick={() => act(RF.Declare.endNow, `${g()!.oppName} proposes ending the game now with the scores as they stand. Agree?`)}>Agree to end now</button></Show>
                <Show when={!(flags() & RF.Flag.endMine) && !(flags() & RF.Flag.endTheirs) && v()!.moves.length >= 2}><button class="link" disabled={sending()} onClick={() => act(RF.Declare.endNow, `Propose ending the game now with the scores as they stand? It ends if ${g()!.oppName} agrees.`)}>Propose ending now</button></Show>
              </div>
            </Show>
          </>}
        />
      </div>
      {/* Chat right under the board, closed unless something's new (DESIGN §7c): never inside the board's fit. */}
      <Show when={g()?.kind === 'friend' && g()}>{x => <Chat g={x()} />}</Show>
      <Show when={dealt()}>
        <ErrorBoundary fallback={<div class="card"><p class="muted">The review couldn’t be made on this device.</p></div>}><div class="card">
          <Review moves={myMoves()} layout={LAYOUT()} tiles={tiles()} opp={g()!.oppName} luck={luck.error ? null : luck()} margin={v()?.terminal && leveled(v()!.terminal!.scores) ? skill()?.adj : undefined}
            review={h => engine({ op: 'review', game: { ruleset: v()!.ruleset, lex: friendLex(g()!) }, board: Uint8Array.from(h.board), rack: Uint8Array.from(h.rack), encoded: Uint8Array.from(h.enc), exchanged: h.exch ? Uint8Array.from(h.exch) : undefined })} />
        </div></ErrorBoundary>
      </Show>
      <div class="card">
        <b>Moves</b> <span class="muted">(newest first)</span>
        <ol class="moves" reversed>
          <For each={[...v()!.moves].reverse().slice(0, 100)}>{m => <li>{moveLine(m)}</li>}</For>
        </ol>
      </div>
    </Show>
  );
}
