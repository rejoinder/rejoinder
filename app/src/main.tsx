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
  // A tapped notification's game (sw.ts notificationclick), listened for before anything loads: it may be tapped as the app opens.
  navigator.serviceWorker?.addEventListener('message', e => { if (e.data?.t === 'open') location.hash = e.data.game ? '#/g/' + e.data.game : '#/'; });
  document.documentElement.classList.add('top');
  // Chrome on Windows scales OS Text size via full-page zoom when this meta is absent; with it, px-capped tiles and
  // game lines stop growing (Chromium 155 web_frame_widget_impl.cc; DESIGN §8).
  if (/Windows/.test(navigator.userAgent)) document.querySelector('meta[name="text-scale"]')?.remove();
  // High contrast chosen in Settings (before the first paint).
  // High contrast (DESIGN §8): the system's "more contrast", or the Settings switch (Android's Chrome sets no
  // prefers-contrast) — one class, one set of rules (style.css html.hc).
  let blocked = false;
  const sysHc = matchMedia('(prefers-contrast: more)');
  const hc = () => { let on = sysHc.matches; try { on = localStorage.getItem('hc') === '1' || on; } catch { blocked = true; } document.documentElement.classList.toggle('hc', on); };
  hc();
  sysHc.addEventListener?.('change', hc);
  // Safari < 16.4 and Firefox < 113 lack DecompressionStream / AbortSignal.timeout: say so before an invite can be accepted.
  const old = typeof DecompressionStream === 'undefined' || !AbortSignal.timeout;
  // A lost stylesheet leaves the app unstyled with no message: ask for it once more, else show the Try again card.
  const styled = () => new Promise<void>((res, rej) => {
    if (getComputedStyle(document.documentElement).getPropertyValue('--bg')) return res();
    const lost = document.querySelector<HTMLLinkElement>('link[rel=stylesheet]');
    if (!lost) return res();
    const again = lost.cloneNode() as HTMLLinkElement;
    again.onload = () => res(); again.onerror = () => rej(new Error('no stylesheet'));
    lost.replaceWith(again);
  });
  // (With modulePreload off for WebKit 270357, naming `phrase` here fetches it in the same round trip as App.)
  (old || blocked ? Promise.reject(new Error(old ? 'browser too old' : 'site data blocked')) : Promise.all([import('solid-js/web'), import('./ui/App'), import('./app'), import('./phrase'), styled()])).then(([{ render }, { App }, app]) => {
    const root = document.getElementById('root')!;
    root.textContent = '';
    app.boot(shared);
    render(App, root);
  }).catch(e => {
    console.error(e);
    const root = document.getElementById('root')!;
    const msg = old ? 'This browser is too old for Rejoinder. Update it (on an iPhone or iPad: iOS 16.4 or later), or open this page on another device.'
      : blocked ? 'Your browser keeps Rejoinder from saving data, where your games would be kept. Allow site data (cookies) for this site, then try again.'
      : 'Rejoinder couldn’t load. Check your connection.';
    root.innerHTML = `<main><div class="card"><p>${msg}</p><button class="primary">Try again</button></div></main>`;
    root.querySelector('button')!.onclick = () => { if (shared) history.replaceState(null, '', '#m=' + shared); location.reload(); };
  });
}
