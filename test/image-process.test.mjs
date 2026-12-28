import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import realSharp from 'sharp';
import { createImageProcess } from '../src/image-process.mjs';
import { normalizeIcon } from '../src/shortcut-icons.mjs';

const svg = color => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"><rect width="96" height="96" fill="${color}"/><text x="8" y="40" font-family="sans-serif" font-size="16">가a</text></svg>`);
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(check) {
  for (let i = 0; i < 400; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 25)); }
  assert.fail('timed out');
}

test('draws the same bytes as sharp in this process (#58)', async () => {
  const sharp = createImageProcess();
  const draw = lib => lib(svg('#117744')).resize(80, 80, { fit: 'fill' }).rotate(180).jpeg({ quality: 85 }).toBuffer();
  const image = await draw(sharp);
  assert.ok(Buffer.isBuffer(image));
  assert.deepEqual(image, await draw(realSharp));
  assert.equal((await sharp(image).metadata()).width, 80);
  assert.deepEqual(await normalizeIcon(image, sharp, { backdrop: true }), await normalizeIcon(image, realSharp, { backdrop: true }));
  assert.notEqual(sharp.pid(), process.pid);
});

test('a bad image rejects only its own caller', async () => {
  const sharp = createImageProcess();
  const [bad, good] = await Promise.allSettled([sharp(Buffer.from('not an image')).png().toBuffer(), sharp(svg('red')).png().toBuffer()]);
  assert.equal(bad.status, 'rejected');
  assert.equal(good.status, 'fulfilled');
});

test('an old process is replaced without failing a drawing, and ends', async () => {
  let time = 0;
  const sharp = createImageProcess({ maxAgeMs: 1000, now: () => time });
  await sharp(svg('red')).png().toBuffer();
  const first = sharp.pid();
  await sharp(svg('blue')).png().toBuffer();
  assert.equal(sharp.pid(), first);
  time = 1000;
  await Promise.all(['red', 'green', 'blue'].map(color => sharp(svg(color)).png().toBuffer()));
  await until(() => sharp.pid() !== first && !alive(first));
  assert.ok(Buffer.isBuffer(await sharp(svg('red')).png().toBuffer()));
});

test('drawings survive a crash of the image process', async () => {
  const sharp = createImageProcess();
  await sharp(svg('red')).png().toBuffer();
  const first = sharp.pid();
  const drawings = ['red', 'green', 'blue'].map(color => sharp(svg(color)).png().toBuffer());
  process.kill(first, 'SIGKILL');
  assert.ok((await Promise.all(drawings)).every(Buffer.isBuffer));
  assert.notEqual(sharp.pid(), first);
});

const fixture = name => new URL(`./fixtures/${name}`, import.meta.url).pathname;

test('a stuck image fails alone and the ones behind it are still drawn', async () => {
  const sharp = createImageProcess({ timeoutMs: 1000, workerPath: fixture('sticky-image-worker.mjs') });
  const results = await Promise.allSettled(['stuck', 'a', 'b', 'c'].map(name => sharp(name).toBuffer()));
  assert.match(results[0].reason?.message, /took too long/);
  assert.deepEqual(results.slice(1).map(result => result.value), ['a', 'b', 'c']);
});

test('waiting does not count toward the time limit', async () => {
  const sharp = createImageProcess({ timeoutMs: 1000, workerPath: fixture('sticky-image-worker.mjs') });
  const slow = Array.from({ length: 8 }, () => sharp('slow').toBuffer()); // 8 x 200 ms > 1000 ms
  assert.deepEqual(await Promise.all(slow), Array(8).fill('slow'));
});

test('a failed replacement keeps the old process and is not retried on every drawing', async t => {
  let time = 0;
  const errors = t.mock.method(console, 'error', () => {});
  const sharp = createImageProcess({ maxAgeMs: 1000, now: () => time, workerPath: fixture('sticky-image-worker.mjs') });
  await sharp('a').toBuffer();
  const first = sharp.pid();
  process.env.STICKY_WORKER_EXIT = '1';
  t.after(() => { delete process.env.STICKY_WORKER_EXIT; });
  time = 1000;
  for (let i = 0; i < 5; i++) assert.equal(await sharp('slow').toBuffer(), 'slow');
  await until(() => errors.mock.callCount() > 0);
  await sharp('slow').toBuffer();
  assert.equal(sharp.pid(), first);
  assert.equal(errors.mock.callCount(), 1);
  delete process.env.STICKY_WORKER_EXIT;
  time = 62_000;
  await sharp('a').toBuffer();
  await until(() => sharp.pid() !== first && !alive(first));
});

test('arguments that cannot be copied reject and leave the process usable', async () => {
  const sharp = createImageProcess({ timeoutMs: 1000, workerPath: fixture('sticky-image-worker.mjs') });
  await assert.rejects(sharp('a', { bad() {} }).toBuffer(), /could not be cloned/);
  assert.equal(await sharp('b').toBuffer(), 'b');
});

const script = body => ['--input-type=module', '-e', `import { sharp } from ${JSON.stringify(new URL('../src/image-process.mjs', import.meta.url).href)}; const draw = () => sharp({ create: { width: 8, height: 8, channels: 3, background: '#000' } }).png().toBuffer(); ${body}`];

test('an idle image process does not keep the app running, and ends with it', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, script('await draw(); console.log(sharp.pid());'), { timeout: 10_000 });
  await until(() => !alive(Number(stdout)));
});

test('only the image process loads sharp', async () => {
  const dir = new URL('../src/', import.meta.url);
  const users = [];
  for (const name of await readdir(dir)) if (name.endsWith('.mjs') && /(from|import\()\s*['"]sharp['"]/.test(await readFile(new URL(name, dir), 'utf8'))) users.push(name);
  assert.deepEqual(users, ['image-worker.mjs']);
});
