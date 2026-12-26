// DESIGN §3: the first play the list refuses says, once (bot and friend games alike), that the dictionary is Rejoinder's
// own open one, pointing to the word lookup.
import { createSignal, createEffect, onCleanup, Show } from 'solid-js';
import * as db from '../db';

/** Shown once a placement with a word the list refuses has stood for 1.5 s (not a prefix on the way to a word), the
 *  first time on this device. */
export function useDictNote(refused: () => unknown): [() => boolean, () => void] {
  const [on, setOn] = createSignal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));
  createEffect(() => {
    const p = refused();
    clearTimeout(timer);
    if (!p) return;
    timer = setTimeout(() => {
      if (refused() !== p) return;
      db.kv.get<number>('dictNoted').then(seen => { if (!seen) { setOn(true); db.kv.set('dictNoted', Date.now()); } }).catch(() => {});
    }, 1500);
  });
  return [on, () => setOn(false)];
}

/** `list`: the game's word list hash (the lookup searches the game's own list). */
export function DictNote(props: { on: boolean; close: () => void; list?: string }) {
  return <Show when={props.on}><p class="muted small dict-note">Rejoinder’s dictionary is its own open list, so a few words other games take aren’t in it (and vice versa). <a href={props.list ? `#/words/${props.list}` : '#/words'}>Look up a word</a> · <button class="link" onClick={() => props.close()}>OK</button></p></Show>;
}
