// About (DESIGN §1): what Rejoinder is, the licence notices of what it distributes, and that it isn't affiliated
// with The New York Times or Crossplay (named only here and on "Coming from Crossplay?").
// (Only the attribution: a named JSON import keeps the rest of the manifest out of the bundle.)
import { attribution } from '../../../data/lexicon/open-v0.manifest.json';
import notices from '../../../data/lexicon/NOTICES.txt?raw';
import wolges from '../../../vendor/wolges/LICENSE.txt?raw';
import solid from '../../node_modules/solid-js/LICENSE?raw';
import { NETWORK } from '../config';

/** Where the source is offered (AGPL §13, DESIGN §12): set by the deploy (VITE_SOURCE_URL) once the public mirror exists. */
const SOURCE = import.meta.env.VITE_SOURCE_URL as string | undefined;

export function About() {
  return (
    <div class="card about">
      <h2>About Rejoinder</h2>
      <p>A free two-player word game. Rejoinder is not affiliated with The New York Times or Crossplay. <a href="#/crossplay">Coming from Crossplay?</a></p>
      <h3 class="section">The word list</h3>
      <p>{(attribution as { text: string }).text}</p>
      <details><summary>Notices</summary><p class="notice">{notices}</p></details>
      <h3 class="section">Software</h3>
      <p>Rejoinder is free software under the GNU Affero General Public License, version 3 or later{SOURCE ? <>: <a href={SOURCE}>its source</a></> : ''}.</p>
      <p>The move generator is derived from wolges (MIT License). The interface uses Solid (MIT License). The engine and the referee also use the RustCrypto crates (k256, sha2, hmac, hkdf, chacha20) and wasm-bindgen (MIT or Apache-2.0). <a href="/NOTICES.txt">All third-party notices</a>.</p>
      <details><summary>wolges licence</summary><p class="notice">{wolges}</p></details>
      <details><summary>Solid licence</summary><p class="notice">{solid}</p></details>
      {NETWORK ? <p>Recovery phrases use the EFF’s Diceware word list (CC BY 3.0 US).</p> : null}
      <p><a href="#/">Back to your games</a></p>
    </div>
  );
}
