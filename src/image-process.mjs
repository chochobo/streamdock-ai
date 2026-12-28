import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Draws images in a child process that is replaced regularly (#58).
//
// On macOS, sharp's text renderer (pango) loads every installed font again for
// each new drawing thread and never frees that list. libvips ends idle threads
// after about 15 seconds, so an app that redraws now and then leaks for as long
// as it runs: 110 GB in 13 days. The leak is inside the bundled library, and only
// ending the process returns the memory.
const WORKER = fileURLToPath(new URL('./image-worker.mjs', import.meta.url));
const MAX_AGE_MS = 10 * 60_000;
const TIMEOUT_MS = 15_000;
const REPLACE_RETRY_MS = 60_000;
const CHAINED = ['resize', 'rotate', 'composite', 'ensureAlpha', 'raw', 'png', 'jpeg'];
const RESULTS = ['toBuffer', 'metadata'];
const WARM_UP = { calls: [['png', []]], result: { name: 'toBuffer', args: [] },
  input: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><text font-family="sans-serif" font-weight="bold">가a</text></svg>') };

/** Returns a function used like sharp(input, options).…toBuffer(), limited to the calls above. */
export function createImageProcess({ maxAgeMs = MAX_AGE_MS, timeoutMs = TIMEOUT_MS, workerPath = WORKER, now = () => performance.now() } = {}) {
  // Jobs wait here and go to the process one at a time, so a stuck image costs
  // the ones behind it a delay but never their own time limit or retry.
  const queue = [];
  let running = null, current = null, replacing = false, replaceAfter = 0, nextId = 0;

  function start() {
    const env = { ...process.env };
    delete env.STREAMDOCK_NATIVE_TOKEN;
    const child = fork(workerPath, [], { serialization: 'advanced', execArgv: [], env, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const worker = { child, job: null, startedAt: now(), retired: false, dead: false };
    const lost = () => {
      if (worker.dead) return;
      worker.dead = true;
      if (current === worker) current = null;
      const job = worker.job;
      if (job) finish(worker, () => job.lost());
    };
    child.on('message', ({ id, value, error }) => {
      const job = worker.job;
      if (job?.id !== id) return;
      finish(worker, () => { if (error === undefined) job.resolve(value); else job.reject(new Error(error)); });
    });
    child.on('error', lost);
    child.on('exit', lost);
    settle(worker);
    return worker;
  }

  function finish(worker, report) {
    clearTimeout(worker.job.timer);
    worker.job = null;
    settle(worker);
    report();
  }

  // An idle child must not keep this process alive; a busy one must.
  function settle({ child, job, retired }) {
    if (job) { child.ref(); child.channel?.ref(); return; }
    child.unref();
    child.channel?.unref();
    if (retired && child.connected) child.disconnect();
  }

  function post(worker, job) {
    job.id = ++nextId;
    worker.job = job;
    job.timer = setTimeout(() => {
      // This image is the problem: do not try it again.
      worker.child.kill('SIGKILL');
      if (current === worker) current = null;
      finish(worker, () => job.reject(new Error('Image took too long')));
    }, timeoutMs);
    settle(worker);
    try {
      // A failed delivery is followed by 'exit' or 'error', which calls lost().
      worker.child.send({ id: job.id, ...job.message }, () => {});
    } catch (error) {
      // The arguments could not be copied to another process.
      finish(worker, () => job.reject(error));
    }
  }

  function pump() {
    if (running || !queue.length) return;
    running = queue.shift();
    post(active(), running);
  }

  function run(message) {
    return new Promise((resolve, reject) => {
      const done = report => value => { running = null; report(value); pump(); };
      const job = { message, resolve: done(resolve), reject: done(reject), retried: false };
      job.lost = () => {
        if (job.retried) { job.reject(new Error('Image process stopped')); return; }
        job.retried = true;
        post(active(), job);
      };
      queue.push(job);
      pump();
    });
  }

  function active() {
    current ||= start();
    if (!replacing && now() - current.startedAt >= maxAgeMs && now() >= replaceAfter) replace();
    return current;
  }

  // Load the fonts in the new process first, so no key press waits for them.
  function replace() {
    replacing = true;
    const next = start();
    const failed = error => {
      replacing = false;
      replaceAfter = now() + REPLACE_RETRY_MS;
      next.child.kill('SIGKILL');
      console.error(`Image process was not replaced: ${error?.message || 'it stopped'}`);
    };
    post(next, { message: WARM_UP, reject: failed, lost: failed, resolve() {
      replacing = false;
      const old = current;
      current = next;
      if (old) { old.retired = true; settle(old); }
    } });
  }

  function image(input, options) {
    const calls = [];
    const chain = {};
    for (const name of CHAINED) chain[name] = (...args) => { calls.push([name, args]); return chain; };
    for (const name of RESULTS) chain[name] = (...args) => run({ input, options, calls: [...calls], result: { name, args } });
    return chain;
  }
  image.pid = () => current?.child.pid;
  return image;
}

/** The one image process of this app. */
export const sharp = createImageProcess();
