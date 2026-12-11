import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createVolumeHelper } from '../src/volume-helper.mjs';

// A fake `streamdock-volume serve`: records spawns and command lines, answers on demand.
function fakeSpawner() {
  const spawned = [];
  const spawnProcess = (path, args, options) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.lines = [];
    child.killed = false;
    child.kill = () => { child.killed = true; };
    child.unref = () => {};
    child.stdin.setEncoding('utf8');
    child.stdin.on('data', chunk => child.lines.push(...String(chunk).split('\n').filter(Boolean)));
    child.answer = text => child.stdout.write(text);
    spawned.push({ path, args, options, child });
    // Like a real child: 'spawn' fires once the process is running (tests can emit 'error' first instead).
    if (!options?.noSpawn) setImmediate(() => { if (!child.failed) child.emit('spawn'); });
    return child;
  };
  return { spawned, spawnProcess };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('starts serve once and matches answers to commands in order, across split chunks', async () => {
  const { spawned, spawnProcess } = fakeSpawner();
  const helper = createVolumeHelper('/app/runtime/streamdock-volume', { spawnProcess });
  const first = helper.send('step 6');
  const second = helper.send('mute');
  await tick();
  assert.equal(spawned.length, 1);
  assert.deepEqual([spawned[0].path, spawned[0].args], ['/app/runtime/streamdock-volume', ['serve']]);
  assert.deepEqual(spawned[0].options.stdio, ['pipe', 'pipe', 'ignore']);
  assert.deepEqual(spawned[0].child.lines, ['step 6', 'mute']);
  spawned[0].child.answer('5');
  spawned[0].child.answer('6\nmu');
  spawned[0].child.answer('ted\n');
  assert.equal(await first, '56');
  assert.equal(await second, 'muted');
});

test('start warms the process up without sending anything', async () => {
  const { spawned, spawnProcess } = fakeSpawner();
  const helper = createVolumeHelper('/v', { spawnProcess });
  helper.start();
  helper.start();
  await tick();
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0].child.lines, []);
});

test('an exit rejects what is waiting and the next command starts a new process', async () => {
  const { spawned, spawnProcess } = fakeSpawner();
  const helper = createVolumeHelper('/v', { spawnProcess });
  const lost = helper.send('step 6');
  spawned[0].child.emit('exit', 1);
  await assert.rejects(lost, /exited/);
  const next = helper.send('step -6');
  assert.equal(spawned.length, 2);
  await tick();
  spawned[1].child.answer('50\n');
  assert.equal(await next, '50');
});

test('a spawn error rejects instead of throwing', async () => {
  const { spawned, spawnProcess } = fakeSpawner();
  const helper = createVolumeHelper('/missing', { spawnProcess });
  const pending = helper.send('mute');
  spawned[0].child.failed = true;
  spawned[0].child.emit('error', new Error('ENOENT'));
  // The process never ran, so the command surely did not apply: osascript may do it instead.
  await assert.rejects(pending, error => /failed/.test(error.message) && error.mayHaveApplied === false);
});

test('a slow answer times out, kills the process and fails everything queued behind it', async () => {
  const { spawned, spawnProcess } = fakeSpawner();
  const helper = createVolumeHelper('/v', { spawnProcess, timeoutMs: 20 });
  const first = helper.send('step 6');
  const second = helper.send('step 6');
  // The process was running: the command may have applied, so it must not be repeated elsewhere.
  await assert.rejects(first, error => /timed out/.test(error.message) && error.mayHaveApplied === true);
  await assert.rejects(second, /timed out/);
  assert.equal(spawned[0].child.killed, true);
  // A late answer from the killed process is ignored; a new process serves the next command.
  spawned[0].child.answer('56\n');
  const next = helper.send('step 6');
  assert.equal(spawned.length, 2);
  await tick();
  spawned[1].child.answer('62\n');
  assert.equal(await next, '62');
});

test('stop ends the process and its pipes so the backend can exit', async () => {
  const { spawned, spawnProcess } = fakeSpawner();
  const helper = createVolumeHelper('/v', { spawnProcess });
  helper.start();
  await tick();
  helper.stop();
  assert.equal(spawned[0].child.killed, true);
  assert.equal(spawned[0].child.stdin.destroyed, true);
  helper.stop();
});
