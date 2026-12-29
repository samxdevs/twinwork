// Sets a project up. `prepare` is all `run` and the control panel need.
// `connect` also adds twinwork to the apps' own settings in this project, for
// people who use them in their own windows. Every edit is additive, and
// `disconnect` takes out exactly what was put in.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { allApps } from './apps/index.js';
import { DIR, Store, UserError } from './store.js';

const SRC = path.dirname(fileURLToPath(import.meta.url));

export const version = () => {
  const file = [path.join(SRC, 'package.json'), path.join(SRC, '..', 'package.json')].find((p) => fs.existsSync(p));
  return file ? JSON.parse(fs.readFileSync(file, 'utf8')).version : '0.0.0';
};

const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** Make `to` match `from`, writing only what differs: AIs may be running this very copy. */
function mirror(from, to) {
  fs.mkdirSync(to, { recursive: true });
  const names = new Set(fs.readdirSync(from).filter((n) => !n.startsWith('.')));
  for (const n of fs.readdirSync(to)) if (!names.has(n) && n !== 'package.json') fs.rmSync(path.join(to, n), { recursive: true, force: true });
  for (const n of names) {
    const [a, b] = [path.join(from, n), path.join(to, n)];
    if (fs.statSync(a).isDirectory()) mirror(a, b);
    else if (!fs.existsSync(b) || !fs.readFileSync(a).equals(fs.readFileSync(b))) fs.copyFileSync(a, b);
  }
}

export function prepare(dir) {
  const root = fs.realpathSync(dir);
  if (root === fs.realpathSync(os.homedir()) || root === path.parse(root).root) {
    throw new UserError(`Run this inside a project folder, not ${root}. Everyone on the team can change files in the folder you pick.`);
  }
  const runtime = path.join(root, DIR, 'runtime');
  if (fs.realpathSync(SRC) !== runtime) {
    mirror(SRC, runtime);
    write(path.join(runtime, 'package.json'), `${JSON.stringify({ type: 'module', version: version() })}\n`);
  }
  write(path.join(root, DIR, '.gitignore'), 'log.jsonl\nteam.json*\nseen/\nrun/\nlock*\n');
  const store = new Store(root);
  store.recover();
  return store;
}

const ours = (text) => text !== null && text.includes('twinwork');

/** names: apps to connect even if they weren't found here. */
export async function connect(store, names = []) {
  const file = (f) => path.join(store.root, f.path);
  // Apps found here, plus any a teammate already connected on their computer.
  const all = (await allApps()).filter((a) => a.files?.length);
  const unknown = names.find((n) => !all.some((a) => a.name === n));
  if (unknown) throw new UserError(`twinwork can't connect "${unknown}". It can connect: ${all.map((a) => a.name).join(', ')}.`);
  const apps = all.filter((a) => names.includes(a.name) || a.find() || a.inEditor?.() || a.files.every((f) => ours(read(file(f)))));
  // Work out every change before writing any, so one broken file means no changes at all.
  const next = new Map();
  for (const f of apps.flatMap((a) => a.files)) next.set(file(f), f.add(next.get(file(f)) ?? read(file(f))));
  for (const [p, text] of next) write(p, text);
  return {
    files: [...next.keys()].map((p) => path.relative(store.root, p)),
    after: apps.filter((a) => a.after).map((a) => ({ label: a.label, text: a.after })),
  };
}

export async function disconnect(root) {
  const next = new Map();
  for (const f of (await allApps()).flatMap((a) => a.files ?? [])) {
    const p = path.join(root, f.path);
    const text = next.has(p) ? next.get(p) : read(p);
    if (ours(text)) next.set(p, f.remove(text));
  }
  for (const [p, text] of next) {
    if (text !== null) {
      write(p, text);
      continue;
    }
    fs.rmSync(p, { force: true });
    for (let d = path.dirname(p); d !== root && !fs.readdirSync(d).length; d = path.dirname(d)) fs.rmdirSync(d);
  }
  fs.rmSync(path.join(root, DIR), { recursive: true, force: true });
}

/** The browser loads the extension from a folder that has to stay put, so give it one people can find. */
export function installExtension(from, home) {
  const to = path.join(home, 'twinwork-extension');
  if (fs.existsSync(to) && !ours(read(path.join(to, 'manifest.json')))) {
    throw new UserError(`${to} already exists and isn't the twinwork extension. Move it away and try again.`);
  }
  mirror(from, to);
  return to;
}
