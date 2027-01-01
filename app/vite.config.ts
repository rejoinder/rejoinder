import { defineConfig, build, type Plugin } from 'vite';
import solid from 'vite-plugin-solid';
import { fileURLToPath } from 'node:url';
import { readdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const swEntry = fileURLToPath(new URL('./src/sw.ts', import.meta.url));

// The service worker is one classic script at /sw.js (never renamed: Safari removes a worker whose script disappears).
// Service workers can't import() or load modules reliably in every engine, so it is bundled as an IIFE on its own.
async function bundleSw(mode: string, precache: string[], later: string[] = []): Promise<string> {
  const out = await build({
    configFile: false,
    mode,
    logLevel: 'warn',
    define: { __PRECACHE__: JSON.stringify(precache), __PRECACHE_LATER__: JSON.stringify(later) },
    build: {
      write: false,
      emptyOutDir: false,
      minify: mode === 'production',
      lib: { entry: swEntry, formats: ['iife'], name: 'rejoinderSw', fileName: () => 'sw.js' },
    },
  });
  const res = Array.isArray(out) ? out[0] : out;
  if (!('output' in res)) throw new Error('unexpected sw build result');
  return (res.output[0] as { code: string }).code;
}

// CSP as a meta tag (GitHub Pages can't send headers; frame-ancestors is impossible in meta, see main.tsx). Relays and
// ntfy instances are chosen at runtime, hence https:/wss:. Dev adds what Vite's client and the local stack need.
function csp(): Plugin {
  let dev = false;
  return {
    name: 'rejoinder-csp',
    configResolved(c) { dev = c.command === 'serve'; },
    transformIndexHtml(html) {
      const p = [
        "default-src 'self'",
        "script-src 'self' 'wasm-unsafe-eval'",
        `style-src 'self'${dev ? " 'unsafe-inline'" : ''}`,
        `connect-src 'self' https: wss:${dev ? ' http://localhost:* ws://localhost:* ws://127.0.0.1:*' : ''}`,
        "img-src 'self' data:",
        "worker-src 'self'",
        "manifest-src 'self'",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
      ].join('; ');
      const out = html.replace('<!--CSP-->', `<meta http-equiv="Content-Security-Policy" content="${p}">`);
      // Link previews want absolute URLs: the official build names its host (forks keep the image's relative one).
      const host = process.env.VITE_OFFICIAL_HOST;
      return host ? out.replace('content="/og.png"', `content="https://${host}/og.png"`).replace('<meta property="og:type"', `<meta property="og:url" content="https://${host}/">\n  <meta property="og:type"`) : out;
    },
  };
}

// Dev: serve pinned artifacts like the deploy does (/e/<hash>/, /d/<hash>/ from data/, byte for byte but a pinned
// referee.wasm.gz unpacked), with app/.dev/{e,d} on top for builds that aren't committed yet.
function artifacts(): Plugin {
  return {
    name: 'rejoinder-artifacts',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const m = /^\/([ed])\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/.exec(req.url?.split('?')[0] ?? '');
        if (!m) return next();
        const { readFile } = await import('node:fs/promises');
        const { gunzipSync } = await import('node:zlib');
        for (const base of ['.dev', '../data']) {
          const f = fileURLToPath(new URL(`./${base}/${m[1]}/${m[2]}/${m[3]}`, import.meta.url));
          const body = await readFile(f).catch(() => m[3] === 'referee.wasm' ? readFile(f + '.gz').then(b => gunzipSync(b)).catch(() => null) : null);
          if (!body) continue;
          res.setHeader('Content-Type', m[3].endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream');
          res.setHeader('Cache-Control', 'no-cache');
          return res.end(body);
        }
        // A content-addressed file that isn't here is a 404, never the app shell (the engine would parse HTML).
        res.statusCode = 404;
        res.end('not found');
      });
    },
  };
}

function serviceWorker(): Plugin {
  let mode = 'development';
  return {
    name: 'rejoinder-sw',
    configResolved(c) { mode = c.mode; },
    configureServer(server) {
      server.middlewares.use('/sw.js', (_req, res, next) => {
        bundleSw(mode, []).then(code => {
          res.setHeader('Content-Type', 'text/javascript');
          res.setHeader('Cache-Control', 'no-cache');
          res.end(code);
        }, next);
      });
    },
    async generateBundle(_opts, bundle) {
      // The current referee too: a push handler and offline starts load it from this cache.
      const ref = process.env.VITE_REFEREE?.replace(/^\//, '');
      // The solo build (P0a) also the engine, word lists and leave table bot games load (scripts/lexicon.mjs), so it plays
      // offline from the start.
      // Network builds precache the shell and the referee, not the engine and its tables (≈0.8 MB gz) nor the
      // blocklist: on an invitee's first visit that download would compete with tap-to-rack (DESIGN §8: invite → Accept →
      // rack ≤300 KB); they come later (precache-later) or on first use.
      const lex = JSON.parse(process.env.VITE_LEXICON || '{}');
      const net = process.env.VITE_NETWORK !== '0';
      // (With the rungs' tier file, every bot plays offline; with the puzzle packs and their graphs, the puzzle.)
      const bot = [...new Set([lex.graph, lex.leaves, lex.vulgar, lex.weak, lex.tiers, ...(lex.puzzles ?? []).flatMap((p: { pack: string; graph: string }) => [p.pack, p.graph])])]
        .filter((x): x is string => !!x).map(f => `d/${f}`);
      // The accounting module new games name (DESIGN §6b): bot games steer through it, offline too (placed right after the
      // word graph and deferred view chunks in `later` — sw.ts precache).
      bot.splice(1, 0, `e/${readFileSync(fileURLToPath(new URL('../crates/engine/accounting.pinned', import.meta.url)), 'utf8').trim()}/accounting.wasm.gz`);
      const assets = Object.keys(bundle).filter(f => !f.endsWith('.map'));
      // (And the recovery phrase's word list — data/d's `wordlist`: Settings shows the phrase, or reads one typed, offline.)
      const dataD = fileURLToPath(new URL('../data/d', import.meta.url));
      const wordlists = net ? readdirSync(dataD).flatMap(h => {
        try { const m = JSON.parse(readFileSync(`${dataD}/${h}/manifest.json`, 'utf8')); return m.kind === 'wordlist' ? [`d/${h}/${m.file}`] : []; } catch { return []; }
      }) : [];
      // Walk entry + main.tsx's initial boot dynamicImports (and all static imports transitively) so __PRECACHE__ never
      // misses a boot dependency and every lazy route/dialog chunk defers automatically.
      const bootChunks = new Set<string>();
      const q: string[] = [];
      for (const [f, item] of Object.entries(bundle)) if (item.type === 'chunk' && item.isEntry) q.push(f, ...item.dynamicImports);
      while (q.length) {
        const f = q.pop()!;
        if (bootChunks.has(f)) continue;
        bootChunks.add(f);
        const item = bundle[f];
        if (item?.type === 'chunk') q.push(...item.imports);
      }
      const deferredJs = assets.filter(f => bundle[f]?.type === 'chunk' && !bootChunks.has(f));
      const later = net ? [...new Set([...bot.slice(0, 1), ...deferredJs, ...bot.slice(1), ...assets.filter(f => /engine/i.test(f)), ...wordlists, ...(lex.blocklist ? [`d/${lex.blocklist}`] : [])])] : [];
      const now = [...assets.filter(f => !later.includes(f)), ...(ref ? [ref] : []), ...(net ? [] : bot)];
      // (A page asks for the rest from Home and the game screen: sw.ts __PRECACHE_LATER__.)
      this.emitFile({ type: 'asset', fileName: 'sw.js', source: await bundleSw(mode, ['./', ...now], later) });
    },
  };
}

// `just build` fails unless the accounting module this build names is pinned and LOADs with what the build ships
// (scripts/accounting.ts, bundled here so rules.ts reads the build's lexicon as the app does).
function accountingCheck(): Plugin {
  return {
    name: 'rejoinder-accounting-check',
    apply: 'build',
    async closeBundle() {
      const out = await build({ configFile: false, logLevel: 'warn', build: { write: false, ssr: fileURLToPath(new URL('./scripts/accounting.ts', import.meta.url)), rollupOptions: { output: { format: 'es' } } } });
      const res = Array.isArray(out) ? out[0] : out;
      if (!('output' in res)) throw new Error('unexpected accounting check build result');
      const dir = mkdtempSync(join(tmpdir(), 'acc-'));
      try {
        writeFileSync(join(dir, 'check.mjs'), (res.output[0] as { code: string }).code);
        const check = (await import(join(dir, 'check.mjs'))).default as (root: string) => string;
        console.log(check(fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')));
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  };
}

export default defineConfig({
  plugins: [solid(), csp(), artifacts(), serviceWorker(), accountingCheck()],
  // A second dev server (scripts/chaos.sh) keeps its own dependency cache.
  cacheDir: process.env.VITE_CACHE_DIR ?? 'node_modules/.vite',
  define: { __PRECACHE__: '[]', __PRECACHE_LATER__: '[]' },
  server: { fs: { allow: ['..', '../crates'] } },
  // modulePreload off for WebKit bug 270357 (a failed modulepreload sticks in memory across reloads; fixed 2026-10-10,
  // recheck once stable Safari ships it — main.tsx imports `phrase` beside App so there is no extra round trip).
  build: { target: 'es2022', sourcemap: false, modulePreload: false },
  worker: { format: 'es' },
});
