import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, writeFile, readdir, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { iconSource, decodeIco, publicAddress, normalizeIcon, iconLinks, fetchFavicon, createShortcutIcons, ICON_PX } from '../src/shortcut-icons.mjs';

const solid = (size, color = { r: 200, g: 30, b: 30, alpha: 1 }) => sharp({ create: { width: size, height: size, channels: 4, background: color } }).png().toBuffer();
async function ico(entries) {
  // entries: [{ width, data }]
  const header = Buffer.alloc(6 + entries.length * 16);
  header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(entries.length, 4);
  let offset = header.length;
  entries.forEach((entry, i) => {
    const at = 6 + i * 16;
    header[at] = entry.width % 256; header[at + 1] = entry.width % 256;
    header.writeUInt16LE(1, at + 4); header.writeUInt16LE(32, at + 6);
    header.writeUInt32LE(entry.data.length, at + 8); header.writeUInt32LE(offset, at + 12);
    offset += entry.data.length;
  });
  return Buffer.concat([header, ...entries.map(entry => entry.data)]);
}
// An ICO BMP entry: header, bottom-up BGR(A) rows, then the 1-bit AND mask.
// pixel(x, y) -> [r, g, b, a] with y counted from the top; masked(x, y) -> transparent.
function bmp(width, height, bpp, pixel, masked = () => false, { mask = true, header = {} } = {}) {
  const stride = Math.ceil((width * bpp) / 32) * 4, maskStride = Math.ceil(width / 32) * 4;
  const data = Buffer.alloc(40 + stride * height + (mask ? maskStride * height : 0));
  data.writeUInt32LE(header.size ?? 40, 0); data.writeInt32LE(header.width ?? width, 4); data.writeInt32LE(header.height ?? height * 2, 8);
  data.writeUInt16LE(1, 12); data.writeUInt16LE(header.bpp ?? bpp, 14); data.writeUInt32LE(header.compression ?? 0, 16);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const [r, g, b, a] = pixel(x, y), at = 40 + (height - 1 - y) * stride + x * (bpp / 8);
    data[at] = b; data[at + 1] = g; data[at + 2] = r; if (bpp === 32) data[at + 3] = a;
    if (mask && masked(x, y)) data[40 + stride * height + (height - 1 - y) * maskStride + (x >> 3)] |= 0x80 >> (x & 7);
  }
  return data;
}
const rgba = icon => Array.from({ length: icon.width * icon.height }, (_, i) => Array.from(icon.raw.subarray(i * 4, i * 4 + 4)));
const meta = buffer => sharp(buffer).metadata();
async function tempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'streamdock-icons-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function eventually(get, timeout = 5000) {
  const end = Date.now() + timeout;
  for (;;) {
    const value = get();
    if (value) return value;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
async function serve(t, handler) {
  const requests = [];
  const server = http.createServer((req, res) => { requests.push({ url: req.url, headers: req.headers }); handler(req, res); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  return { origin: `http://127.0.0.1:${server.address().port}`, requests };
}

test('each shortcut kind maps to one picture source; the icon field wins', () => {
  assert.deepEqual(iconSource({ type: 'app', app: 'Mail' }), { key: 'app:Mail', kind: 'app', app: 'Mail' });
  assert.equal(iconSource({ type: 'app', app: '/Applications/X.app', icon: '/tmp/a.png' }).kind, 'file');
  assert.equal(iconSource({ type: 'text', text: 'x', icon: '/tmp/a.png' }).path, '/tmp/a.png');
  assert.equal(iconSource({ type: 'text', text: 'x' }), null);
  assert.equal(iconSource({ type: 'command', command: ['/bin/ls'] }), null);
  assert.equal(iconSource({ type: 'system', system: 'mute' }), null);
  assert.deepEqual(iconSource({ type: 'url', url: 'https://Example.com/a/b?c#d' }), { key: 'site:https://example.com', kind: 'site', origin: 'https://example.com' });
  assert.equal(iconSource({ type: 'url', url: 'http://localhost:3000/x' }).origin, 'http://localhost:3000');
  assert.equal(iconSource({ type: 'url', url: 'mailto:me@example.com' }).kind, 'glyph');
  assert.equal(iconSource({ type: 'url', url: 'not a url' }), null);
  assert.equal(iconSource({ type: 'app', app: '-e' }), null, 'never an osascript option');
});

test('ICO: the largest entry wins, PNG or BMP; a PNG wins a tie', async () => {
  const small = await solid(16), large = await solid(48);
  const red = () => [255, 0, 0, 255];
  assert.ok(decodeIco(await ico([{ width: 32, data: bmp(32, 32, 32, red) }, { width: 16, data: small }, { width: 48, data: large }])).png.equals(large));
  const biggerBmp = decodeIco(await ico([{ width: 16, data: small }, { width: 64, data: bmp(64, 64, 32, red) }]));
  assert.deepEqual([biggerBmp.width, biggerBmp.height, biggerBmp.png], [64, 64, undefined]);
  assert.ok(decodeIco(await ico([{ width: 32, data: bmp(32, 32, 32, red) }, { width: 32, data: await solid(32) }])).png, 'PNG wins a tie');
  assert.equal(decodeIco(Buffer.from([0, 0, 1, 0, 5, 0])), null, 'a directory past the end is refused');
  assert.equal(decodeIco(Buffer.from('nope')), null);
});

test('ICO BMP: rows are bottom-up, colors BGR, alpha kept; all-zero alpha and 24-bit use the AND mask', async () => {
  // Top-left red, the rest of the top row green, everything below blue.
  const color = (x, y) => y === 0 ? (x === 0 ? [255, 0, 0] : [0, 255, 0]) : [0, 0, 255];
  const alpha32 = decodeIco(await ico([{ width: 3, data: bmp(3, 2, 32, (x, y) => [...color(x, y), x === 2 ? 128 : 255]) }]));
  assert.deepEqual(rgba(alpha32), [[255, 0, 0, 255], [0, 255, 0, 255], [0, 255, 0, 128], [0, 0, 255, 255], [0, 0, 255, 255], [0, 0, 255, 128]]);
  const masked = (x, y) => x === 1 && y === 1;
  const zeroAlpha = decodeIco(await ico([{ width: 3, data: bmp(3, 2, 32, (x, y) => [...color(x, y), 0], masked) }]));
  assert.deepEqual(rgba(zeroAlpha).map(p => p[3]), [255, 255, 255, 255, 0, 255], 'alpha all zero: the mask decides');
  const noMask = decodeIco(await ico([{ width: 3, data: bmp(3, 2, 32, (x, y) => [...color(x, y), 0], masked, { mask: false }) }]));
  assert.deepEqual(rgba(noMask).map(p => p[3]), [255, 255, 255, 255, 255, 255], 'no mask: opaque');
  const cutMask = decodeIco(await ico([{ width: 3, data: bmp(3, 2, 32, (x, y) => [...color(x, y), 0], () => true).subarray(0, -1) }]));
  assert.deepEqual(rgba(cutMask).map(p => p[3]), [255, 255, 255, 255, 255, 255], 'an incomplete mask is not used'); 
  const rgb24 = decodeIco(await ico([{ width: 3, data: bmp(3, 2, 24, color, masked) }]));
  assert.deepEqual(rgba(rgb24), [[255, 0, 0, 255], [0, 255, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255], [0, 0, 255, 0], [0, 0, 255, 255]], '24-bit rows are padded to 4 bytes');
  const png = await normalizeIcon(await ico([{ width: 3, data: bmp(3, 2, 32, (x, y) => [...color(x, y), 255]) }]), sharp);
  assert.deepEqual([(await meta(png)).format, (await meta(png)).width], ['png', ICON_PX]);
});

test('ICO BMP: malformed or unsupported entries give no picture', async () => {
  const red = () => [255, 0, 0, 255];
  const bad = [
    ['paletted 8-bit', bmp(4, 4, 32, red, undefined, { header: { bpp: 8 } })],
    ['compressed', bmp(4, 4, 32, red, undefined, { header: { compression: 3 } })],
    ['odd ICO height', bmp(4, 4, 32, red, undefined, { header: { height: 7 } })],
    ['negative height', bmp(4, 4, 32, red, undefined, { header: { height: -8 } })],
    ['zero width', bmp(4, 4, 32, red, undefined, { header: { width: 0 } })],
    ['wider than 256', bmp(257, 1, 32, red)],
    ['taller than 256', bmp(1, 257, 32, red)],
    ['header past the end', bmp(4, 4, 32, red, undefined, { header: { size: 1_000_000 } })],
    ['header too small', bmp(4, 4, 32, red, undefined, { header: { size: 12 } })],
    ['pixels cut short', bmp(4, 4, 32, red).subarray(0, 60)],
    ['claims more rows than it holds', bmp(4, 4, 32, red, undefined, { mask: false, header: { height: 16 } })],
    ['tiny', Buffer.alloc(20)],
  ];
  for (const [name, data] of bad) {
    assert.equal(decodeIco(await ico([{ width: 4, data }])), null, name);
    assert.equal(await normalizeIcon(await ico([{ width: 4, data }]), sharp), null, name);
  }
  // An entry whose data runs past the end of the file is ignored.
  const file = await ico([{ width: 4, data: bmp(4, 4, 32, red) }]);
  const pastEnd = Buffer.from(file); pastEnd.writeUInt32LE(file.length, 6 + 12);
  assert.equal(decodeIco(pastEnd), null);
  // A broken big entry falls through to a readable smaller one.
  const fallback = decodeIco(await ico([{ width: 64, data: bmp(4, 4, 32, red, undefined, { header: { bpp: 8 } }) }, { width: 4, data: bmp(4, 4, 32, red) }]));
  assert.equal(fallback.width, 4);
});

test('pictures are re-encoded to a square PNG; unsafe SVG and unknown data are refused', async () => {
  const png = await normalizeIcon(await solid(300), sharp);
  assert.deepEqual([(await meta(png)).format, (await meta(png)).width, (await meta(png)).height], ['png', ICON_PX, ICON_PX]);
  const fromIco = await normalizeIcon(await ico([{ width: 32, data: await solid(32) }]), sharp);
  assert.equal((await meta(fromIco)).width, ICON_PX);
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><defs><linearGradient id="g"/></defs><rect width="10" height="10" fill="url(#g)"/><use href="#g"/></svg>');
  assert.equal((await meta(await normalizeIcon(svg, sharp))).format, 'png');
  // Each would render if allowed (it has a size), so a null here is the filter's doing.
  const open = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="10" height="10"><rect width="10" height="10"/>';
  assert.equal((await meta(await normalizeIcon(Buffer.from(`${open}</svg>`), sharp))).format, 'png');
  for (const bad of [
    `${open}<image href="file:///etc/hosts"/></svg>`,
    `${open}<image xlink:href="https://example.com/a.png"/></svg>`,
    `${open}<rect style="fill:url(https://example.com/x)"/></svg>`,
    `<!DOCTYPE svg [<!ENTITY x "hi">]>${open}<text>&x;</text></svg>`,
    `${open}<script>alert(1)</script></svg>`,
    `${open}<foreignObject width="5" height="5"><p xmlns="http://www.w3.org/1999/xhtml">x</p></foreignObject></svg>`,
  ]) assert.equal(await normalizeIcon(Buffer.from(bad), sharp), null, bad);
  assert.equal(await normalizeIcon(Buffer.from('<html>not an image</html>'), sharp), null);
  assert.equal(await normalizeIcon(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20)]), sharp), null, 'a broken PNG');
  const plated = await normalizeIcon(await solid(16), sharp, { backdrop: true });
  const { data } = await sharp(plated).raw().toBuffer({ resolveWithObject: true });
  assert.equal(data[(64 * ICON_PX + 14) * 4], 0xf4, 'favicons sit on a light plate');
  assert.equal(data[(64 * ICON_PX + 8) * 4 + 3], 0, 'the plate is inset like an app icon body');
});

test('page icon links: apple-touch-icon first, then the largest, relative to the page', () => {
  const links = iconLinks(`<head><link rel="icon" href="/a.png" sizes="16x16"><LINK REL='shortcut icon' HREF='b.ico'>
    <link href="/touch.png" rel="apple-touch-icon"><link rel="icon" sizes="64x64" href="/c.png"><link rel="stylesheet" href="/s.css">
    <link rel="icon" href="data:image/png;base64,AAAA"></head>`, new URL('https://example.com/dir/page'));
  assert.deepEqual(links.map(url => url.href), ['https://example.com/touch.png', 'https://example.com/c.png', 'https://example.com/a.png', 'https://example.com/dir/b.ico']);
});

test('favicon: the page link is used, no cookies are sent, a plain-http link to another host is never contacted', async t => {
  const icon = await solid(64);
  const { origin, requests } = await serve(t, (req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'session=1' });
      res.end(`<link rel="apple-touch-icon" href="http://localhost:1/elsewhere.png"><link rel="icon" href="/img/i.png">`);
    } else if (req.url === '/img/i.png') { res.writeHead(200, { 'content-type': 'image/png' }); res.end(icon); }
    else { res.writeHead(404); res.end(); }
  });
  const body = await fetchFavicon(origin);
  assert.ok(body.equals(icon));
  assert.deepEqual(requests.map(r => r.url), ['/', '/img/i.png']);
  assert.ok(requests.every(r => !r.headers.cookie), 'no cookie is ever sent');
});

test('favicon: falls back to /favicon.ico (ICO holding a PNG)', async t => {
  const file = await ico([{ width: 32, data: await solid(32) }]);
  const { origin, requests } = await serve(t, (req, res) => {
    if (req.url === '/favicon.ico') { res.writeHead(200, { 'content-type': 'image/x-icon' }); res.end(file); }
    else { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<p>no links</p>'); }
  });
  const body = await fetchFavicon(origin);
  assert.ok(body.equals(file));
  assert.deepEqual(requests.map(r => r.url), ['/', '/favicon.ico']);
  assert.equal((await meta(await normalizeIcon(body, sharp))).width, ICON_PX);
});

test('favicon: redirects are limited, and a plain-http redirect to a loopback host is refused', async t => {
  const icon = await solid(32);
  const { origin, requests } = await serve(t, (req, res) => {
    const hop = /^\/hop(\d+)$/.exec(req.url);
    if (req.url === '/' ) { res.writeHead(302, { location: '/hop1' }); res.end(); }
    else if (hop) { res.writeHead(302, { location: `/hop${Number(hop[1]) + 1}` }); res.end(); }
    else if (req.url === '/favicon.ico') { res.writeHead(301, { location: `http://localhost:${req.socket.localPort}/real.png` }); res.end(); }
    else { res.writeHead(200, { 'content-type': 'image/png' }); res.end(icon); }
  });
  assert.equal(await fetchFavicon(origin), null);
  assert.deepEqual(requests.map(r => r.url), ['/', '/hop1', '/hop2', '/hop3', '/favicon.ico'], 'three redirects at most, and localhost is another host');
});

test('favicon: oversized and slow responses give no picture', async t => {
  const big = Buffer.alloc(600 * 1024, 1);
  const { origin: bigOrigin } = await serve(t, (req, res) => {
    if (req.url === '/') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<link rel="icon" href="/big.png">'); return; }
    // No content-length: the reader itself must stop.
    res.writeHead(200, { 'content-type': 'image/png' }); res.write(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])); res.end(big);
  });
  assert.equal(await fetchFavicon(bigOrigin), null);
  const { origin: slowOrigin } = await serve(t, () => { /* never answers */ });
  const started = Date.now();
  assert.equal(await fetchFavicon(slowOrigin, { timeoutMs: 200 }), null);
  assert.ok(Date.now() - started < 3000);
  assert.equal(await fetchFavicon('ftp://example.com'), null);
});

test('store: app icons resolve in the background and are cached by bundle path and time', async t => {
  const dir = await tempDir(t);
  const bundle = path.join(dir, 'Fake.app');
  await mkdir(bundle);
  const cacheDir = path.join(dir, 'cache');
  const calls = [];
  const picture = await solid(256, { r: 10, g: 120, b: 250, alpha: 1 });
  const run = async (file, args) => {
    calls.push(args.slice(4));
    assert.equal(file, '/usr/bin/osascript');
    assert.deepEqual(args.slice(0, 3), ['-l', 'JavaScript', '-e']);
    if (args.length === 5) return { stdout: args[4] === 'Fake' ? `${bundle}\n` : '\n' };
    await writeFile(args[5], picture);
    return { stdout: `${bundle}\n` };
  };
  const icons = createShortcutIcons({ cacheDir, sharp, run, apps: true });
  assert.equal(icons.iconFor({ type: 'app', app: 'Fake' }), null, 'the first lookup never waits');
  const id = await eventually(() => icons.iconFor({ type: 'app', app: 'Fake' }));
  assert.match(id, /^[a-f0-9]{16}$/);
  assert.match(icons.image(id), /^data:image\/png;base64,/);
  assert.deepEqual(calls, [['Fake'], [bundle, calls[1][1]]], 'resolve the name, then draw that bundle');
  assert.equal(icons.iconFor({ type: 'app', app: bundle }) ?? await eventually(() => icons.iconFor({ type: 'app', app: bundle })), id, 'a full path reaches the same picture');
  assert.equal(calls.length, 2, 'the drawn picture is reused from disk');
  assert.ok((await readdir(cacheDir)).every(name => /^app-[0-9a-f]{32}\.png$/.test(name)), 'only final cache files remain (no draw-* or .tmp files)');

  // A fresh process finds it on disk without drawing again.
  const again = createShortcutIcons({ cacheDir, sharp, run: async (file, args) => { if (args.length > 5) throw new Error('should not draw'); return { stdout: bundle }; }, apps: true });
  assert.equal(await eventually(() => again.iconFor({ type: 'app', app: 'Fake' })), id);

  // An unknown app keeps the text key.
  const missing = createShortcutIcons({ cacheDir, sharp, run, apps: true });
  missing.iconFor({ type: 'app', app: 'Nope' });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(missing.iconFor({ type: 'app', app: 'Nope' }), null);
  const off = createShortcutIcons({ cacheDir, sharp, run: () => { throw new Error('no'); }, apps: false });
  off.iconFor({ type: 'app', app: 'Fake' });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(off.iconFor({ type: 'app', app: 'Fake' }), null);
});

test('store: favicons and failures are cached per site; without network only the cache is used', async t => {
  const dir = await tempDir(t);
  const cacheDir = path.join(dir, 'cache');
  const icon = await solid(32);
  const good = await serve(t, (req, res) => {
    if (req.url === '/favicon.ico') { res.writeHead(200, { 'content-type': 'image/png' }); res.end(icon); }
    else { res.writeHead(404); res.end(); }
  });
  const dead = await serve(t, (req, res) => { res.writeHead(500); res.end(); });
  const item = { type: 'url', url: `${good.origin}/some/page` };
  const deadItem = { type: 'url', url: `${dead.origin}/` };
  const icons = createShortcutIcons({ cacheDir, sharp, apps: false });
  const id = await eventually(() => icons.iconFor(item));
  icons.iconFor(deadItem);
  await eventually(() => dead.requests.length >= 2);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(icons.iconFor(deadItem), null);
  const fetched = good.requests.length, failed = dead.requests.length;

  const later = createShortcutIcons({ cacheDir, sharp, apps: false });
  assert.equal(await eventually(() => later.iconFor(item)), id, 'a cached favicon is not fetched again');
  later.iconFor(deadItem);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(good.requests.length, fetched);
  assert.equal(dead.requests.length, failed, 'a failed site is not retried on every render');

  const offline = createShortcutIcons({ cacheDir: path.join(dir, 'empty'), sharp, apps: false, network: false });
  offline.iconFor({ type: 'url', url: `${good.origin}/other` });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(good.requests.length, fetched, 'no request without network permission');
});

test('store: an icon file overrides the automatic picture; symlinks are refused at read time', async t => {
  const dir = await tempDir(t);
  const file = path.join(dir, 'mine.png');
  await writeFile(file, await solid(64, { r: 0, g: 200, b: 0, alpha: 1 }));
  const link = path.join(dir, 'link.png');
  await symlink(file, link);
  const icons = createShortcutIcons({ cacheDir: path.join(dir, 'cache'), sharp, apps: false, network: false });
  const id = await eventually(() => icons.iconFor({ type: 'text', text: 'x', icon: file }));
  assert.match(icons.image(id), /^data:image\/png;base64,/);
  icons.iconFor({ type: 'text', text: 'x', icon: link });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(icons.iconFor({ type: 'text', text: 'x', icon: link }), null);
  assert.match(await eventually(() => icons.iconFor({ type: 'url', url: 'mailto:me@example.com' })), /^[a-f0-9]{16}$/, 'mailto gets the built-in glyph');
  assert.equal(icons.image('0123456789abcdef'), null);
});

test('page scan: pathological HTML stays fast; only the head is read; huge sizes do not break it', () => {
  const base = new URL('https://example.com/');
  for (const html of ['<link'.repeat(110_000), '<link rel=icon '.repeat(40_000), `<head>${'<link a="'.repeat(60_000)}`]) {
    const started = performance.now();
    iconLinks(html, base);
    assert.ok(performance.now() - started < 500, `took ${Math.round(performance.now() - started)} ms`);
  }
  assert.deepEqual(iconLinks('<head><link rel="icon" href="/a.png"></head><body><link rel="icon" href="/b.png">', base).map(u => u.pathname), ['/a.png']);
  assert.deepEqual(iconLinks(`${' '.repeat(70_000)}<link rel="icon" href="/late.png">`, base), [], 'nothing past the first 64 KB');
  const huge = `<link rel="icon" sizes="${'16x16 '.repeat(9_000)}" href="/x.png"><link rel="icon" sizes="32x32 9999x9999" href="/y.png">`;
  assert.deepEqual(iconLinks(huge, base).map(u => u.pathname), ['/y.png', '/x.png']);
});

test('favicon: an undecodable candidate falls through to the next; large SVGs render at icon size', async t => {
  const bigSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="4096" height="4096" viewBox="0 0 4096 4096"><rect width="4096" height="4096" fill="red"/></svg>';
  const png = await normalizeIcon(Buffer.from(bigSvg), sharp);
  assert.equal((await meta(png)).width, ICON_PX, 'a 4096-unit SVG is drawn near 128 px, under the pixel limit');
  const boxOnly = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8000 8000"><rect width="8000" height="8000"/></svg>';
  assert.equal((await meta(await normalizeIcon(Buffer.from(boxOnly), sharp))).width, ICON_PX);
  const good = await ico([{ width: 32, data: await solid(32) }]);
  const { origin, requests } = await serve(t, (req, res) => {
    if (req.url === '/') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<link rel="apple-touch-icon" href="/broken.png"><link rel="icon" href="/huge.png">'); }
    else if (req.url === '/broken.png') { res.writeHead(200); res.end(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40)])); }
    else if (req.url === '/huge.png') { res.writeHead(200); res.end(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script/></svg>')); }
    else { res.writeHead(200); res.end(good); }
  });
  const result = await fetchFavicon(origin, { decode: body => normalizeIcon(body, sharp) });
  assert.equal((await meta(result)).width, ICON_PX);
  assert.deepEqual(requests.map(r => r.url), ['/', '/broken.png', '/huge.png', '/favicon.ico']);
});

// A mock network: url -> () => Response; anything else is 404. Records every request.
function mockNet(pages) {
  const asked = [];
  const fetchImpl = async url => { asked.push(String(url)); return (pages[String(url)] || (() => new Response(null, { status: 404 })))(); };
  return { asked, fetchImpl };
}
const redirect = location => () => new Response(null, { status: 302, headers: { location } });
const noLookup = async () => { throw new Error('no DNS in this test'); };

test('favicon: on the link host, https never leads to http; www. twin allowed; other ports refused', async () => {
  const icon = await solid(16);
  const net1 = mockNet({
    'https://example.test/': () => new Response('<link rel="apple-touch-icon" href="http://example.test/plain.png"><link rel="icon" sizes="64x64" href="https://example.test:8443/port.png"><link rel="icon" sizes="32x32" href="https://www.example.test/www.png">', { headers: { 'content-type': 'text/html' } }),
    'https://www.example.test/www.png': () => new Response(icon),
  });
  assert.ok((await fetchFavicon('https://example.test', { fetchImpl: net1.fetchImpl, lookup: noLookup })).equals(icon));
  assert.deepEqual(net1.asked, ['https://example.test/', 'https://www.example.test/www.png'], 'http and other ports are never asked');
  const net2 = mockNet({ 'https://down.test/': redirect('http://down.test/'), 'https://down.test/favicon.ico': redirect('http://down.test/favicon.ico') });
  assert.equal(await fetchFavicon('https://down.test', { fetchImpl: net2.fetchImpl, lookup: noLookup }), null);
  assert.deepEqual(net2.asked, ['https://down.test/', 'https://down.test/favicon.ico'], 'redirects to http are not followed');
  const net3 = mockNet({ 'https://www.twin.test/favicon.ico': redirect('https://twin.test/favicon.ico'), 'https://twin.test/favicon.ico': () => new Response(icon) });
  assert.ok((await fetchFavicon('https://www.twin.test', { fetchImpl: net3.fetchImpl, lookup: noLookup })).equals(icon));
  assert.deepEqual(net3.asked, ['https://www.twin.test/', 'https://www.twin.test/favicon.ico', 'https://twin.test/favicon.ico']);
});

test('favicon: icons may come from another host the site points to, only over https:443 to public addresses', async () => {
  const icon = await solid(16);
  const dnsTable = { 'static.cdn.test': ['142.250.1.1', '2607:f8b0::1'], 'private.cdn.test': ['10.0.0.5'], 'mixed.cdn.test': ['142.250.1.1', '127.0.0.1'], 'mapped.cdn.test': ['::ffff:192.168.1.1'] };
  const lookups = [];
  const lookup = async host => { lookups.push(host); if (/^[\d.]+$|:/.test(host)) return [{ address: host.replace(/^\[|\]$/g, ''), family: host.includes(':') ? 6 : 4 }]; if (!dnsTable[host]) throw new Error('ENOTFOUND'); return dnsTable[host].map(address => ({ address, family: address.includes(':') ? 6 : 4 })); };
  // Gmail's case: /favicon.ico redirects to a static host.
  const mail = mockNet({ 'https://mail.test/favicon.ico': redirect('https://static.cdn.test/gmail.ico'), 'https://static.cdn.test/gmail.ico': () => new Response(icon) });
  assert.ok((await fetchFavicon('https://mail.test', { fetchImpl: mail.fetchImpl, lookup })).equals(icon));
  assert.deepEqual(mail.asked, ['https://mail.test/', 'https://mail.test/favicon.ico', 'https://static.cdn.test/gmail.ico']);
  // Refused: plain http, another port, an IP literal, private / mixed / mapped-private answers, an unknown name.
  for (const target of ['http://static.cdn.test/x.ico', 'https://static.cdn.test:8443/x.ico', 'https://142.250.1.1/x.ico', 'https://[2607:f8b0::1]/x.ico',
    'https://private.cdn.test/x.ico', 'https://mixed.cdn.test/x.ico', 'https://mapped.cdn.test/x.ico', 'https://unknown.cdn.test/x.ico']) {
    const site = mockNet({ 'http://site.test/favicon.ico': redirect(target), [target]: () => new Response(icon) });
    assert.equal(await fetchFavicon('http://site.test', { fetchImpl: site.fetchImpl, lookup }), null, target);
    assert.ok(!site.asked.includes(target), `${target} is never requested`);
  }
  // A page link to another host is used the same way, and loses a tie to the site's own link.
  const page = mockNet({
    'https://shop.test/': () => new Response('<link rel="icon" sizes="32x32" href="https://static.cdn.test/a.png"><link rel="icon" sizes="32x32" href="/own.png"><link rel="icon" sizes="64x64" href="https://static.cdn.test/big.png">', { headers: { 'content-type': 'text/html' } }),
    'https://static.cdn.test/big.png': () => new Response('broken'),
    'https://shop.test/own.png': () => new Response(icon),
  });
  assert.ok((await fetchFavicon('https://shop.test', { fetchImpl: page.fetchImpl, lookup })).equals(icon));
  assert.deepEqual(page.asked, ['https://shop.test/', 'https://static.cdn.test/big.png', 'https://shop.test/own.png'], 'better quality first; on a tie the own host wins');
});

test('favicon: the page itself is never read from another host', async () => {
  const icon = await solid(16);
  const lookup = async () => [{ address: '142.250.1.1', family: 4 }];
  const site = mockNet({
    'https://a.test/': redirect('https://b.test/'),
    'https://b.test/': () => new Response('<link rel="icon" href="https://b.test/b.png">', { headers: { 'content-type': 'text/html' } }),
    'https://a.test/favicon.ico': () => new Response(icon),
  });
  assert.ok((await fetchFavicon('https://a.test', { fetchImpl: site.fetchImpl, lookup })).equals(icon));
  assert.deepEqual(site.asked, ['https://a.test/', 'https://a.test/favicon.ico']);
});

test('public addresses: private, loopback, link-local, CGNAT, ULA, multicast and mapped forms are not', () => {
  for (const ip of ['8.8.8.8', '142.250.1.1', '2607:f8b0:4005::200e', '1.1.1.1']) assert.equal(publicAddress(ip), true, ip);
  for (const ip of ['0.0.0.0', '10.1.2.3', '100.64.0.1', '100.127.255.255', '127.0.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.168.0.1',
    '224.0.0.1', '255.255.255.255', '::', '::1', 'fc00::1', 'fd12::1', 'fe80::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:7f00:1', '::ffff:c0a8:101',
    '::127.0.0.1', '::ffff:0:10.0.0.1', '[::1]', 'fec0::1', '64:ff9b::a00:1', '64:ff9b:1::1', '2002:c0a8:101::1', '100::1', 'fe80::1%en0', 'localhost', '', undefined]) assert.equal(publicAddress(ip), false, String(ip));
  assert.equal(publicAddress('172.32.0.1'), true, 'just outside 172.16/12');
  assert.equal(publicAddress('::ffff:8.8.8.8'), true, 'a mapped public address');
  assert.equal(publicAddress('2001:4860:4860::8888'), true, 'ordinary global IPv6 stays public');
});

test('store: at most three pictures load at once, and a repeated lookup is not loaded twice', async t => {
  const dir = await tempDir(t);
  const picture = await solid(32);
  const bundles = await Promise.all(['A', 'B', 'C', 'D', 'E'].map(async name => { const bundle = path.join(dir, `${name}.app`); await mkdir(bundle); return bundle; }));
  let running = 0, peak = 0;
  const resolved = [];
  const run = async (file, args) => {
    running++; peak = Math.max(peak, running);
    await new Promise(resolve => setTimeout(resolve, 30));
    running--;
    if (args.length === 5) { resolved.push(args[4]); return { stdout: path.join(dir, `${args[4]}.app`) }; }
    await writeFile(args[5], picture);
    return { stdout: '' };
  };
  const icons = createShortcutIcons({ cacheDir: path.join(dir, 'cache'), sharp, run, apps: true });
  const items = ['A', 'B', 'C', 'D', 'E'].map(app => ({ type: 'app', app }));
  for (let i = 0; i < 4; i++) for (const item of items) icons.iconFor(item);
  await eventually(() => items.every(item => icons.iconFor(item)));
  assert.ok(peak <= 3, `peak ${peak}`);
  assert.deepEqual(resolved.sort(), ['A', 'B', 'C', 'D', 'E'], 'each app resolved once');
  assert.equal(bundles.length, 5);
});

test('site plate: an app-icon-sized rounded square, the logo inset, small rasters enlarged crisply by whole factors', async () => {
  // 16 px: left half red, right half blue.
  const raw = Buffer.alloc(16 * 16 * 4);
  for (let i = 0; i < 256; i++) raw.set(i % 16 < 8 ? [255, 0, 0, 255] : [0, 0, 255, 255], i * 4);
  const small = await sharp(raw, { raw: { width: 16, height: 16, channels: 4 } }).png().toBuffer();
  const plated = await normalizeIcon(small, sharp, { backdrop: true });
  const { data } = await sharp(plated).raw().toBuffer({ resolveWithObject: true });
  const px = (x, y) => Array.from(data.subarray((y * ICON_PX + x) * 4, (y * ICON_PX + x) * 4 + 4));
  assert.deepEqual(px(11, 64)[3], 0, 'outside the 104 px body');
  assert.deepEqual(px(13, 64), [0xf4, 0xf6, 0xf8, 255], 'plate');
  assert.equal(px(12, 12)[3] < 128, true, 'rounded corner');
  assert.deepEqual(px(31, 64), [0xf4, 0xf6, 0xf8, 255], 'logo starts 32 px in (64 px logo)');
  assert.deepEqual(px(32, 64), [255, 0, 0, 255]);
  assert.deepEqual(px(63, 64), [255, 0, 0, 255], 'nearest-neighbour: no blending at the colour edge');
  assert.deepEqual(px(64, 64), [0, 0, 255, 255]);
  assert.deepEqual(px(95, 64), [0, 0, 255, 255]);
  assert.deepEqual(px(96, 64), [0xf4, 0xf6, 0xf8, 255]);
  // 48 px has no whole factor that fits, so it is fitted smoothly to the same 64 px box.
  const mid = await normalizeIcon(await solid(48), sharp, { backdrop: true });
  const midData = (await sharp(mid).raw().toBuffer()).subarray((64 * ICON_PX + 31) * 4, (64 * ICON_PX + 33) * 4);
  assert.deepEqual([midData[0], midData[4]], [0xf4, 200], '48 px logo spans the 64 px box from 32');
});

test('store: site cache entries from before the cross-host rule are ignored', async t => {
  const { createHash } = await import('node:crypto');
  const dir = await tempDir(t);
  const cacheDir = path.join(dir, 'cache');
  const icon = await solid(32);
  const site = await serve(t, (req, res) => { if (req.url === '/favicon.ico') { res.writeHead(200); res.end(icon); } else { res.writeHead(404); res.end(); } });
  await mkdir(cacheDir, { recursive: true });
  await writeFile(path.join(cacheDir, `site-${createHash('sha256').update(site.origin).digest('hex').slice(0, 32)}.miss`), 'old');
  const icons = createShortcutIcons({ cacheDir, sharp, apps: false });
  assert.match(await eventually(() => icons.iconFor({ type: 'url', url: `${site.origin}/` })), /^[a-f0-9]{16}$/);
  assert.ok(site.requests.some(r => r.url === '/favicon.ico'), 'an old 1-day miss does not block the fetch');
});

test('favicon: a page larger than the size limit is still read for its head links', async t => {
  const icon = await solid(16);
  const { origin, requests } = await serve(t, (req, res) => {
    if (req.url === '/') { const page = `<head><link rel="icon" href="/i.png">${' '.repeat(1_000_000)}</head>`; res.writeHead(200, { 'content-type': 'text/html', 'content-length': String(Buffer.byteLength(page)) }); res.end(page); }
    else if (req.url === '/i.png') { res.writeHead(200); res.end(icon); }
    else { res.writeHead(404); res.end(); }
  });
  assert.ok((await fetchFavicon(origin)).equals(icon));
  assert.deepEqual(requests.map(r => r.url), ['/', '/i.png']);
});

test('favicon: a redirect chain from a public host on to a private one is refused', async () => {
  const icon = await solid(16);
  const dnsTable = { 'static.cdn.test': ['142.250.1.1'], 'inside.cdn.test': ['192.168.1.20'] };
  const lookup = async host => (dnsTable[host] || []).map(address => ({ address, family: 4 }));
  const site = mockNet({
    'https://site.test/favicon.ico': redirect('https://static.cdn.test/a.ico'),
    'https://static.cdn.test/a.ico': redirect('https://inside.cdn.test/b.ico'),
    'https://inside.cdn.test/b.ico': () => new Response(icon),
  });
  assert.equal(await fetchFavicon('https://site.test', { fetchImpl: site.fetchImpl, lookup }), null);
  assert.deepEqual(site.asked, ['https://site.test/', 'https://site.test/favicon.ico', 'https://static.cdn.test/a.ico']);
});

test('favicon: a resolver that never answers cannot outlast the time limit', async () => {
  const site = mockNet({ 'https://site.test/favicon.ico': redirect('https://slow.cdn.test/a.ico') });
  const started = Date.now();
  assert.equal(await fetchFavicon('https://site.test', { fetchImpl: site.fetchImpl, lookup: () => new Promise(() => {}), timeoutMs: 200 }), null);
  assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
});

test('store: first-version site cache files are removed when the site is looked up', async t => {
  const { createHash } = await import('node:crypto');
  const dir = await tempDir(t);
  const cacheDir = path.join(dir, 'cache');
  await mkdir(cacheDir, { recursive: true });
  const origin = 'http://127.0.0.1:9';
  const old = path.join(cacheDir, `site-${createHash('sha256').update(origin).digest('hex').slice(0, 32)}.miss`);
  await writeFile(old, 'old');
  const icons = createShortcutIcons({ cacheDir, sharp, apps: false, network: false });
  icons.iconFor({ type: 'url', url: `${origin}/` });
  const end = Date.now() + 3000;
  while ((await readdir(cacheDir)).includes(path.basename(old)) && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(!(await readdir(cacheDir)).includes(path.basename(old)));
});
