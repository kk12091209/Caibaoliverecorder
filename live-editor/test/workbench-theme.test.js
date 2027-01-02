import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp, fetch } from './helpers/authenticated-app.js';
import { ui } from '../shared/ui-copy.js';
import { WORKBENCH_THEMES, WORKBENCH_THEME_SETTING } from '../shared/workbench-theme.js';

test('new workbenches use graphite, saved themes and the classic fallback survive restarts', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'caibo-workbench-theme-'));
  let app;
  const start = () => createApp({data: root, port: 0, noRecorder: true, preparation: false, compact: false, ffmpeg: "not-launched", ffprobe: "not-launched"});
  const change = theme => fetch(app.runtime.origin + '/api/workbench-theme', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({theme})
  });
  try {
    app = await start();
    const recordingStyle = app.snapshot().recordingStyle;
    const danmakuStyle = app.snapshot().danmakuStyle;
    assert.equal(app.snapshot().workbenchTheme, 'studio');
    for (const theme of WORKBENCH_THEMES) {
      const response = await change(theme);
      assert.equal(response.status, 200, theme);
      assert.deepEqual(await response.json(), {theme});
      assert.equal(app.snapshot().workbenchTheme, theme);
    }
    const savedTheme = WORKBENCH_THEMES.at(-1);
    assert.equal((await change('unknown')).status, 400);
    assert.equal(app.snapshot().workbenchTheme, savedTheme);
    await app.close();
    app = null;

    app = await start();
    assert.equal(app.snapshot().workbenchTheme, savedTheme);
    assert.deepEqual(app.snapshot().recordingStyle, recordingStyle);
    assert.deepEqual(app.snapshot().danmakuStyle, danmakuStyle);
    assert.equal((await change('classic')).status, 200);
    assert.equal(app.snapshot().workbenchTheme, 'classic');
    app.store.setting(WORKBENCH_THEME_SETTING, 'a-theme-from-a-newer-version');
    assert.equal(app.snapshot().workbenchTheme, 'classic');
  } finally {
    await app?.close();
    await fs.rm(root, {recursive: true, force: true});
  }
});

const themeCss = await fs.readFile(new URL('../src/theme.css', import.meta.url), 'utf8');
function paletteFor(id) {
  return themeCss.split('[data-workbench-theme="' + id + '"] {')[1]?.split('}')[0] || '';
}

test('every workbench theme has a palette, menu label, and frame swatch', () => {
  for (const id of WORKBENCH_THEMES) {
    assert.ok(ui.workbench.theme[id], `Missing menu label for ${id}`);
    assert.match(paletteFor(id), /--panel:\s*#[0-9a-f]{6}\s*;/i);
  }
});

function color(css, role) {
  const hex = css.match(new RegExp('--' + role + ':\\s*#([\\da-f]{3}|[\\da-f]{6});', 'i'))?.[1];
  assert.ok(hex, 'Missing color for ' + role);
  const full = hex.length === 3 ? hex.replace(/./g, '$&$&') : hex;
  return full.match(/../g).map(pair => parseInt(pair, 16) / 255);
}

function luminance(rgb) {
  const [r, g, b] = rgb.map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

test('all themes keep labels readable on the sidebar and both ends of a selected recording', () => {
  const title = color(themeCss, 'frame-ink');
  const live = color(themeCss, 'material-live');
  for (const id of WORKBENCH_THEMES) {
    const palette = paletteFor(id);
    const get = role => color(palette, role);
    const check = (label, fg, bg, minimum = 4.5) => {
      const a = luminance(fg) + 0.05, b = luminance(bg) + 0.05;
      const ratio = Math.max(a / b, b / a);
      assert.ok(ratio >= minimum, id + ' ' + label + ' contrast ' + ratio.toFixed(2));
    };
    check('sidebar', get('muted'), get('panel'));
    check('control', get('accent-dark'), get('selected'));
    check('playhead', get('playhead'), get('card'), 3);
    for (const end of ['material-start', 'material-end']) {
      const bg = get(end);
      check('title', title, bg);
      check('metadata', get('material-muted'), bg);
      check('recording indicator', color(themeCss, 'material-live-dot'), bg, 3);
      // The time chip adds a translucent white layer (#ffffff1f).
      check('live duration', live, bg.map(v => v + (1 - v) * 0x1f / 255));
    }
  }
});
