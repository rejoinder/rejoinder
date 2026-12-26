// The third-party notices a build ships (DESIGN §12): /NOTICES.txt — the Rust crates compiled into the engine and the
// referee for wasm32 (each crate's licence files as published), the word lists' notices, the recovery phrase's word
// list, and the npm packages bundled into the app. Usage: node scripts/notices.mjs OUTFILE
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

const out = process.argv[2];
const MIT = `Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit
persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the
Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`;
if (!out) { console.error('usage: notices.mjs OUTFILE'); process.exit(2); }
const root = new URL('../../', import.meta.url).pathname;
const meta = JSON.parse(execFileSync('cargo', ['metadata', '--format-version', '1', '--filter-platform', 'wasm32-unknown-unknown'], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 }));
const byId = new Map(meta.packages.map(p => [p.id, p]));
const nodes = new Map(meta.resolve.nodes.map(n => [n.id, n]));
// Everything the engine and the referee link for wasm32 (normal dependencies only, not build or dev ones).
const want = new Set();
const walk = id => {
  if (want.has(id)) return;
  want.add(id);
  for (const d of nodes.get(id)?.deps ?? []) if (d.dep_kinds.some(k => k.kind === null)) walk(d.pkg);
};
for (const p of meta.packages) if (['engine', 'referee'].includes(p.name) && meta.workspace_members.includes(p.id)) walk(p.id);
const crates = [...want].map(id => byId.get(id)).filter(p => p && !meta.workspace_members.includes(p.id) || p?.name === 'wolges')
  .sort((a, b) => a.name.localeCompare(b.name));
const parts = ['Rejoinder — third-party notices', '', 'Rejoinder itself is free software under the GNU Affero General Public License, version 3 or later.', ''];
parts.push('== Rust crates linked into (or used to build) the engine and the referee ==', '');
// Identical licence texts (the Apache-2.0 text, most MIT ones differ only by holder) are printed once and referred to.
const seen = new Map();
for (const p of crates) {
  const dir = dirname(p.manifest_path);
  const files = existsSync(dir) ? readdirSync(dir).filter(f => /^(LICEN[CS]E|COPYING|NOTICE)/i.test(f)).sort() : [];
  parts.push(`-- ${p.name} ${p.version} (${p.license ?? 'see licence files'})${p.repository ? ' ' + p.repository : ''}`);
  for (const f of files) {
    const text = readFileSync(join(dir, f), 'utf8').trim();
    const first = seen.get(text);
    if (first) parts.push(`[${f}: the same text as ${first}]`);
    else { seen.set(text, `${p.name}'s ${f}`); parts.push('', `[${f}]`, text); }
  }
  parts.push('');
}
parts.push('== Word lists ==', '');
const lex = JSON.parse(readFileSync(join(root, 'data/lexicon/open-v0.manifest.json'), 'utf8'));
parts.push(typeof lex.attribution === 'string' ? lex.attribution : lex.attribution.text, '', readFileSync(join(root, 'data/lexicon/NOTICES.txt'), 'utf8').trim(), '');
parts.push(`The bots’ familiarity tiers (${lex.id}.tiers.bin.gz) are derived from ${lex.familiar.artifact.file} and so licensed CC BY-SA 4.0 (https://creativecommons.org/licenses/by-sa/4.0/).`, '');
parts.push('The recovery phrase uses the EFF large Diceware word list (https://www.eff.org/dice), CC BY 3.0 US, Electronic Frontier Foundation.', '');
parts.push('== Fonts ==', '', '-- Atkinson Hyperlegible Next (self-hosted from @fontsource/atkinson-hyperlegible-next)', '', readFileSync(join(root, 'app/licenses/atkinson-hyperlegible-next-OFL.txt'), 'utf8').trim(), '');
parts.push('== npm packages bundled into the app ==', '');
for (const name of ['solid-js', 'qrcode-generator']) {
  const dir = join(root, 'app/node_modules', name);
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  parts.push(`-- ${name} ${pkg.version} (${pkg.license})`);
  const files = readdirSync(dir).filter(f => /^LICEN[CS]E/i.test(f));
  for (const f of files) parts.push('', readFileSync(join(dir, f), 'utf8').trim());
  // (qrcode-generator ships no licence file: its source's header — copyright, "MIT", the QR Code trademark line — and
  // the MIT permission notice it refers to.)
  if (!files.length && existsSync(join(dir, 'qrcode.js'))) parts.push('', readFileSync(join(dir, 'qrcode.js'), 'utf8').split('\n').slice(0, 14).join('\n'), '', MIT);
  parts.push('');
}
writeFileSync(out, parts.join('\n') + '\n');
console.error(`notices: ${crates.length} crates`);
