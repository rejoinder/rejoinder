// The word lookup (DESIGN §3, §14): whether a word is in this game's list — Rejoinder's own open one, so a few words
// other games take aren't in it, and vice versa — with its definitions, beside the two- and three-letter words.
import { createSignal, createResource, createMemo, For, Show } from 'solid-js';
import { LEXICON, shaOf } from '../rules';
import { call } from '../engine';

const lists = new Map<string, Promise<Set<string>>>();
/** A game's list by its graph's hash (#/words/<hash>), else this build's: the graph's words, from the engine worker. */
function words(graph: string): Promise<Set<string>> {
  let l = lists.get(graph);
  if (!l) {
    l = call<Uint8Array>({ op: 'words', graph }).then(b => new Set(new TextDecoder().decode(b).split('\n').filter(Boolean)));
    l.catch(() => lists.delete(graph));
    lists.set(graph, l);
  }
  return l;
}

/** A word's definitions: Wiktionary's rows, then Open English WordNet's (lexicon manifest `definitions.order`). */
async function defsOf(w: string): Promise<{ pos: string; text: string }[]> {
  if (!LEXICON.defs) return [];
  // (Offline, a shard not served or cut off on the way: no definitions shown.)
  const t = await fetch(`/d/${LEXICON.defs}/defs-${w.slice(0, 2)}.tsv`).then(r => r.ok ? r.text() : '').catch(() => '');
  return t.split('\n').map(l => l.split('\t')).filter(([x]) => x === w).map(([, pos, text]) => ({ pos: pos === 'oewn' ? '' : pos, text }));
}

/** `hash`: a game's graph (#/words/<hash>); `word`: one to look up at once (#/words/<hash>/<WORD>, from a game's moves). */
export function Words(props: { hash?: string; word?: string }) {
  const valid = () => !!props.hash && /^[0-9a-f]{64}$/.test(props.hash);
  // (This build's graph by its path: a bare hash costs its manifest's fetch first.)
  const hash = () => valid() && props.hash !== shaOf(LEXICON.graph) ? props.hash! : LEXICON.graph;
  const [q, setQ] = createSignal(props.word ?? '');
  const [all, { refetch }] = createResource(hash, words);
  // Guard reads so an error doesn't throw inside eager memos before the error message renders.
  const list = () => all.error ? undefined : all();
  const word = () => q().trim().toUpperCase();
  const [defs] = createResource(() => /^[A-Z]{2,15}$/.test(word()) ? word() : null, defsOf);
  // (Once per list, not per keystroke: the list has ~200,000 words.)
  const short = createMemo(() => { const s = [...(list() ?? [])]; return { twos: s.filter(w => w.length === 2).sort(), threes: s.filter(w => w.length === 3).sort() }; });
  const twos = () => short().twos;
  // The three-letter words, narrowed by the letters typed, in any order ("QI" finds QIS and QIN).
  const [has, setHas] = createSignal('');
  const threes = createMemo(() => {
    const want = [...has().toUpperCase().replace(/[^A-Z]/g, '')];
    return short().threes.filter(w => want.every(c => w.includes(c) && w.split(c).length - 1 >= want.filter(x => x === c).length));
  });
  return (
    <div class="card">
      <h2>Look up a word</h2>
      <p class="muted">Rejoinder’s dictionary is its own open list: a few words other games take aren’t in it, and a few it takes aren’t in theirs.</p>
      <input class="wide" placeholder="A word" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck={false} aria-label="Word to look up" value={q()} onInput={e => setQ(e.currentTarget.value)} />
      <Show when={/^[A-Z]{2,15}$/.test(word()) && list()}>
        <p class="big">{list()!.has(word()) ? `${word()} is a word ${valid() ? 'in that game' : 'here'}.` : `${word()} isn’t in ${valid() ? 'that game’s list' : 'this list'}.`}</p>
        <Show when={!defs.loading && !defs.error && defs()?.length}><ul>{defs()!.map(d => <li>{d.pos ? <i>{d.pos}</i> : null} {d.text}</li>)}</ul>
          <p class="muted small">Definitions from Wiktionary (CC BY-SA 4.0) and Open English WordNet (CC BY 4.0).</p></Show>
      </Show>
      <Show when={all.error}><p class="bad">{valid() ? 'That game’s word list couldn’t be loaded here' : 'The word list isn’t on this device yet'}: open Rejoinder once while online. <button class="link" disabled={all.loading} onClick={() => refetch()}>Try again</button></p></Show>
      <Show when={list()}>
        <details class="gap-top"><summary>Two-letter words ({twos().length})</summary>
          <p class="twos"><For each={twos()}>{w => <button class="link" onClick={() => { setQ(w); scrollTo({ top: 0, behavior: 'smooth' }); }}>{w}</button>}</For></p>
        </details>
        <details class="gap-top"><summary>Three-letter words</summary>
          <input class="gap-top" placeholder="Letters they contain" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck={false} aria-label="Letters the three-letter words contain" value={has()} onInput={e => setHas(e.currentTarget.value)} />
          <p class="muted small">{threes().length} words{has() ? ' with those letters' : ''}{threes().length > 400 ? ' (the first 400 shown: type letters to narrow them)' : ''}. Tap one for its definition.</p>
          <p class="twos"><For each={threes().slice(0, 400)}>{w => <button class="link" onClick={() => { setQ(w); scrollTo({ top: 0, behavior: 'smooth' }); }}>{w}</button>}</For></p>
        </details>
      </Show>
    </div>
  );
}
