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
const TIMEOUT_MS = 30_000;
const CHAINED = ['resize', 'rotate', 'composite', 'ensureAlpha', 'raw', 'png', 'jpeg'];
const RESULTS = ['toBuffer', 'metadata'];
const WARM_UP = { calls: [['png', []]], result: { name: 'toBuffer', args: [] },
  input: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><text font-family="sans-serif" font-weight="bold">가a</text></svg>') };

/** Returns a function used like sharp(input, options).…toBuffer(), limited to the calls above. */
export function createImageProcess({ maxAgeMs = MAX_AGE_MS, timeoutMs = TIMEOUT_MS, workerPath = WORKER, now = () => performance.now() } = {}) {
  let current = null, replacing = false, nextId = 0;

  function start() {
    const env = { ...process.env };
    delete env.STREAMDOCK_NATIVE_TOKEN;
    const child = fork(workerPath, [], { serialization: 'advanced', execArgv: [], env, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const worker = { child, jobs: new Map(), startedAt: now(), retired: false, dead: false };
    const lost = () => {
      if (worker.dead) return;
      worker.dead = true;
      if (current === worker) current = null;
      const jobs = [...worker.jobs.values()];
      worker.jobs.clear();
      for (const job of jobs) {
        clearTimeout(job.timer);
        // The process may have ended because of another job, or by itself.
        // Every job gets one more try in a new process.
        if (job.retried) job.reject(new Error('Image process stopped'));
        else { job.retried = true; send(active(), job); }
      }
    };
    child.on('message', ({ id, value, error }) => {
      const job = worker.jobs.get(id);
      if (!job) return;
      worker.jobs.delete(id);
      clearTimeout(job.timer);
      settle(worker);
      if (error === undefined) job.resolve(value); else job.reject(new Error(error));
    });
    child.on('error', lost);
    child.on('exit', lost);
    settle(worker);
    return worker;
  }

  // An idle child must not keep this process alive; a busy one must.
  function settle(worker) {
    if (worker.jobs.size) { worker.child.ref(); worker.child.channel?.ref(); return; }
    worker.child.unref();
    worker.child.channel?.unref();
    if (worker.retired && worker.child.connected) worker.child.disconnect();
  }

  function send(worker, job) {
    const id = ++nextId;
    worker.jobs.set(id, job);
    job.timer = setTimeout(() => worker.child.kill('SIGKILL'), timeoutMs);
    settle(worker);
    // A failed send is followed by 'exit' or 'error', which retries the job.
    worker.child.send({ id, ...job.message }, () => {});
  }

  function run(worker, message) {
    return new Promise((resolve, reject) => send(worker, { message, resolve, reject, retried: false }));
  }

  function active() {
    current ||= start();
    if (!replacing && now() - current.startedAt >= maxAgeMs) {
      // Load the fonts in the new process first, so no key press waits for them.
      replacing = true;
      const next = start();
      run(next, WARM_UP).catch(() => {}).finally(() => {
        replacing = false;
        if (next.dead) return;
        const old = current;
        current = next;
        if (old) { old.retired = true; settle(old); }
      });
    }
    return current;
  }

  function image(input, options) {
    const calls = [];
    const chain = {};
    for (const name of CHAINED) chain[name] = (...args) => { calls.push([name, args]); return chain; };
    for (const name of RESULTS) chain[name] = (...args) => run(active(), { input, options, calls: [...calls], result: { name, args } });
    return chain;
  }
  image.pid = () => current?.child.pid;
  return image;
}

/** The one image process of this app. */
export const sharp = createImageProcess();
