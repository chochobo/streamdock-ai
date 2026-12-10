// Prints generated links with the verdict of the backend's URL step (WHATWG URL in
// src/shortcuts-config.mjs), so the Swift test can check the settings window never
// accepts a link the backend would skip (#48). Deterministic: same output every run.
const pick = (list, next) => list[next() % list.length];
let seed = 48;
const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648);
const schemes = ['http:', 'https:', 'HTTPS:', 'http:/', 'https://', 'http:\\\\', 'mailto:', 'ftp://', 'file://', 'h ttp://', ''];
const users = ['', '', '', 'u@', 'u:p@', '@', 'a b@'];
const labels = ['a', 'example', 'com', 'xn--a', 'XN--ab', '1', '255', '256', '0x1f', '0x', '09', '00', '', '한국', 'αβ', 'é', '٣', '_', '-', '*', '%41', ' ', 'ㅤ', '中', 'á', 'ß', 'ǅ'];
const hosts6 = ['[::1]', '[zz]', '[1::2::3]', '[::ffff:1.2.3.4]', '[fe80::1%25en0]', '[', ']'];
const ports = ['', '', ':', ':80', ':65535', ':65536', ':99999', ':0', ':+1', ':08', ':1a', '::80'];
const tails = ['', '/', '/a b', '?q=1', '#f', '\\x', '/%zz'];
const out = [];
for (let i = 0; i < 20000; i++) {
  const host = next() % 8 === 0 ? pick(hosts6, next) : Array.from({ length: 1 + (next() % 4) }, () => pick(labels, next)).join('.');
  const url = pick(schemes, next) + pick(users, next) + host + pick(ports, next) + pick(tails, next);
  const trimmed = url.trim();
  let ok = !!trimmed && !trimmed.startsWith('-');
  if (ok) { try { ok = ['http:', 'https:', 'mailto:'].includes(new URL(trimmed).protocol); } catch { ok = false; } }
  out.push([url, ok]);
}
process.stdout.write(JSON.stringify(out));
