// What belongs to the person rather than to a project: the AIs they added,
// with their keys. Never written into a project folder, readable only by them.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { allApps } from './apps/index.js';
import { HUMAN, UserError } from './store.js';

export function configDir() {
  if (process.env.TWINWORK_CONFIG) return process.env.TWINWORK_CONFIG;
  if (process.platform === 'win32') return path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'twinwork');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'twinwork');
}

function read(name) {
  const file = path.join(configDir(), name);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new UserError(`${file} can't be read. Fix it, or delete it to start over.`);
  }
}

function write(name, data) {
  fs.mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const file = path.join(configDir(), name);
  const tmp = `${file}.${process.pid}`;
  // Private from the first byte: setting the mode afterwards would leave a gap.
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** A random value created once and kept, so the browser extension stays connected between sessions. */
export function secret(name) {
  const all = read('secrets.json') ?? {};
  if (!all[name]) {
    all[name] = randomBytes(24).toString('base64url');
    write('secrets.json', all);
  }
  return all[name];
}

export const savedAIs = () => read('ais.json') ?? [];

const slug = (s) => String(s).toLowerCase().split('/').pop().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);

/** Add an AI: { provider, model, key?, baseUrl?, name? } or { command, name }. Returns what was saved. */
export async function saveAI({ name, provider, model, key, baseUrl, command }) {
  const saved = savedAIs();
  const apps = (await allApps()).map((a) => a.name);
  const taken = new Set([HUMAN, 'twinwork', ...apps, ...saved.map((a) => a.name)]);

  if (name) {
    if (!/^[a-z0-9_-]{1,32}$/.test(name)) throw new UserError('A name can have up to 32 small letters, digits, - and _.');
    if (taken.has(name)) throw new UserError(`"${name}" is already taken. Pick another name.`);
  } else {
    // The service's own name if it's free, otherwise the model's: two models from one service is common.
    const options = [slug(provider), `${slug(provider)}-api`, slug(model)].filter(Boolean);
    name = options.find((n) => !taken.has(n));
    for (let i = 2; !name; i++) if (!taken.has(`${options[0]}-${i}`)) name = `${options[0]}-${i}`;
  }

  const ai = command
    ? { name, kind: 'app', command }
    : { name, kind: 'api', provider, model, ...(key ? { key } : {}), ...(baseUrl ? { baseUrl } : {}) };
  write('ais.json', [...saved, ai]);
  return ai;
}

export function removeAI(name) {
  const saved = savedAIs();
  if (!saved.some((a) => a.name === name)) throw new UserError(`There is no added AI called "${name}".`);
  write('ais.json', saved.filter((a) => a.name !== name));
}
