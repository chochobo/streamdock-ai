import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';

// Runs shortcut items (#33) and system controls. Callers decide *when* to run
// (a physical key or an authenticated press); nothing here reads agent or
// network data. Every external program is started directly, never through a
// shell, and failures return a short fixed message: command output, paths and
// error text never reach the device, status API or logs.

const execFileAsync = promisify(execFile);
const OSASCRIPT = '/usr/bin/osascript';
const OPEN = '/usr/bin/open';
export const VOLUME_STEP = 6;
const COMMAND_TIMEOUT_MS = 10_000;
const AUTOMATION_TIMEOUT_MS = 5_000;

// pbcopy reads the locale, which a GUI-launched process may not have; without
// an explicit UTF-8 locale Korean text arrives garbled.
function pbcopy(value) {
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/pbcopy', [], { stdio: ['pipe', 'ignore', 'ignore'], env: { ...process.env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' } });
    child.on('error', reject);
    child.on('close', code => (code === 0 ? resolve() : reject(new Error('pbcopy failed'))));
    child.stdin.on('error', reject);
    child.stdin.end(value);
  });
}

// Feelharmonic (a music player) takes the Mac volume keys while it plays, but
// synthesized volume-key events never reach it (macOS drops them), so the
// volume keys ask it directly over a distributed notification first
// (lifefeel/feelharmonic#230). It answers whether it applied one step; any
// other outcome (not running, declined, no answer in time) falls back to the
// system volume. The script takes no user data: only 'up'/'down' and a UUID.
const FEELHARMONIC_TIMEOUT_MS = 2_000;
export const FEELHARMONIC_SCRIPT = `ObjC.import('AppKit');
function run(argv) {
  const step = argv[0], id = argv[1];
  // A bridged NSArray's count is not a JS number: compare after Number().
  if (Number($.NSRunningApplication.runningApplicationsWithBundleIdentifier('com.lifefeel.feelharmonic').count) === 0) return 'absent';
  let answer = 'none';
  ObjC.registerSubclass({ name: 'StreamDockVolumeReply', methods: { 'reply:': { types: ['void', ['id']], implementation: function (note) {
    const info = note.userInfo;
    if (!info || info.isNil() || ObjC.unwrap(info.objectForKey('id')) !== id) return;
    answer = ObjC.unwrap(info.objectForKey('handled')) === true ? 'handled' : 'declined';
  } } } });
  const center = $.NSDistributedNotificationCenter.defaultCenter;
  // The center does not retain observers: keep this one referenced until the wait ends.
  const observer = $.StreamDockVolumeReply.alloc.init;
  center.addObserverSelectorNameObject(observer, 'reply:', 'com.lifefeel.feelharmonic.volume-step.reply', $());
  // deliverImmediately: Feelharmonic is usually in the background, where delivery is otherwise held back.
  // sentAt: Feelharmonic drops requests older than 400 ms, so a late one never applies after this gives up.
  center.postNotificationNameObjectUserInfoDeliverImmediately('com.lifefeel.feelharmonic.volume-step', $(), $({ step, id, sentAt: Date.now() }), true);
  const deadline = Date.now() + 500;
  while (answer === 'none' && Date.now() < deadline) $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.02));
  center.removeObserver(observer);
  return answer;
}`;

// The step in points comes as the first argument; the result is clamped to 0..100.
export const SYSTEM_VOLUME_SCRIPT = `on run argv
  set current to output volume of (get volume settings)
  if current is missing value then return "missing value"
  set next to current + ((item 1 of argv) as integer)
  if next < 0 then set next to 0
  if next > 100 then set next to 100
  if next is not current then set volume output volume next
  return next
end run`;

const ok = (code, message, extra = {}) => ({ ok: true, code, message, ...extra });
const fail = (code, message) => ({ ok: false, code, message });

export function createSystemActions({ run = execFileAsync, copy = pbcopy, platform = process.platform, volumeHelper = null } = {}) {
  const osascript = (script, timeout = AUTOMATION_TIMEOUT_MS) => run(OSASCRIPT, ['-e', script], { timeout });

  // Reading and setting the volume each cost ~0.3 s in osascript, so one
  // run does both: prints the new level, or `missing value` for an output
  // without a software volume. `delta` arrives as an argument, never as code.
  async function stepSystemVolume(delta) {
    // `--`: without it osascript reads a negative step such as -6 as an option and fails.
    const { stdout } = await run(OSASCRIPT, ['-e', SYSTEM_VOLUME_SCRIPT, '--', String(delta)], { timeout: AUTOMATION_TIMEOUT_MS });
    const value = Number.parseInt(String(stdout).trim(), 10);
    return Number.isInteger(value) && value >= 0 && value <= 100 ? value : null;
  }

  /**
   * The bundled CoreAudio helper's answer line (#56); null when there is no
   * helper (backend run outside the app) or it never ran the command: the
   * caller then uses osascript. "error" and "invalid" count as not run (the
   * tool changes nothing in those cases). 'unknown' when the command may have
   * applied without an answer: repeating it would step twice or undo a mute.
   */
  async function helperAnswer(command) {
    if (!volumeHelper) return null;
    try {
      const answer = await volumeHelper.send(command);
      return answer === 'error' || answer === 'invalid' ? null : answer;
    } catch (error) {
      return error?.mayHaveApplied === true ? 'unknown' : null;
    }
  }

  /** True when Feelharmonic applied one volume step itself. Never throws. */
  async function feelharmonicStep(up) {
    try {
      const { stdout } = await run(OSASCRIPT, ['-l', 'JavaScript', '-e', FEELHARMONIC_SCRIPT, up ? 'up' : 'down', randomUUID()], { timeout: FEELHARMONIC_TIMEOUT_MS });
      return String(stdout).trim() === 'handled';
    } catch {
      return false;
    }
  }

  /**
   * One volume step: Feelharmonic's own volume while it holds the volume keys
   * (one of its steps, whatever `delta` is), otherwise the output volume by
   * `delta` points (clamped to 0..100).
   */
  // Steps run one at a time: each reads then sets the volume, and fast
  // presses (or rocker clicks) would otherwise lose steps.
  let volumeQueue = Promise.resolve();
  function adjustVolume(delta) {
    const next = volumeQueue.then(() => stepVolume(delta));
    volumeQueue = next.catch(() => {});
    return next;
  }

  async function stepVolume(delta) {
    if (platform !== 'darwin') return fail('unsupported_platform', '현재 macOS에서만 쓸 수 있습니다.');
    if (delta !== 0 && await feelharmonicStep(delta > 0)) {
      return ok('volume', delta > 0 ? 'Feelharmonic 볼륨 올림' : 'Feelharmonic 볼륨 내림', { target: 'feelharmonic' });
    }
    const viaHelper = await helperAnswer(`step ${delta}`);
    if (viaHelper === 'unknown') return fail('volume_failed', '볼륨을 바꾸지 못했습니다.');
    if (viaHelper !== null) {
      if (viaHelper === 'missing value') return fail('volume_unavailable', '이 출력 장치는 볼륨을 조절할 수 없습니다.');
      const level = Number.parseInt(viaHelper, 10);
      if (/^\d{1,3}$/.test(viaHelper) && level <= 100) return ok('volume', `볼륨 ${level}%`, { volume: level });
    }
    try {
      const next = await stepSystemVolume(delta);
      if (next === null) return fail('volume_unavailable', '이 출력 장치는 볼륨을 조절할 수 없습니다.');
      return ok('volume', `볼륨 ${next}%`, { volume: next });
    } catch {
      return fail('volume_failed', '볼륨을 바꾸지 못했습니다.');
    }
  }

  async function toggleMute() {
    if (platform !== 'darwin') return fail('unsupported_platform', '현재 macOS에서만 쓸 수 있습니다.');
    const viaHelper = await helperAnswer('mute');
    if (viaHelper === 'muted') return ok('mute', '음소거를 켰습니다.', { muted: true });
    if (viaHelper === 'unmuted') return ok('mute', '음소거를 껐습니다.', { muted: false });
    if (viaHelper === 'unknown') return fail('mute_failed', '음소거를 바꾸지 못했습니다.');
    // 'missing value': the tool only looks at the device-wide mute; osascript may still manage a per-channel one.
    try {
      await osascript('set volume output muted (not (output muted of (get volume settings)))');
      return ok('mute', '음소거를 전환했습니다.');
    } catch {
      return fail('mute_failed', '음소거를 바꾸지 못했습니다.');
    }
  }

  async function system(name) {
    switch (name) {
      case 'volume-up': return adjustVolume(VOLUME_STEP);
      case 'volume-down': return adjustVolume(-VOLUME_STEP);
      case 'mute': return toggleMute();
      case 'display-sleep':
        try { await run('/usr/bin/pmset', ['displaysleepnow'], { timeout: AUTOMATION_TIMEOUT_MS }); return ok('display_sleep', '화면을 껐습니다.'); }
        catch { return fail('display_sleep_failed', '화면을 끄지 못했습니다.'); }
      case 'screensaver':
        try { await run(OPEN, ['-a', 'ScreenSaverEngine'], { timeout: AUTOMATION_TIMEOUT_MS }); return ok('screensaver', '화면보호기를 시작했습니다.'); }
        catch { return fail('screensaver_failed', '화면보호기를 시작하지 못했습니다.'); }
      default: return fail('unsupported', '지원하지 않는 동작입니다.');
    }
  }

  async function pasteText(item) {
    try { await copy(item.text); } catch { return fail('copy_failed', '클립보드에 복사하지 못했습니다.'); }
    try {
      await osascript('tell application "System Events" to keystroke "v" using command down');
      if (item.submit === true) await osascript('tell application "System Events" to key code 36');
      return ok('pasted', item.submit === true ? '붙여넣고 입력했습니다.' : '붙여넣었습니다.');
    } catch (error) {
      // 1002 is "not allowed to send keystrokes": the Accessibility permission.
      const denied = /1002|not allowed to send keystrokes/i.test(String(error?.stderr ?? error?.message ?? ''));
      return denied
        ? fail('permission_required', '클립보드에는 복사했습니다. 붙여넣으려면 손쉬운 사용 권한이 필요합니다.')
        : fail('paste_failed', '클립보드에는 복사했지만 붙여넣지 못했습니다.');
    }
  }

  async function runCommand(item) {
    const [file, ...args] = item.command;
    try {
      // The backend's environment holds the native app token; a user command must not inherit it.
      const { STREAMDOCK_NATIVE_TOKEN, ...env } = process.env;
      await run(file, args, { timeout: COMMAND_TIMEOUT_MS, maxBuffer: 64 * 1024, env });
      return ok('command_ran', '명령을 실행했습니다.');
    } catch (error) {
      return error?.killed === true || error?.signal === 'SIGTERM'
        ? fail('command_timeout', '명령이 시간 안에 끝나지 않았습니다.')
        : fail('command_failed', '명령이 실패했습니다.');
    }
  }

  async function execute(item) {
    if (platform !== 'darwin') return fail('unsupported_platform', '현재 macOS에서만 쓸 수 있습니다.');
    switch (item?.type) {
      case 'app':
        try { await run(OPEN, ['-a', item.app], { timeout: AUTOMATION_TIMEOUT_MS }); return ok('opened', '앱을 열었습니다.'); }
        catch { return fail('open_failed', '앱을 열지 못했습니다.'); }
      case 'url':
        try { await run(OPEN, [item.url], { timeout: AUTOMATION_TIMEOUT_MS }); return ok('opened', '링크를 열었습니다.'); }
        catch { return fail('open_failed', '링크를 열지 못했습니다.'); }
      case 'system': return system(item.system);
      case 'text': return pasteText(item);
      case 'command': return runCommand(item);
      default: return fail('unsupported', '지원하지 않는 동작입니다.');
    }
  }

  return { execute, adjustVolume, toggleMute };
}
