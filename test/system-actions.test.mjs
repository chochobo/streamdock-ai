import test from 'node:test';
import assert from 'node:assert/strict';
import { createSystemActions, FEELHARMONIC_SCRIPT, SYSTEM_VOLUME_SCRIPT } from '../src/system-actions.mjs';

function harness({ volume = 50, fail = null, copyFail = false, feelharmonic = 'absent' } = {}) {
  const calls = [];
  const copied = [];
  const run = async (file, args, options) => {
    calls.push({ file, args, options });
    if (typeof fail === 'function') { const error = fail(file, args); if (error) throw error; }
    if (args[0] === '-l') return { stdout: `${feelharmonic}\n`, stderr: '' };
    if (args[1] === SYSTEM_VOLUME_SCRIPT) {
      if (volume === null) return { stdout: 'missing value\n', stderr: '' };
      volume = Math.max(0, Math.min(100, volume + Number(args[3])));
      return { stdout: `${volume}\n`, stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };
  const copy = async value => { if (copyFail) throw new Error('no pbcopy'); copied.push(value); };
  return { actions: createSystemActions({ run, copy, platform: 'darwin' }), calls, copied };
}
const osa = (calls, index) => calls[index].args.at(-1);

test('apps and links open through /usr/bin/open without a shell', async () => {
  const { actions, calls } = harness();
  assert.equal((await actions.execute({ type: 'app', label: '터미널', app: 'Terminal' })).ok, true);
  assert.deepEqual(calls[0], { file: '/usr/bin/open', args: ['-a', 'Terminal'], options: calls[0].options });
  assert.equal((await actions.execute({ type: 'url', label: 'g', url: 'https://example.com/' })).ok, true);
  assert.deepEqual(calls[1].args, ['https://example.com/']);
});

test('a failing open reports an error without leaking the command output', async () => {
  const { actions } = harness({ fail: () => Object.assign(new Error('boom /Users/x/secret'), { code: 1, stderr: 'secret path' }) });
  const result = await actions.execute({ type: 'app', label: 'x', app: 'Nope' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'open_failed');
  assert.doesNotMatch(JSON.stringify(result), /secret|Users/);
});

// The system volume call: one osascript run with the step as its argument.
const volumeCall = calls => calls.find(call => call.args[1] === SYSTEM_VOLUME_SCRIPT);

test('volume steps by 6 within 0..100 in one osascript run and reports the new level', async () => {
  const { actions, calls } = harness({ volume: 50 });
  const result = await actions.execute({ type: 'system', system: 'volume-up' });
  assert.equal(result.ok, true);
  assert.equal(result.volume, 56);
  assert.match(result.message, /56/);
  assert.deepEqual(volumeCall(calls).args, ['-e', SYSTEM_VOLUME_SCRIPT, '--', '6']);
  assert.equal(calls.length, 2, 'Feelharmonic is asked, then one volume run');
  assert.equal((await harness({ volume: 3 }).actions.execute({ type: 'system', system: 'volume-down' })).volume, 0);
  assert.equal((await harness({ volume: 98 }).actions.execute({ type: 'system', system: 'volume-up' })).volume, 100);
});

test('the system volume script clamps, skips a no-op set and takes the step as an argument', () => {
  assert.match(SYSTEM_VOLUME_SCRIPT, /^on run argv/);
  assert.match(SYSTEM_VOLUME_SCRIPT, /\(item 1 of argv\) as integer/);
  assert.match(SYSTEM_VOLUME_SCRIPT, /if next < 0 then set next to 0/);
  assert.match(SYSTEM_VOLUME_SCRIPT, /if next > 100 then set next to 100/);
  assert.match(SYSTEM_VOLUME_SCRIPT, /if next is not current then set volume output volume next/);
  assert.match(SYSTEM_VOLUME_SCRIPT, /if current is missing value then return "missing value"/);
});

test('adjustVolume is reusable for the rocker with any step', async () => {
  const { actions, calls } = harness({ volume: 40 });
  const result = await actions.adjustVolume(-10);
  assert.equal(result.ok, true);
  assert.equal(result.volume, 30);
  // A negative step must follow `--`, or osascript takes it for an option ("illegal option -- 1").
  assert.deepEqual(volumeCall(calls).args.slice(2), ['--', '-10']);
});

test('volume asks Feelharmonic first with only the direction and a fresh id', async () => {
  const { actions, calls } = harness({ feelharmonic: 'handled' });
  const result = await actions.execute({ type: 'system', system: 'volume-down' });
  assert.deepEqual(result, { ok: true, code: 'volume', message: 'Feelharmonic 볼륨 내림', target: 'feelharmonic' });
  assert.equal(calls.length, 1, 'the system volume is not touched');
  const [ask] = calls;
  assert.equal(ask.file, '/usr/bin/osascript');
  assert.deepEqual(ask.args.slice(0, 3), ['-l', 'JavaScript', '-e']);
  assert.equal(ask.args[4], 'down');
  assert.match(ask.args[5], /^[0-9a-f-]{36}$/);
  assert.equal(ask.args.length, 6);
  assert.ok(ask.options.timeout > 0);
  await actions.execute({ type: 'system', system: 'volume-up' });
  assert.equal(calls[1].args[4], 'up');
  assert.notEqual(calls[1].args[5], ask.args[5]);
  assert.equal((await actions.adjustVolume(6)).message, 'Feelharmonic 볼륨 올림');
});

test('volume falls back to the system volume when Feelharmonic does not take the step', async () => {
  for (const answer of ['absent', 'declined', 'none', '']) {
    const { actions, calls } = harness({ volume: 50, feelharmonic: answer });
    const result = await actions.execute({ type: 'system', system: 'volume-up' });
    assert.equal(result.volume, 56, answer);
    assert.ok(volumeCall(calls), answer);
  }
  const broken = harness({ volume: 50, fail: (file, args) => (args[0] === '-l' ? Object.assign(new Error('timeout'), { killed: true }) : null) });
  const result = await broken.actions.execute({ type: 'system', system: 'volume-down' });
  assert.equal(result.ok, true);
  assert.equal(result.volume, 44);
});

test('an output without a software volume is reported, not guessed', async () => {
  const { actions } = harness({ volume: null });
  const result = await actions.execute({ type: 'system', system: 'volume-up' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'volume_unavailable');
});

test('a failing volume run is reported without its output', async () => {
  const { actions } = harness({ fail: (file, args) => (args[1] === SYSTEM_VOLUME_SCRIPT ? Object.assign(new Error('secret'), { stderr: 'secret' }) : null) });
  const result = await actions.execute({ type: 'system', system: 'volume-up' });
  assert.deepEqual(result, { ok: false, code: 'volume_failed', message: '볼륨을 바꾸지 못했습니다.' });
});

test('mute toggles and the other system keys use fixed commands', async () => {
  const { actions, calls } = harness();
  await actions.execute({ type: 'system', system: 'mute' });
  assert.match(osa(calls, 0), /set volume output muted \(not \(output muted of \(get volume settings\)\)\)/);
  await actions.execute({ type: 'system', system: 'display-sleep' });
  assert.deepEqual([calls[1].file, calls[1].args], ['/usr/bin/pmset', ['displaysleepnow']]);
  await actions.execute({ type: 'system', system: 'screensaver' });
  assert.deepEqual([calls[2].file, calls[2].args], ['/usr/bin/open', ['-a', 'ScreenSaverEngine']]);
  assert.equal((await actions.toggleMute()).ok, true);
});

test('text is copied as UTF-8 and pasted; submit adds Return', async () => {
  const { actions, calls, copied } = harness();
  const result = await actions.execute({ type: 'text', label: 'c', text: '계속 진행해 주세요.', submit: true });
  assert.equal(result.ok, true);
  assert.deepEqual(copied, ['계속 진행해 주세요.']);
  assert.equal(osa(calls, 0), 'tell application "System Events" to keystroke "v" using command down');
  assert.equal(osa(calls, 1), 'tell application "System Events" to key code 36');
  const plain = harness();
  await plain.actions.execute({ type: 'text', label: 'c', text: 'x', submit: false });
  assert.equal(plain.calls.length, 1, 'no Return without submit');
});

test('without Accessibility permission the text stays on the clipboard and the key says so', async () => {
  const { actions, copied } = harness({ fail: (file, args) => /keystroke/.test(args.at(-1) || '') ? Object.assign(new Error('x'), { stderr: 'osascript is not allowed to send keystrokes. (1002)' }) : null });
  const result = await actions.execute({ type: 'text', label: 'c', text: 'hello', submit: false });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'permission_required');
  assert.deepEqual(copied, ['hello']);
  assert.match(result.message, /손쉬운 사용/);
});

test('a clipboard failure is reported before any paste is tried', async () => {
  const { actions, calls } = harness({ copyFail: true });
  const result = await actions.execute({ type: 'text', label: 'c', text: 'x', submit: false });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'copy_failed');
  assert.equal(calls.length, 0);
});

test('commands run directly with their arguments, a timeout and no shell', async () => {
  const { actions, calls } = harness();
  const result = await actions.execute({ type: 'command', label: 'b', command: ['/usr/bin/make', '-C', '/tmp/x y', 'build'], hold: true });
  assert.equal(result.ok, true);
  assert.equal(calls[0].file, '/usr/bin/make');
  assert.deepEqual(calls[0].args, ['-C', '/tmp/x y', 'build']);
  assert.ok(calls[0].options.timeout > 0 && calls[0].options.timeout <= 30_000);
  assert.equal(calls[0].options.shell, undefined);
});

test('a command does not inherit the native app token', async () => {
  process.env.STREAMDOCK_NATIVE_TOKEN = 'a'.repeat(64);
  try {
    const { actions, calls } = harness();
    await actions.execute({ type: 'command', label: 'b', command: ['/usr/bin/true'], hold: true });
    assert.equal(calls[0].options.env.STREAMDOCK_NATIVE_TOKEN, undefined);
    assert.ok(calls[0].options.env.PATH, 'the rest of the environment is kept');
  } finally { delete process.env.STREAMDOCK_NATIVE_TOKEN; }
});

test('a failing or hanging command reports a short message without output', async () => {
  const failed = harness({ fail: () => Object.assign(new Error('Command failed'), { code: 2, stdout: 'TOKEN=abc', stderr: 'secret' }) });
  let result = await failed.actions.execute({ type: 'command', label: 'b', command: ['/bin/false'], hold: true });
  assert.deepEqual([result.ok, result.code], [false, 'command_failed']);
  assert.doesNotMatch(JSON.stringify(result), /TOKEN|secret/);
  const slow = harness({ fail: () => Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM' }) });
  result = await slow.actions.execute({ type: 'command', label: 'b', command: ['/bin/sleep', '99'], hold: true });
  assert.equal(result.code, 'command_timeout');
});

test('unknown kinds and other platforms do nothing', async () => {
  const { actions, calls } = harness();
  assert.equal((await actions.execute({ type: 'nope' })).code, 'unsupported');
  assert.equal((await actions.execute({ type: 'system', system: 'rm' })).code, 'unsupported');
  const linux = createSystemActions({ run: async () => { throw new Error('should not run'); }, copy: async () => {}, platform: 'linux' });
  assert.equal((await linux.execute({ type: 'app', app: 'X' })).code, 'unsupported_platform');
  assert.equal(calls.length, 0);
});

test('the Feelharmonic request script is valid JavaScript (CI never runs osascript)', () => {
  assert.doesNotThrow(() => new Function(FEELHARMONIC_SCRIPT));
  assert.match(FEELHARMONIC_SCRIPT, /sentAt: Date\.now\(\)/);
  assert.match(FEELHARMONIC_SCRIPT, /removeObserver\(observer\)/);
  // A bridged NSArray count compared with === 0 is never true: the script would wait 0.5 s for nothing.
  assert.match(FEELHARMONIC_SCRIPT, /Number\(\$\.NSRunningApplication\.runningApplicationsWithBundleIdentifier\('com\.lifefeel\.feelharmonic'\)\.count\) === 0/);
});

test('volume steps run one at a time so fast presses are not lost', async () => {
  let volume = 50;
  let active = 0;
  let overlap = false;
  const run = async (file, args) => {
    active += 1;
    if (active > 1) overlap = true;
    await new Promise(resolve => setTimeout(resolve, 2));
    active -= 1;
    if (args[0] === '-l') return { stdout: 'absent\n', stderr: '' };
    const read = volume;
    await new Promise(resolve => setTimeout(resolve, 2));
    volume = Math.max(0, Math.min(100, read + Number(args[3])));
    return { stdout: `${volume}\n`, stderr: '' };
  };
  const actions = createSystemActions({ run, copy: async () => {}, platform: 'darwin' });
  const results = await Promise.all([actions.adjustVolume(6), actions.adjustVolume(6), actions.adjustVolume(-6), actions.adjustVolume(6)]);
  assert.deepEqual(results.map(r => r.volume), [56, 62, 56, 62]);
  assert.equal(overlap, false);
});

test('real osascript accepts a negative step after -- (macOS only, the volume does not change)', { skip: process.platform !== 'darwin' }, async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  // -0 starts with a dash like a real downward step but leaves the volume as it is.
  const { stdout } = await promisify(execFile)('/usr/bin/osascript', ['-e', SYSTEM_VOLUME_SCRIPT, '--', '-0'], { timeout: 10_000 });
  assert.match(stdout.trim(), /^(\d{1,3}|missing value)$/);
});

// The CoreAudio helper (#56): a fake that answers each command from a table.
function withHelper(answers, options = {}) {
  const sent = [];
  const volumeHelper = {
    async send(command) {
      sent.push(command);
      const answer = answers[command];
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  const base = harness(options);
  const actions = createSystemActions({
    run: async (file, args, opts) => { base.calls.push({ file, args, options: opts }); return (options.feelharmonic === 'handled' && args[0] === '-l') ? { stdout: 'handled\n', stderr: '' } : (args[0] === '-l' ? { stdout: 'absent\n', stderr: '' } : { stdout: '50\n', stderr: '' }); },
    copy: async () => {},
    platform: 'darwin',
    volumeHelper,
  });
  return { actions, sent, calls: base.calls };
}

test('with the CoreAudio helper the volume and mute skip osascript', async () => {
  const { actions, sent, calls } = withHelper({ 'step 6': '56', 'step -6': '44', mute: 'muted' });
  assert.deepEqual(await actions.execute({ type: 'system', system: 'volume-up' }), { ok: true, code: 'volume', message: '볼륨 56%', volume: 56 });
  assert.equal((await actions.adjustVolume(-6)).volume, 44);
  assert.deepEqual(await actions.execute({ type: 'system', system: 'mute' }), { ok: true, code: 'mute', message: '음소거를 켰습니다.', muted: true });
  assert.deepEqual(sent, ['step 6', 'step -6', 'mute']);
  assert.ok(calls.every(call => call.args[0] === '-l'), 'only the Feelharmonic question runs osascript');
  const off = withHelper({ mute: 'unmuted' });
  assert.equal((await off.actions.toggleMute()).message, '음소거를 껐습니다.');
});

test('Feelharmonic still comes first: a handled step never reaches the helper', async () => {
  const { actions, sent } = withHelper({ 'step 6': '56' }, { feelharmonic: 'handled' });
  assert.equal((await actions.adjustVolume(6)).target, 'feelharmonic');
  assert.deepEqual(sent, []);
});

test('an output without a software volume is reported from the helper', async () => {
  const { actions, calls } = withHelper({ 'step 6': 'missing value' });
  assert.equal((await actions.adjustVolume(6)).code, 'volume_unavailable');
  assert.ok(calls.every(call => call.args[0] === '-l'), 'osascript is not asked again');
});

test('no device-wide mute in the helper still lets osascript try (per-channel mute)', async () => {
  const { actions, calls } = withHelper({ mute: 'missing value' });
  assert.equal((await actions.toggleMute()).ok, true);
  assert.ok(calls.some(call => /set volume output muted/.test(String(call.args.at(-1)))));
});

test('a helper that may have applied the command is not repeated with osascript', async () => {
  const lost = Object.assign(new Error('volume helper timed out'), { mayHaveApplied: true });
  const { actions, calls } = withHelper({ 'step 6': lost, mute: lost });
  assert.deepEqual(await actions.adjustVolume(6), { ok: false, code: 'volume_failed', message: '볼륨을 바꾸지 못했습니다.' });
  assert.deepEqual(await actions.toggleMute(), { ok: false, code: 'mute_failed', message: '음소거를 바꾸지 못했습니다.' });
  assert.ok(calls.every(call => call.args[0] === '-l'), 'only the Feelharmonic question ran');
});

test('a failing helper falls back to osascript for that press', async () => {
  for (const answer of [new Error('timed out'), 'error', 'invalid', '101', 'garbage', undefined]) {
    const { actions, calls } = withHelper({ 'step 6': answer, mute: answer });
    const step = await actions.adjustVolume(6);
    assert.equal(step.volume, 50, String(answer));
    assert.ok(calls.some(call => call.args[1] === SYSTEM_VOLUME_SCRIPT), String(answer));
    const mute = await actions.toggleMute();
    assert.equal(mute.ok, true, String(answer));
    assert.ok(calls.some(call => /set volume output muted/.test(String(call.args.at(-1)))), String(answer));
  }
});
