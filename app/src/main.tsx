// Frame-busting first (GitHub Pages can't send frame-ancestors; CSP meta can't carry it): the page stays hidden
// (style.css) unless it is the top-level browsing context.
import './style.css';

if (window.top !== window.self) {
  try { window.top!.location.href = window.location.href; } catch { /* sandboxed frame: stay hidden */ }
} else {
  // A "share move" link's fragment (DESIGN §5) leaves the address bar and the synced history before anything else runs;
  // the app applies it.
  const shared = /^#m=([A-Za-z0-9_-]+)$/.exec(location.hash)?.[1];
  if (shared) history.replaceState(null, '', location.pathname + location.search);
  document.documentElement.classList.add('top');
  // High contrast chosen in Settings (before the first paint).
  // High contrast (DESIGN §8): the system's "more contrast", or the Settings switch (Android's Chrome sets no
  // prefers-contrast) — one class, one set of rules (style.css html.hc).
  const sysHc = matchMedia('(prefers-contrast: more)');
  const hc = () => { let on = sysHc.matches; try { on ||= localStorage.getItem('hc') === '1'; } catch { /* storage blocked */ } document.documentElement.classList.toggle('hc', on); };
  hc();
  sysHc.addEventListener?.('change', hc);
  Promise.all([import('solid-js/web'), import('./ui/App'), import('./app')]).then(([{ render }, { App }, app]) => {
    app.boot(shared);
    render(App, document.getElementById('root')!);
  });
}
