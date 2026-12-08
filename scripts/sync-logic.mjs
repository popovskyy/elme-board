// lib/*.mjs are the one source of the status rules, projects and themes; the static board page loads copies.
import { copyFileSync } from 'node:fs';
for (const [from, to] of [['logic.mjs', 'logic.js'], ['projects.mjs', 'projects.js'], ['themes.mjs', 'themes.js'], ['plane.mjs', 'plane.js']]) {
  copyFileSync(new URL(`../lib/${from}`, import.meta.url), new URL(`../public/board/${to}`, import.meta.url));
}
