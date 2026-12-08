import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PRESETS, MODES, themeVars, contrast, themeCss, markSvg } from './themes.mjs';

const FILLS = ['--st-todo', '--st-progress', '--st-qa', '--st-review', '--st-blocked', '--st-done', '--h-fe', '--h-be', '--h-qa', '--h-roman'];

for (const preset of Object.keys(PRESETS)) {
  for (const mode of MODES) {
    test(`${preset} ${mode}: text reads (WCAG AA)`, () => {
      const v = themeVars({ preset }, mode);
      const pairs = [
        ['--fg', '--bg', 7], ['--fg', '--surface', 7], ['--fg', '--surface-2', 4.5], ['--muted', '--surface', 4.5], ['--muted', '--bg', 4.5],
        ['--on-accent', '--accent', 4.5], ['--warn-text', '--surface', 4.5], ['--ok-text', '--surface', 4.5], ['--on-mark', '--mark-bg', 4.5],
        ['--code-fg', '--code-bg', 7], ['--accent', '--surface', 3],
        ...FILLS.map((f) => ['--ink-on', f, 4.5]),
      ];
      for (const [a, b, min] of pairs) {
        const c = contrast(v[a], v[b]);
        assert.ok(c >= min, `${a} on ${b}: ${c.toFixed(2)} < ${min}`);
      }
    });
  }
}

test('a custom accent gets readable text in both modes', () => {
  for (const accent of ['#C8302A', '#1F3A6B', '#F2C94C', '#111111']) {
    for (const mode of MODES) {
      const v = themeVars({ preset: 'slate', accent }, mode);
      assert.ok(contrast(v['--on-accent'], v['--accent']) >= 4.5, `${accent} ${mode}`);
    }
  }
});

test('css has both modes and the mark svg escapes markup', () => {
  const css = themeCss({ preset: 'navy-red' });
  assert.match(css, /data-theme="light"/);
  assert.match(css, /data-theme="dark"/);
  assert.ok(!markSvg({ mark: '<s' }).includes('<s<'));
});
