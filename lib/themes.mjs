// Per-project look: a preset with a light and a dark palette, an optional accent, a 1–2 letter mark.
// Shared by the page (copied to public/board by scripts/sync-logic.mjs) and the tests (lib/themes.test.mjs checks WCAG contrast).

// Status fills, holders and rings are the same for every preset, so a status reads the same in every project.
// Chips put --ink-on (dark) text on the fills in both modes.
const STATUS = {
  light: {
    '--ink-on': '#2F2E2A',
    '--st-todo': '#E7E2D8', '--st-progress': '#E9C873', '--st-qa': '#C9D4DF', '--st-review': '#A3B8C9', '--st-blocked': '#E4A593', '--st-done': '#BCCAAE',
    '--h-fe': '#BCCAAE', '--h-be': '#C9D4DF', '--h-qa': '#E2D8C5', '--h-roman': '#E9C873',
    '--rg-todo': '#BDB7A8', '--rg-progress': '#D0A22B', '--rg-qa': '#7F9AB3', '--rg-review': '#4F7391', '--rg-blocked': '#C4573D', '--rg-done': '#55644A',
    '--warn-text': '#9E3F2A',
    '--code-bg': '#1D211B', '--code-fg': '#ECEDE6',
    '--scrim': 'rgb(0 0 0 / .45)',
    '--shadow': '0 1px 2px rgb(47 46 42 / .05)', '--shadow-hover': '0 10px 24px rgb(58 57 53 / .1)',
    '--bot-claude': '#D97757', '--bot-cursor-fg': '#FFFFFF', '--bot-cursor-bg': '#1B1B1B',
  },
  dark: {
    '--ink-on': '#1C1C19',
    '--st-todo': '#C9C3B6', '--st-progress': '#D9B65E', '--st-qa': '#AFC0CF', '--st-review': '#8FA9BF', '--st-blocked': '#D99581', '--st-done': '#A9BA99',
    '--h-fe': '#A9BA99', '--h-be': '#AFC0CF', '--h-qa': '#CFC4AE', '--h-roman': '#D9B65E',
    '--rg-todo': '#8A8476', '--rg-progress': '#E0B13C', '--rg-qa': '#8FAAC4', '--rg-review': '#79A0C2', '--rg-blocked': '#E07A60', '--rg-done': '#9DB08A',
    '--warn-text': '#F0A08A',
    '--code-bg': '#0B0D0A', '--code-fg': '#E4E6DE',
    '--scrim': 'rgb(0 0 0 / .6)',
    '--shadow': '0 1px 2px rgb(0 0 0 / .4)', '--shadow-hover': '0 10px 24px rgb(0 0 0 / .45)',
    '--bot-claude': '#E58A6B', '--bot-cursor-fg': '#1B1B1B', '--bot-cursor-bg': '#E8E8E8',
  },
};

// Brand part of each preset. `mark` is the badge fill (defaults to the accent).
const P = (bg, band, surface, surface2, line, fg, muted, accent, secondary, onAccent, okText, mark) => ({
  '--bg': bg, '--band': band, '--surface': surface, '--surface-2': surface2, '--line': line, '--fg': fg, '--muted': muted,
  '--accent': accent, '--secondary': secondary, '--on-accent': onAccent, '--ok-text': okText, '--mark-bg': mark || accent,
});

export const PRESETS = {
  sage: {
    label: 'Sage',
    light: P('#F5F4EF', '#E9EDE3', '#FFFFFF', '#F2F1EB', '#DDDBD2', '#2F2E2A', '#6B6F66', '#55644A', '#ADBBA1', '#FFFFFF', '#55644A'),
    dark: P('#171915', '#20251D', '#1F221C', '#262A23', '#383D33', '#E8E9E2', '#A3A89B', '#9DB08A', '#5D6B52', '#151812', '#A9C08F'),
  },
  'navy-red': {
    label: 'Navy & red',
    light: P('#F4F5F8', '#E3E8F2', '#FFFFFF', '#EEF0F5', '#D5DAE5', '#1C2333', '#5A6274', '#1F3A6B', '#C3CEE3', '#FFFFFF', '#2D5A3A', '#C8302A'),
    dark: P('#11151F', '#19202E', '#171C28', '#1E2433', '#2F3749', '#E6E9F0', '#9CA5B7', '#8FB0E8', '#34466B', '#0E1424', '#9CCB9F', '#E0524A'),
  },
  slate: {
    label: 'Slate',
    light: P('#F4F5F6', '#E6E9EC', '#FFFFFF', '#EFF1F3', '#D8DCE0', '#22272C', '#5E6670', '#3E5466', '#B7C3CE', '#FFFFFF', '#3F6146'),
    dark: P('#141719', '#1C2125', '#1A1E21', '#22272B', '#343B41', '#E5E8EA', '#9DA6AF', '#93AEC4', '#3E4E5C', '#111518', '#9CC5A2'),
  },
  plum: {
    label: 'Plum',
    light: P('#F7F4F6', '#EDE4EB', '#FFFFFF', '#F2EDF1', '#E0D6DE', '#2E2430', '#6A5D6C', '#6B3F6B', '#CDB5CB', '#FFFFFF', '#4D6640'),
    dark: P('#1A1519', '#241C23', '#201A20', '#2A2229', '#3E333D', '#EEE6ED', '#AEA1AD', '#D2A3CF', '#553D54', '#1A1219', '#B2CC9E'),
  },
  teal: {
    label: 'Teal',
    light: P('#F2F6F5', '#E0ECE9', '#FFFFFF', '#ECF2F0', '#D2DFDB', '#1F2B29', '#596965', '#1F6B63', '#A9CFC8', '#FFFFFF', '#2F6B45'),
    dark: P('#121917', '#18231F', '#172020', '#1E2927', '#2F3E3B', '#E3ECEA', '#98ABA7', '#7CC7BC', '#2F5752', '#0F1A18', '#9DD1AE'),
  },
};

// ---- colour maths (WCAG 2.x relative luminance) ----
const hex = (h) => { const s = h.replace('#', ''); return [0, 2, 4].map((i) => parseInt(s.slice(i, i + 2), 16) / 255); };
const lin = (c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
export function luminance(h) { const [r, g, b] = hex(h).map(lin); return 0.2126 * r + 0.7152 * g + 0.0722 * b; }
export function contrast(a, b) { const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); }
const best = (bg) => (contrast(bg, '#FFFFFF') >= contrast(bg, '#111111') ? '#FFFFFF' : '#111111');

export const MODES = ['light', 'dark'];

/** Every CSS variable of a project's theme in one mode. `accent` overrides the preset's and picks its own text colour. */
export function themeVars(theme = {}, mode = 'light') {
  const preset = PRESETS[theme.preset] || PRESETS.sage;
  const m = MODES.includes(mode) ? mode : 'light';
  const vars = { ...STATUS[m], ...preset[m] };
  if (/^#[0-9a-fA-F]{6}$/.test(theme.accent || '')) {
    // The accent is for buttons and links: in dark mode a dark accent would vanish, so it is lightened there.
    const a = m === 'dark' && luminance(theme.accent) < 0.18 ? mix(theme.accent, '#FFFFFF', 0.45) : theme.accent;
    vars['--accent'] = a;
    vars['--on-accent'] = best(a);
    vars['--mark-bg'] = theme.accent;
  }
  vars['--on-mark'] = best(vars['--mark-bg']);
  if (theme.display) vars['--display'] = `${JSON.stringify(theme.display)}, var(--display-fallback)`;
  return vars;
}

function mix(a, b, t) {
  const [x, y] = [hex(a), hex(b)];
  return '#' + x.map((c, i) => Math.round((c + (y[i] - c) * t) * 255).toString(16).padStart(2, '0')).join('').toUpperCase();
}

/** `:root[data-theme=light]{…} :root[data-theme=dark]{…}` for the <style id="project-theme"> element. */
export function themeCss(theme) {
  return MODES.map((m) => `:root[data-theme="${m}"]{color-scheme:${m};${Object.entries(themeVars(theme, m)).map(([k, v]) => `${k}:${v}`).join(';')}}`).join('\n');
}

/** Square SVG icon with the project's mark, for the favicon (data: URL). */
export function markSvg(theme = {}, size = 64) {
  const v = themeVars(theme, 'light');
  const mark = String(theme.mark || '•').slice(0, 4).replace(/[<>&"]/g, '');
  const fs = [...mark].length > 1 ? size * 0.42 : size * 0.58;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}"><rect width="${size}" height="${size}" rx="${size * 0.22}" fill="${v['--mark-bg']}"/>` +
    `<text x="50%" y="54%" dominant-baseline="middle" text-anchor="middle" font-family="Karla,system-ui,sans-serif" font-weight="700" font-size="${fs}" fill="${v['--on-mark']}">${mark}</text></svg>`;
}
export const markDataUrl = (theme) => `data:image/svg+xml,${encodeURIComponent(markSvg(theme))}`;
