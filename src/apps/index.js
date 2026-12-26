// Every AI app twinwork knows. One file per app (or list of apps), so adding
// an AI means adding a file here.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const HERE = new URL('.', import.meta.url);

const load = async (file) => [(await import(new URL(file, HERE))).default].flat().filter(Boolean);

export async function allApps() {
  const files = fs.readdirSync(fileURLToPath(HERE)).filter((f) => f.endsWith('.js') && f !== 'index.js');
  return (await Promise.all(files.sort().map(load))).flat();
}

/** Hooks run on every action, so load only the one file when there is one. */
export async function appNamed(name) {
  const own = fs.existsSync(new URL(`${name}.js`, HERE)) ? await load(`${name}.js`) : [];
  return (own.length ? own : await allApps()).find((a) => a.name === name) ?? null;
}
