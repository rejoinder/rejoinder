// `just build`'s accounting check (DESIGN §6b): the module this build names (crates/engine/accounting.pinned) must be
// pinned under data/e and LOAD with every ruleset, word list and leave table the build ships — else its new games would
// name a module that can't value them, forever. Bundled by vite.config.ts (rules.ts reads the build's lexicon) and run
// in node once the bundle is written.
import { readFileSync, existsSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { standardRuleset, LEXICON } from '../src/rules';
import { Accounting, ACCOUNTING, accountingPath, loadInput } from '../src/accounting';

export default function check(root: string): string {
  const file = `${root}/data/e/${accountingPath(ACCOUNTING)}`;
  if (!existsSync(file)) throw new Error(`accounting ${ACCOUNTING} isn't pinned under data/e (just accounting --pin)`);
  const wasm = gunzipSync(readFileSync(file));
  if (createHash('sha256').update(wasm).digest('hex') !== ACCOUNTING) throw new Error(`${file}: not the module its directory names`);
  const d = (path: string) => {
    for (const base of [`${root}/app/.dev/build/d`, `${root}/data/d`]) if (existsSync(`${base}/${path}`)) {
      const b = readFileSync(`${base}/${path}`);
      return path.endsWith('.gz') ? gunzipSync(b) : b;
    }
    throw new Error(`${path}: missing`);
  };
  const module = new WebAssembly.Module(wasm);
  const graph = d(LEXICON.graph), leaves = d(LEXICON.leaves);
  for (const even of [true, false]) new Accounting(module, loadInput(standardRuleset(even), graph, leaves)).load();
  return `accounting ${ACCOUNTING.slice(0, 12)}… loads with both rulesets, ${LEXICON.graph.slice(0, 12)}… and ${LEXICON.leaves.slice(0, 12)}…`;
}
