import { spawn } from 'node:child_process';

// Talks to the bundled `streamdock-volume serve` process (#56): CoreAudio
// volume and mute in a few milliseconds instead of ~0.3 s per osascript run.
// One command per line, one answer per line, in order. The process is started
// once (and again after it dies); a command that fails or takes longer than
// `timeoutMs` rejects. A rejection carries `mayHaveApplied`: true once the
// process had started, since the command may still have taken effect; the
// caller must not repeat it with osascript then (a volume step would apply
// twice, a mute toggle would cancel out).

export const VOLUME_HELPER_TIMEOUT_MS = 1_000;

export function createVolumeHelper(path, { spawnProcess = spawn, timeoutMs = VOLUME_HELPER_TIMEOUT_MS } = {}) {
  let child = null;
  let running = false;
  let buffer = '';
  const waiting = [];

  function failAll(error) {
    error.mayHaveApplied = running;
    while (waiting.length > 0) {
      const entry = waiting.shift();
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  function stop(error = new Error('volume helper stopped')) {
    const current = child;
    child = null;
    buffer = '';
    failAll(error);
    running = false;
    if (current) {
      current.stdin?.destroy();
      current.kill();
    }
  }

  function start() {
    if (child) return child;
    const started = spawnProcess(path, ['serve'], { stdio: ['pipe', 'pipe', 'ignore'] });
    child = started;
    started.on('spawn', () => { if (child === started) running = true; });
    started.on('error', () => { if (child === started) stop(new Error('volume helper failed')); });
    started.on('exit', () => { if (child === started) stop(new Error('volume helper exited')); });
    started.stdin.on('error', () => { if (child === started) stop(new Error('volume helper input closed')); });
    started.stdout.setEncoding('utf8');
    started.stdout.on('data', chunk => {
      if (child !== started) return;
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        const entry = waiting.shift();
        if (!entry) continue;
        clearTimeout(entry.timer);
        entry.resolve(line);
      }
    });
    // Not counted as work that keeps the backend alive; `stop()` on shutdown ends it.
    started.unref?.();
    return started;
  }

  /** Sends one command line (`step <points>` or `mute`) and resolves with the answer line. */
  function send(command) {
    return new Promise((resolve, reject) => {
      let helper;
      try { helper = start(); } catch (error) { reject(error); return; }
      const entry = { resolve, reject, timer: null };
      entry.timer = setTimeout(() => {
        // Answers come in order: after a lost one the rest would be misread, so start over.
        if (child === helper) stop(new Error('volume helper timed out'));
      }, timeoutMs);
      entry.timer.unref?.();
      waiting.push(entry);
      helper.stdin.write(`${command}\n`);
    });
  }

  return { start, send, stop };
}
