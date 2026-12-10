import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, chmod, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';

const root = process.cwd();
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function freePort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
async function until(get, predicate, timeout = 15000) {
  const end = Date.now() + timeout;
  let value;
  while (Date.now() < end) {
    try { value = await get(); if (predicate(value)) return value; } catch { /* Wait for server. */ }
    await delay(50);
  }
  throw new Error(`Timed out: ${JSON.stringify(value)?.slice(0, 1500)}`);
}
async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit').catch(() => {});
  child.kill('SIGTERM');
  await Promise.race([exited, delay(3000)]);
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
}

test('shortcut pictures reach the drawn keys but never the status API (#47)', { timeout: 60000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'streamdock-icons-srv-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const configDir = path.join(home, '.config', 'streamdock-ai');
  await mkdir(configDir, { recursive: true });
  const picture = path.join(home, 'pictures', 'secret-name.png');
  await mkdir(path.dirname(picture));
  await writeFile(picture, await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 0, g: 180, b: 90, alpha: 1 } } }).png().toBuffer());
  const configFile = path.join(configDir, 'shortcuts.json');
  await writeFile(configFile, JSON.stringify({ version: 1, builtins: false, items: [
    { label: '사진', type: 'text', text: '비밀 문구', icon: picture },
    { label: '글자', type: 'text', text: '그냥 문구' },
    { label: '메일', type: 'url', url: 'mailto:me@example.com' },
    // Network is off in this test: the site keeps its text key and nothing is fetched.
    { label: '사이트', type: 'url', url: 'http://127.0.0.1:9/' },
  ] }));
  await chmod(configFile, 0o600);
  const rendered = path.join(home, 'rendered.jsonl');
  await writeFile(rendered, '');
  const deviceFile = path.join(home, 'device.mjs'), agentsFile = path.join(home, 'agents.mjs'), loader = path.join(home, 'loader.mjs');
  const profiles = pathToFileURL(path.join(root, 'src', 'device-profiles.mjs')).href;
  const realDevice = pathToFileURL(path.join(root, 'src', 'device.mjs')).href;
  // The real tile drawing, behind a device that records what it was asked to draw.
  await writeFile(deviceFile, `import readline from 'node:readline';import {appendFileSync} from 'node:fs';import {PROFILES} from ${JSON.stringify(profiles)};
export {keyTileSvg} from ${JSON.stringify(realDevice)};
export function createDevice({onKeyEvent}){let connected=false;const profile=PROFILES.xl;
readline.createInterface({input:process.stdin}).on('line',line=>{const x=JSON.parse(line);onKeyEvent(x.index,x.phase,x.heldMs||0)});
return {profile(){return profile},async start(){connected=true},
status(){return {connected,mode:'hardware',model:profile.name,error:null}},
async render(keys){appendFileSync(process.env.RENDERED,JSON.stringify(keys.filter(k=>k.kind==='feature').map(k=>({label:k.label,icon:k.icon,href:typeof k.iconHref==='string'?k.iconHref.slice(0,22):null})))+'\\n');return connected},
async renderSummary(){return connected},async renderImages(){return connected},
async setBrightness(){return true},async stop(){connected=false}}}`);
  await writeFile(agentsFile, `export async function readAgents(){return {agents:[],targets:new Map(),warnings:[]}}`);
  const replacements = Object.fromEntries([['./device.mjs', deviceFile], ['./agents.mjs', agentsFile]].map(([key, value]) => [key, pathToFileURL(value).href]));
  await writeFile(loader, `const replacements=${JSON.stringify(replacements)};export async function resolve(s,c,n){if(c.parentURL?.endsWith('/src/server.mjs')&&replacements[s])return {url:replacements[s],shortCircuit:true};return n(s,c)}`);
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const env = { ...process.env, HOME: home, PORT: String(port), RENDERED: rendered,
    STREAMDOCK_USAGE_DISABLED: '1', STREAMDOCK_PRESENCE_DISABLED: '1', STREAMDOCK_DESKTOP_USAGE_DISABLED: '1', STREAMDOCK_FEATURE_NETWORK_DISABLED: '1' };
  for (const name of ['STREAMDOCK_SWIFT_HID_PATH', 'STREAMDOCK_MODEL', 'STREAMDOCK_NATIVE_TOKEN', 'STREAMDOCK_SHORTCUT_ICONS_DISABLED']) delete env[name];
  const child = spawn(process.execPath, ['--no-warnings', '--experimental-loader', loader, 'src/server.mjs', '--device'], { cwd: root, env, stdio: ['pipe', 'ignore', 'ignore'] });
  t.after(() => stopChild(child));
  const status = async () => (await fetch(`${base}/api/status`)).json();

  await until(status, s => s.device?.connected && s.deck?.view === 'projects' && s.deck.layout?.model === 'xl');
  child.stdin.write(JSON.stringify({ index: 28, phase: 'up', heldMs: 50 }) + '\n');
  const hub = await until(status, s => s.deck?.view === 'hub');
  const entry = hub.deck.keys.find(k => k.label === '바로가기');
  child.stdin.write(JSON.stringify({ index: entry.index, phase: 'up', heldMs: 50 }) + '\n');
  // The first drawing is text; the pictures follow on a later refresh.
  const state = await until(status, s => s.deck?.mode === 'shortcuts' && ['사진', '메일'].every(label => s.deck.keys.find(k => k.label === label)?.icon));
  const byLabel = Object.fromEntries(state.deck.keys.filter(k => k.kind === 'feature').map(k => [k.label, k]));
  assert.match(byLabel['사진'].icon, /^[a-f0-9]{16}$/);
  assert.equal(byLabel['글자'].icon, undefined);
  assert.equal(byLabel['사이트'].icon, undefined, 'no favicon without network');
  const json = JSON.stringify(state);
  assert.ok(!json.includes('secret-name') && !json.includes('data:image/png'), 'no picture path or bytes in the status API');

  const draws = (await readFile(rendered, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const last = Object.fromEntries(draws.at(-1).map(k => [k.label, k]));
  assert.equal(last['사진'].href, 'data:image/png;base64,');
  assert.equal(last['메일'].href, 'data:image/png;base64,');
  assert.equal(last['글자'].href, null);
  assert.ok(draws.some(frame => frame.some(k => k.label === '사진' && !k.href)), 'the text key was drawn first, without waiting');
});
