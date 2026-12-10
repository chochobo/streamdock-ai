import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import dns from 'node:dns';
import { constants, promises as fs } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { MAX_ICON_BYTES } from './shortcuts-config.mjs';

// Pictures for shortcut keys (#47). Every picture is decoded once and re-encoded
// as a fixed-size PNG, so keys only ever embed our own PNG bytes. Lookups never
// wait: iconFor() answers from memory and resolves misses in the background.
//
// Sources, in order: the item's own `icon` file, the app's bundle icon, the
// site's favicon, a built-in mail glyph for mailto. Favicons are the only network
// use: the page from the item's host only, icons also from public https hosts the
// site points to (see fetchFavicon); no cookies, bounded time, size and redirects.

export const ICON_PX = 128;
const OSASCRIPT = '/usr/bin/osascript';
const APP_TIMEOUT_MS = 8_000;
const FETCH_TIMEOUT_MS = 6_000;
const MAX_FETCH_BYTES = 512 * 1024;
const MAX_REDIRECTS = 3;
const MAX_CANDIDATES = 4;
const MAX_HEAD_CHARS = 64 * 1024;
const SITE_TTL_MS = 7 * 24 * 3600_000;
const SITE_MISS_TTL_MS = 24 * 3600_000;
const RECHECK_MS = 30 * 60_000;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Resolves an app name or path to its bundle path, and with a second argument
// draws its icon into a PNG there. Arguments arrive as argv; nothing is interpolated.
const APP_ICON_SCRIPT = `ObjC.import('AppKit');
function run(argv) {
  const spec = argv[0], out = argv[1], size = ${ICON_PX};
  const ws = $.NSWorkspace.sharedWorkspace;
  let p = spec;
  if (!spec.startsWith('/')) { const found = ws.fullPathForApplication(spec); p = found.isNil() ? '' : ObjC.unwrap(found); }
  if (!p || !out) return p;
  const image = ws.iconForFile(p);
  const rep = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(null, size, size, 8, 4, true, false, $.NSDeviceRGBColorSpace, 0, 0);
  $.NSGraphicsContext.saveGraphicsState;
  $.NSGraphicsContext.setCurrentContext($.NSGraphicsContext.graphicsContextWithBitmapImageRep(rep));
  image.drawInRectFromRectOperationFraction($.NSMakeRect(0, 0, size, size), $.NSZeroRect, $.NSCompositingOperationSourceOver, 1);
  $.NSGraphicsContext.restoreGraphicsState;
  const data = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
  if (data.isNil() || !data.writeToFileAtomically(out, true)) throw new Error('write failed');
  return p;
}`;

const MAIL_GLYPH = `<svg xmlns="http://www.w3.org/2000/svg" width="${ICON_PX}" height="${ICON_PX}" viewBox="0 0 24 24"><g fill="none" stroke="#84c7ff" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5.5" width="18" height="13" rx="2"/><path d="M3.5 7l8.5 6.5L20.5 7"/></g></svg>`;

const sha = value => createHash('sha256').update(value).digest('hex');

/** Where an item's picture comes from, or null for a text-only key. */
export function iconSource(item) {
  if (!item || typeof item !== 'object') return null;
  if (typeof item.icon === 'string' && path.isAbsolute(item.icon)) return { key: `file:${item.icon}`, kind: 'file', path: item.icon };
  // A leading '-' would read as an osascript option; the config refuses it too.
  if (item.type === 'app' && typeof item.app === 'string' && item.app && !item.app.startsWith('-')) return { key: `app:${item.app}`, kind: 'app', app: item.app };
  if (item.type === 'url' && typeof item.url === 'string') {
    let url;
    try { url = new URL(item.url); } catch { return null; }
    if (url.protocol === 'mailto:') return { key: 'glyph:mail', kind: 'glyph', svg: MAIL_GLYPH };
    if ((url.protocol === 'http:' || url.protocol === 'https:') && url.hostname) return { key: `site:${url.origin}`, kind: 'site', origin: url.origin };
  }
  return null;
}

const MAX_BMP_SIDE = 256;

// One BMP entry of an ICO: a BITMAPINFOHEADER (no file header), 24- or 32-bit
// uncompressed pixels bottom-up, then a 1-bit AND (transparency) mask. The header
// height counts both bitmaps, so it is twice the image height. Every size and
// offset is checked before use; anything else (palettes, compression) is null.
function decodeIcoBmp(data) {
  if (data.length < 40) return null;
  const headerSize = data.readUInt32LE(0);
  if (headerSize < 40 || headerSize > data.length) return null;
  const width = data.readInt32LE(4), doubled = data.readInt32LE(8);
  const planes = data.readUInt16LE(12), bpp = data.readUInt16LE(14), compression = data.readUInt32LE(16), colors = data.readUInt32LE(32);
  if (planes > 1 || compression !== 0 || (bpp !== 24 && bpp !== 32) || colors > 256) return null;
  if (width < 1 || width > MAX_BMP_SIDE || doubled < 2 || doubled % 2 !== 0 || doubled / 2 > MAX_BMP_SIDE) return null;
  const height = doubled / 2;
  const pixels = headerSize + colors * 4;
  const stride = Math.ceil((width * bpp) / 32) * 4;
  const maskAt = pixels + stride * height, maskStride = Math.ceil(width / 32) * 4;
  if (maskAt > data.length) return null;
  const hasMask = maskAt + maskStride * height <= data.length;
  const out = Buffer.alloc(width * height * 4);
  let anyAlpha = false;
  for (let y = 0; y < height; y++) {
    const row = pixels + (height - 1 - y) * stride; // rows are stored bottom-up
    for (let x = 0; x < width; x++) {
      const src = row + x * (bpp / 8), dst = (y * width + x) * 4;
      out[dst] = data[src + 2]; out[dst + 1] = data[src + 1]; out[dst + 2] = data[src];
      out[dst + 3] = bpp === 32 ? data[src + 3] : 255;
      if (bpp === 32 && data[src + 3]) anyAlpha = true;
    }
  }
  // 24-bit entries, and 32-bit ones whose alpha is all zero, take transparency
  // from the AND mask (bit set = transparent); without a mask they are opaque.
  if (bpp === 24 || !anyAlpha) {
    for (let y = 0; y < height; y++) {
      const row = maskAt + (height - 1 - y) * maskStride;
      for (let x = 0; x < width; x++) {
        const transparent = hasMask && (data[row + (x >> 3)] & (0x80 >> (x & 7))) !== 0;
        out[(y * width + x) * 4 + 3] = transparent ? 0 : 255;
      }
    }
  }
  return { raw: out, width, height };
}

/**
 * The largest picture in an ICO file: { png } for a PNG entry, { raw, width, height }
 * (RGBA) for a 24/32-bit BMP entry, or null. sharp cannot read ICO itself.
 */
export function decodeIco(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 6 || buffer.readUInt16LE(0) !== 0 || buffer.readUInt16LE(2) !== 1) return null;
  const count = buffer.readUInt16LE(4);
  if (!count || 6 + count * 16 > buffer.length) return null;
  const entries = [];
  for (let i = 0; i < count; i++) {
    const at = 6 + i * 16;
    const size = buffer.readUInt32LE(at + 8), offset = buffer.readUInt32LE(at + 12);
    if (size < 8 || offset < 6 + count * 16 || offset + size > buffer.length) continue;
    entries.push({ width: buffer[at] || 256, data: buffer.subarray(offset, offset + size) });
  }
  // Largest first; a PNG wins a tie. Unreadable entries fall through to the next.
  entries.sort((a, b) => b.width - a.width || Number(b.data.subarray(0, 8).equals(PNG_SIGNATURE)) - Number(a.data.subarray(0, 8).equals(PNG_SIGNATURE)));
  for (const entry of entries) {
    if (entry.data.subarray(0, 8).equals(PNG_SIGNATURE)) return { png: Buffer.from(entry.data) };
    const bmp = decodeIcoBmp(entry.data);
    if (bmp) return bmp;
  }
  return null;
}

// SVG is accepted only when it cannot pull in anything else: no external
// references, entities, scripts or embedded documents. The real guard is that
// librsvg is given bytes with no base file, so it has nothing to resolve
// relative or file references against; this filter is defence in depth.
function safeSvg(buffer) {
  const text = buffer.toString('utf8');
  if (!/<svg[\s>]/i.test(text)) return false;
  if (/<!DOCTYPE|<!ENTITY|<script|<foreignObject|@import/i.test(text)) return false;
  if (/href\s*=\s*(?:"(?!#)|'(?!#)|(?!["'#\s]))/i.test(text)) return false;
  if (/url\(\s*(?:"(?!#)|'(?!#)|(?!["'#\s]))/i.test(text)) return false;
  return true;
}

function imageKind(buffer) {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return 'png';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpeg';
  if (buffer.length >= 6 && /^GIF8[79]a$/.test(buffer.subarray(0, 6).toString('latin1'))) return 'gif';
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  if (buffer.length >= 4 && buffer.readUInt32LE(0) === 0x00010000) return 'ico';
  if (safeSvg(buffer)) return 'svg';
  return null;
}

// Render an SVG at about ICON_PX from its declared size (sharp's 72 dpi means
// one user unit per pixel), so a large declared size cannot exceed the pixel limit.
function svgDensity(buffer, target = ICON_PX) {
  const root = buffer.toString('utf8').match(/<svg\b[^<>]*>/i)?.[0] || '';
  const number = name => {
    const value = root.match(new RegExp(`\\s${name}\\s*=\\s*["']\\s*([0-9.]+)\\s*(px)?\\s*["']`, 'i'));
    return value ? Number.parseFloat(value[1]) : NaN;
  };
  let size = Math.max(number('width'), number('height'));
  if (!(size > 0)) {
    const box = root.match(/\sviewBox\s*=\s*["']\s*[-0-9.]+[\s,]+[-0-9.]+[\s,]+([0-9.]+)[\s,]+([0-9.]+)/i);
    size = box ? Math.max(Number.parseFloat(box[1]), Number.parseFloat(box[2])) : NaN;
  }
  return size > 0 ? Math.min(10_000, Math.max(1, (72 * target) / size)) : 72;
}

// Site pictures sit on a light rounded square the size of a macOS app icon's
// body, so app and site keys look the same size. Measured on this Mac: NSWorkspace
// draws Mail, Safari, Notes, Calendar, Terminal and ChatGPT at 128 px with an
// opaque 104 px body inset 12 px; a 23.5 px corner radius matches its outline.
const PLATE = { inset: 12, size: 104, radius: 23.5, logo: 64 };

/** Decode any supported picture and re-encode it as a square PNG; null if unreadable. */
export async function normalizeIcon(buffer, sharp, { backdrop = false } = {}) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return null;
  let input = buffer, options = {};
  const kind = imageKind(buffer);
  if (!kind) return null;
  if (kind === 'svg') options = { density: svgDensity(buffer, backdrop ? PLATE.logo : ICON_PX) };
  if (kind === 'ico') {
    const icon = decodeIco(buffer);
    if (!icon) return null;
    if (icon.png) input = icon.png;
    else { input = icon.raw; options = { raw: { width: icon.width, height: icon.height, channels: 4 } }; }
  }
  try {
    const image = () => sharp(input, { failOn: 'error', limitInputPixels: 4_194_304, ...options });
    const transparent = { r: 0, g: 0, b: 0, alpha: 0 };
    if (!backdrop) return await image().resize(ICON_PX, ICON_PX, { fit: 'contain', background: transparent }).png().toBuffer();
    // A small raster is enlarged only by a whole factor with nearest-neighbour
    // sampling (16 px -> 64 px stays crisp); anything else is fitted smoothly.
    const meta = kind === 'svg' ? null : await image().metadata();
    const side = meta ? Math.max(meta.width, meta.height) : PLATE.logo;
    const whole = side < PLATE.logo ? Math.floor(PLATE.logo / side) : 0;
    const box = whole >= 2 ? side * whole : PLATE.logo;
    const logo = await image().resize(box, box, { fit: 'contain', background: transparent, ...(whole >= 2 ? { kernel: 'nearest' } : {}) }).png().toBuffer();
    const plate = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${ICON_PX}" height="${ICON_PX}"><rect x="${PLATE.inset}" y="${PLATE.inset}" width="${PLATE.size}" height="${PLATE.size}" rx="${PLATE.radius}" fill="#f4f6f8"/></svg>`);
    const offset = Math.round((ICON_PX - box) / 2);
    return await sharp(plate).composite([{ input: logo, left: offset, top: offset }]).png().toBuffer();
  } catch { return null; }
}

// One bounded GET. Redirects are followed by hand so each hop is checked against
// the item's host; fetch() keeps no cookies, and none are sent.
// A page is read only up to `limit` and then cut (truncate); an image over the
// limit is refused.
async function fetchLimited(start, { fetchImpl, signal, allowed, accept, limit = MAX_FETCH_BYTES, truncate = false }) {
  let url = new URL(start);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!(await allowed(url))) return null;
    const response = await fetchImpl(url, { redirect: 'manual', signal, credentials: 'omit', headers: { accept, 'user-agent': 'streamdock-ai-icons' } });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!location) return null;
      const next = new URL(location, url);
      if (url.protocol === 'https:' && next.protocol !== 'https:') return null;
      url = next;
      continue;
    }
    if (!response.ok) { await response.body?.cancel().catch(() => {}); return null; }
    const declared = Number(response.headers.get('content-length'));
    if (!truncate && Number.isFinite(declared) && declared > limit) { await response.body?.cancel().catch(() => {}); return null; }
    const chunks = [];
    let total = 0;
    if (response.body) {
      for await (const chunk of response.body) {
        total += chunk.length;
        chunks.push(Buffer.from(chunk));
        if (total > limit) {
          if (!truncate) return null;
          break; // leaving the loop cancels the rest of the body
        }
      }
    }
    return { url, type: String(response.headers.get('content-type') || ''), body: Buffer.concat(chunks).subarray(0, limit) };
  }
  return null;
}

/** Icon links in a page, best first: apple-touch-icon, then the largest declared icon. */
export function iconLinks(html, base, preferred = () => false) {
  const links = [];
  // Only the head is read, and a tag may not contain '<', so a hostile page
  // cannot make this scan slow (each '<link' attempt stops at the next '<').
  const text = String(html).slice(0, MAX_HEAD_CHARS);
  const end = text.search(/<\/head\s*>/i);
  for (const [tag] of (end >= 0 ? text.slice(0, end) : text).matchAll(/<link\b[^<>]*>/gi)) {
    const attr = name => tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'))?.slice(1).find(v => v !== undefined);
    const rel = (attr('rel') || '').toLowerCase().split(/\s+/);
    const href = attr('href');
    if (!href || href.startsWith('data:')) continue;
    const touch = rel.includes('apple-touch-icon') || rel.includes('apple-touch-icon-precomposed');
    if (!touch && !rel.includes('icon')) continue;
    let url;
    try { url = new URL(href, base); } catch { continue; }
    const sizes = (attr('sizes') || '').toLowerCase();
    const size = sizes === 'any' ? 512 : sizes.split(/\s+/, 16).reduce((best, token) => {
      const n = Number.parseInt(token, 10);
      return Number.isFinite(n) && n > best ? Math.min(n, 1024) : best;
    }, 0);
    const svg = /svg/i.test(attr('type') || '') || /\.svg(?:$|\?)/i.test(url.pathname);
    links.push({ url, rank: touch ? 1000 + size : svg ? 900 : size });
  }
  // Equal quality: the preferred (same-site) link first.
  return links.sort((a, b) => b.rank - a.rank || Number(preferred(b.url)) - Number(preferred(a.url))).map(link => link.url);
}


// Addresses an icon on another host may not resolve to: loopback, private,
// link-local, CGNAT, unique-local, unspecified, multicast and reserved ranges, and the
// IPv4-compatible (::/96) IPv6 form. The IPv4-translated form is refused in publicAddress.
const NON_PUBLIC = new net.BlockList();
for (const [address, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]]) NON_PUBLIC.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['::', 96],
  // Site-local, NAT64 (well-known and local-use), 6to4 and the discard prefix can all reach IPv4 or internal networks.
  ['fec0::', 10], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['2002::', 16], ['100::', 64]]) NON_PUBLIC.addSubnet(address, prefix, 'ipv6');

/** True only for a public unicast address. BlockList judges IPv4-mapped IPv6 (::ffff:a.b.c.d) by the IPv4 rules. */
export function publicAddress(address) {
  const ip = String(address || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const family = net.isIP(ip);
  // ::ffff:0:a.b.c.d (IPv4-translated) is not matched by BlockList; nothing public uses it.
  if (family === 0 || ip.startsWith('::ffff:0:')) return false;
  return !NON_PUBLIC.check(ip, family === 4 ? 'ipv4' : 'ipv6');
}

const recognised = async body => (imageKind(body) && (imageKind(body) !== 'ico' || decodeIco(body)) ? body : null);
const defaultLookup = host => dns.promises.lookup(host, { all: true, verbatim: true });

/**
 * A favicon for an http(s) origin: the first candidate that decode() accepts
 * (by default the raw bytes of a recognised image), or null. An undecodable
 * candidate falls through to the next one.
 *
 * The page itself is read only from the link's host. Icon requests (page links,
 * /favicon.ico and their redirects) may also go to another host the site points
 * at, but only over https on port 443, to a name (not an IP literal) whose every
 * address is public. The address is checked before the request; a name that
 * changes its answer in between (DNS rebinding) is not caught, which is why the
 * request is a cookie-less GET whose answer is only ever drawn.
 */
export async function fetchFavicon(origin, { timeoutMs = FETCH_TIMEOUT_MS, ...options } = {}) {
  // A referenced timer, unlike AbortSignal.timeout(), keeps the process alive
  // until it fires, so a stalled request or resolver always ends at the limit.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('favicon time limit')), timeoutMs);
  try { return await searchFavicon(origin, options, controller.signal); }
  finally { clearTimeout(timer); }
}

async function searchFavicon(origin, { fetchImpl = fetch, decode = recognised, lookup = defaultLookup }, signal) {
  const home = new URL(origin);
  if (home.protocol !== 'http:' && home.protocol !== 'https:') return null;
  const host = home.hostname.toLowerCase();
  const bare = host.startsWith('www.') ? host.slice(4) : host;
  // The item's own host (with or without "www.") and port. An https link never
  // leads to plain http. Its addresses are not filtered: it is the user's own link.
  const sameSite = url => (url.protocol === 'https:' || (url.protocol === 'http:' && home.protocol === 'http:')) &&
    !url.username && !url.password && url.port === home.port && [bare, `www.${bare}`].includes(url.hostname.toLowerCase());
  const otherShape = url => url.protocol === 'https:' && url.port === '' && !url.username && !url.password && !net.isIP(url.hostname.replace(/^\[|\]$/g, ''));
  const otherHost = async url => {
    if (!otherShape(url) || signal.aborted) return false;
    // A slow resolver must not outlive the time limit. The listener is removed
    // afterwards so lookups do not pile listeners onto the shared signal.
    let onAbort;
    const aborted = new Promise((_, reject) => { onAbort = () => reject(signal.reason); signal.addEventListener('abort', onAbort, { once: true }); });
    try {
      const addresses = await Promise.race([lookup(url.hostname), aborted]);
      return Array.isArray(addresses) && addresses.length > 0 && addresses.every(entry => publicAddress(entry?.address));
    } catch { return false; }
    finally { signal.removeEventListener('abort', onAbort); }
  };
  const iconAllowed = async url => sameSite(url) || otherHost(url);
  const candidates = [];
  try {
    // Only the head is used, so a large page is read only up to that point.
    const page = await fetchLimited(home, { fetchImpl, signal, allowed: sameSite, accept: 'text/html', limit: MAX_HEAD_CHARS, truncate: true });
    if (page && /html/i.test(page.type)) {
      candidates.push(...iconLinks(page.body.toString('utf8'), page.url, sameSite).filter(url => sameSite(url) || otherShape(url)).slice(0, MAX_CANDIDATES - 1));
    }
  } catch { /* Fall back to /favicon.ico. */ }
  candidates.push(new URL('/favicon.ico', home));
  const seen = new Set();
  for (const url of candidates) {
    if (seen.has(url.href)) continue;
    seen.add(url.href);
    if (signal.aborted) return null;
    try {
      const icon = await fetchLimited(url, { fetchImpl, signal, allowed: iconAllowed, accept: 'image/*' });
      const result = icon?.body.length ? await decode(icon.body) : null;
      if (result) return result;
    } catch { if (signal.aborted) return null; }
  }
  return null;
}

async function readIconFile(file) {
  let handle;
  try {
    handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
    const stat = await handle.stat();
    if (!stat.isFile() || !stat.size || stat.size > MAX_ICON_BYTES) return null;
    return { data: await handle.readFile(), stamp: `${stat.mtimeMs}:${stat.size}` };
  } catch { return null; }
  finally { await handle?.close().catch(() => {}); }
}

async function writeAtomic(file, data) {
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(temp, data, { mode: 0o600 });
  await fs.rename(temp, file);
}

/**
 * The shortcut icon store. iconFor(item) returns an opaque 16-hex id once the
 * picture is ready (else null, and starts fetching it); image(id) returns a
 * data: URI for that id. Callers redraw on their own schedule to pick up new pictures.
 */
export function createShortcutIcons({
  cacheDir = path.join(os.homedir(), 'Library', 'Caches', 'streamdock-ai', 'icons'),
  sharp, run = promisify(execFile), fetchImpl = fetch, network = true, apps = process.platform === 'darwin',
  now = () => Date.now(), concurrency = 3,
} = {}) {
  const entries = new Map(); // source key -> { id, checkedAt, busy }
  const images = new Map(); // id -> data URI
  const waiting = [];
  let active = 0;
  let ready;
  const ensureDir = () => (ready ??= fs.mkdir(cacheDir, { recursive: true, mode: 0o700 }).catch(error => { ready = undefined; throw error; }));

  async function readCache(name, maxAge) {
    try {
      const file = path.join(cacheDir, name);
      const stat = await fs.lstat(file);
      if (!stat.isFile() || (maxAge !== undefined && now() - stat.mtimeMs > maxAge)) return null;
      return await fs.readFile(file);
    } catch { return null; }
  }

  async function appIcon(spec) {
    if (!apps || typeof spec !== 'string' || !spec || spec.startsWith('-')) return null;
    let bundle = spec;
    if (!path.isAbsolute(spec)) bundle = String((await run(OSASCRIPT, ['-l', 'JavaScript', '-e', APP_ICON_SCRIPT, spec], { timeout: APP_TIMEOUT_MS })).stdout).trim();
    if (!bundle || !path.isAbsolute(bundle)) return null;
    const stat = await fs.stat(bundle).catch(() => null);
    if (!stat?.isDirectory()) return null;
    const name = `app-${sha(`${bundle}\0${stat.mtimeMs}`).slice(0, 32)}.png`;
    const cached = await readCache(name);
    if (cached) return cached;
    await ensureDir();
    const temp = path.join(cacheDir, `draw-${process.pid}-${randomBytes(4).toString('hex')}.png`);
    try {
      await run(OSASCRIPT, ['-l', 'JavaScript', '-e', APP_ICON_SCRIPT, bundle, temp], { timeout: APP_TIMEOUT_MS });
      const png = await normalizeIcon(await fs.readFile(temp), sharp);
      if (png) await writeAtomic(path.join(cacheDir, name), png);
      return png;
    } finally { await fs.rm(temp, { force: true }).catch(() => {}); }
  }

  async function siteIcon(origin) {
    // v2 (#47 review): cross-host icons and the new plate; older entries and misses are ignored.
    const base = `site2-${sha(origin).slice(0, 32)}`;
    // Entries from the first version (site-*) are never read again.
    for (const old of ['png', 'miss']) await fs.rm(path.join(cacheDir, `site-${sha(origin).slice(0, 32)}.${old}`), { force: true }).catch(() => {});
    const fresh = await readCache(`${base}.png`, SITE_TTL_MS);
    if (fresh) return fresh;
    if (await readCache(`${base}.miss`, SITE_MISS_TTL_MS)) return null;
    // Without network an expired picture is still better than none.
    if (!network) return readCache(`${base}.png`);
    const png = await fetchFavicon(origin, { fetchImpl, decode: body => normalizeIcon(body, sharp, { backdrop: true }) });
    await ensureDir();
    if (png) { await writeAtomic(path.join(cacheDir, `${base}.png`), png); await fs.rm(path.join(cacheDir, `${base}.miss`), { force: true }); }
    else await writeAtomic(path.join(cacheDir, `${base}.miss`), String(now()));
    return png;
  }

  async function load(source) {
    switch (source.kind) {
      case 'file': { const file = await readIconFile(source.path); return file ? normalizeIcon(file.data, sharp) : null; }
      case 'app': return appIcon(source.app);
      case 'site': return siteIcon(source.origin);
      case 'glyph': return normalizeIcon(Buffer.from(source.svg), sharp);
      default: return null;
    }
  }

  function publish(key, png) {
    const entry = entries.get(key);
    const id = png ? sha(png).slice(0, 16) : null;
    if (id && !images.has(id)) images.set(id, `data:image/png;base64,${png.toString('base64')}`);
    const previous = entry.id;
    entry.id = id;
    entry.checkedAt = now();
    if (previous && previous !== id && ![...entries.values()].some(other => other.id === previous)) images.delete(previous);
  }

  function pump() {
    while (active < concurrency && waiting.length) {
      const source = waiting.shift();
      active++;
      load(source).catch(() => null).then(png => publish(source.key, png)).finally(() => {
        entries.get(source.key).busy = false;
        active--;
        pump();
      });
    }
  }

  function iconFor(item) {
    const source = iconSource(item);
    if (!source) return null;
    let entry = entries.get(source.key);
    if (!entry) { entry = { id: null, checkedAt: -Infinity, busy: false }; entries.set(source.key, entry); }
    // Sites are re-read from the disk cache, which holds their own expiry.
    if (!entry.busy && now() - entry.checkedAt > RECHECK_MS) {
      entry.busy = true;
      waiting.push(source);
      pump();
    }
    return entry.id;
  }

  const image = id => (typeof id === 'string' && images.get(id)) || null;
  return { iconFor, image };
}
