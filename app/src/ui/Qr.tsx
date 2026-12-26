// QR codes (DESIGN §5, §7b): drawn as SVG from qrcode-generator (MIT, Kazuhiko Arase) — the short invite link is a
// sparse code a phone camera opens directly.
import qrcode from 'qrcode-generator';

export function Qr(props: { text: string; label: string; size?: number }) {
  const qr = qrcode(0, 'M');
  qr.addData(props.text);
  qr.make();
  const n = qr.getModuleCount(), q = 4;
  let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + q} ${r + q}h1v1h-1z`;
  return (
    <svg class="qr" role="img" aria-label={props.label} viewBox={`0 0 ${n + 2 * q} ${n + 2 * q}`} width={props.size ?? 200} height={props.size ?? 200} shape-rendering="crispEdges">
      <rect width="100%" height="100%" fill="#fff" /><path d={d} fill="#000" />
    </svg>
  );
}
