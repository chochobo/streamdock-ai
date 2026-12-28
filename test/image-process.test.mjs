import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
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

test('a process that never answers is stopped and the caller gets an error', async () => {
  const sharp = createImageProcess({ timeoutMs: 100, workerPath: new URL('./fixtures/silent-image-worker.mjs', import.meta.url).pathname });
  await assert.rejects(sharp(svg('red')).png().toBuffer(), /Image process stopped/);
});

test('only the image process loads sharp', async () => {
  const dir = new URL('../src/', import.meta.url);
  const users = [];
  for (const name of await readdir(dir)) if (name.endsWith('.mjs') && /(from|import\()\s*['"]sharp['"]/.test(await readFile(new URL(name, dir), 'utf8'))) users.push(name);
  assert.deepEqual(users, ['image-worker.mjs']);
});
