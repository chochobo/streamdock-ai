import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, chmod, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readShortcutsConfig } from '../src/shortcuts-config.mjs';
import { placeShortcuts, lockedKeys } from '../src/shortcut-placement.mjs';
import { featureItems } from '../src/feature-pages.mjs';
import { createModeRouter } from '../src/modes.mjs';
import { layoutFor, PROFILES } from '../src/device-profiles.mjs';

const fixture = JSON.parse(await readFile(new URL('./fixtures/shortcut-placement.json', import.meta.url), 'utf8'));
async function read(t, data) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'streamdock-place-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, 'shortcuts.json');
  await writeFile(file, JSON.stringify(data));
  await chmod(file, 0o600);
  return readShortcutsConfig({ file });
}

test('the shared fixture describes the real device layouts', () => {
  for (const [model, { cols, rows, locked }] of Object.entries(fixture.models)) {
    const layout = layoutFor(PROFILES[model]);
    assert.deepEqual([layout.cols, layout.rows, lockedKeys(layout)], [cols, rows, locked], model);
  }
  assert.deepEqual(Object.keys(fixture.models).sort(), Object.keys(PROFILES).sort());
});

test('placement follows the shared fixture (the settings window uses the same cases)', async t => {
  for (const { name, model, items, expected, misplaced } of fixture.cases) {
    const config = await read(t, { version: 1, builtins: false, items });
    assert.equal(config.items.length, items.length, `${name}: a bad place never drops the item`);
    const labels = new Map(config.items.map(item => [item.id, item.label]));
    const result = placeShortcuts(config.items, layoutFor(PROFILES[model]));
    assert.deepEqual(result.order.map(id => id && labels.get(id)), expected, name);
    assert.equal(result.misplaced, misplaced, `${name}: misplaced`);
  }
});

test('the device page shows placed keys, empty cells, later pages and a misplaced notice', async t => {
  const config = await read(t, { version: 1, builtins: false, items: [
    { label: '둘째', type: 'app', app: 'Notes', place: { xl: { page: 1, row: 1, col: 2 } } },
    { label: '다음쪽', type: 'app', app: 'Notes', place: { xl: { page: 2, row: 1, col: 1 } } },
    { label: '잠김', type: 'app', app: 'Notes', place: { xl: { page: 1, row: 1, col: 8 } } },
  ] });
  const layout = layoutFor(PROFILES.xl);
  const router = createModeRouter();
  router.openMode('shortcuts');
  const items = featureItems('shortcuts', { shortcuts: config, layout });
  assert.equal(items.at(-1).id, 'shortcuts-misplaced');
  assert.equal(items.at(-1).caption, '1개');
  const page1 = router.planPage({ items, layout });
  assert.equal(page1.pages, 2);
  assert.equal(page1.keys[0].action, 'none', 'cell 1 left empty');
  assert.equal(page1.keys[1].label, '둘째');
  assert.notEqual(page1.keys[7].label, '잠김', 'a locked summary key never holds a shortcut');
  router.commit(page1);
  router.press(layout.controls.next);
  const page2 = router.planPage({ items, layout });
  assert.equal(page2.page, 2);
  assert.deepEqual(page2.keys.filter(k => k.id).slice(0, 3).map(k => k.label), ['다음쪽', '잠김', '위치 오류']);
  // The 293S has no place here, so the same file fills in order.
  const small = layoutFor(PROFILES['293sv3']);
  const smallItems = featureItems('shortcuts', { shortcuts: config, layout: small });
  assert.ok(!smallItems.some(item => item.id === 'shortcuts-misplaced'));
});

test('a user system item replaces the same built-in key so it can be placed', async t => {
  const config = await read(t, { version: 1, items: [{ label: '음소거', type: 'system', system: 'mute', place: { xl: { page: 1, row: 2, col: 1 } } }] });
  const mutes = config.items.filter(item => item.system === 'mute');
  assert.equal(mutes.length, 1);
  assert.equal(mutes[0].builtin, undefined);
  assert.equal(config.items.filter(item => item.builtin).length, 4, 'the other built-ins stay');
  const order = placeShortcuts(config.items, layoutFor(PROFILES.xl)).order;
  assert.equal(order[7], mutes[0].id);
  assert.deepEqual(order.slice(8).map(id => config.items.find(item => item.id === id)?.system), ['volume-up', 'volume-down', 'display-sleep', 'screensaver']);
});

test('moving a key does not change its id', async t => {
  const a = await read(t, { version: 1, items: [{ label: 'A', type: 'app', app: 'Notes', place: { xl: { page: 1, row: 1, col: 1 } } }] });
  const b = await read(t, { version: 1, items: [{ label: 'A', type: 'app', app: 'Notes', place: { xl: { page: 2, row: 3, col: 4 } } }] });
  const c = await read(t, { version: 1, items: [{ label: 'A', type: 'app', app: 'Notes' }] });
  assert.equal(a.items[0].id, b.items[0].id);
  assert.equal(a.items[0].id, c.items[0].id);
});

test('a placed built-in (builtin: true) follows the built-in switch', async t => {
  const pinned = { label: '음소거', caption: '전환', type: 'system', system: 'mute', builtin: true, place: { xl: { page: 1, row: 1, col: 1 } } };
  const off = await read(t, { version: 1, builtins: false, items: [pinned, { label: 'A', type: 'app', app: 'Notes' }] });
  assert.deepEqual(off.items.map(item => item.label), ['A']);
  assert.equal(off.skipped, 0, 'a hidden built-in is not a skipped item');
  const on = await read(t, { version: 1, items: [pinned] });
  assert.equal(on.items.filter(item => item.system === 'mute').length, 1);
  assert.equal(placeShortcuts(on.items, layoutFor(PROFILES.xl)).order[0], on.items.find(item => item.system === 'mute').id);
  // A plain system item the user wrote stays even with the built-ins off.
  const own = await read(t, { version: 1, builtins: false, items: [{ ...pinned, builtin: undefined }] });
  assert.equal(own.items.length, 1);
});

test('the misplaced notice works without a layout (default device) and is translated', async () => {
  const items = featureItems('shortcuts', { shortcuts: { status: 'ok', skipped: 0, items: [{ id: 'sc-0-aaaaaaaa', label: 'A', type: 'app', app: 'Notes', placeInvalid: true }] } });
  assert.equal(items.at(-1).id, 'shortcuts-misplaced');
  const { translateKeys } = await import('../src/i18n.mjs');
  assert.equal(translateKeys([{ ...items.at(-1), index: 0 }], 'en')[0].label, 'Misplaced');
});
