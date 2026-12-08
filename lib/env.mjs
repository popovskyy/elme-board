// .env files for the runner, the CLI and the scripts. Same rules everywhere: KEY=value per line, optional `export`,
// quotes around the value dropped, digits allowed in names, and a variable that is already set wins.
import { existsSync, readFileSync } from 'node:fs';

export function parseEnv(text) {
  const out = {};
  for (const line of String(text).split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let v = m[2];
    if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

/** Loads a file (path or file: URL) into process.env without overriding what is set. Missing file: nothing. */
export function loadEnv(file, env = process.env) {
  if (!existsSync(file)) return;
  for (const [k, v] of Object.entries(parseEnv(readFileSync(file, 'utf8')))) if (!(k in env)) env[k] = v;
}
