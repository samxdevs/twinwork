// Helpers for finding programs and editing the settings files they read.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { currentRun, DIR, UserError } from './store.js';

export const CLI = `${DIR}/runtime/cli.js`;

/** How an app starts our tool server. base is the project folder, or that app's variable for it. */
export const serverCommand = (name, base = '.') => ({ command: 'node', args: [path.posix.join(base, CLI), 'mcp', '--as', name] });
export const hookCommand = (name, base = '.') => `node "${path.posix.join(base, CLI)}" hook --as ${name}`;

/** The same server when we start the app ourselves: absolute, and it works even if node isn't on PATH. */
export function localServer(name, root) {
  const { args } = serverCommand(name, root);
  // Some apps start tool servers with an allowlist of environment variables.
  if (currentRun()) args.push('--run', currentRun());
  return { command: process.execPath, args };
}

export function onPath(...names) {
  const all = process.platform === 'win32' ? names.flatMap((n) => [`${n}.exe`, `${n}.cmd`]) : names;
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    // npm and npx put the project's own programs first. An AI could write one there.
    if (!path.isAbsolute(dir) || /[\\/]node_modules[\\/]\.bin[\\/]?$/.test(dir)) continue;
    for (const n of all) {
      const p = path.join(dir, n);
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

export const firstExisting = (...paths) => paths.find((p) => p && fs.existsSync(p)) ?? null;

/** Newest copy of a program that ships inside an editor extension. Many people have that and nothing on their PATH. */
export function inExtension(prefix, find) {
  const hits = [];
  for (const editor of ['.vscode', '.vscode-insiders', '.cursor', '.windsurf', '.antigravity']) {
    const dir = path.join(os.homedir(), editor, 'extensions');
    if (!fs.existsSync(dir)) continue;
    for (const n of fs.readdirSync(dir).filter((x) => x.startsWith(prefix))) {
      const p = find(path.join(dir, n));
      if (p && fs.existsSync(p)) hits.push({ p, at: fs.statSync(p).mtimeMs });
    }
  }
  return hits.sort((a, b) => b.at - a.at)[0]?.p ?? null;
}

/**
 * A reversible edit to a JSON settings file. add and remove take the parsed
 * content and return the new content. A file we'd leave empty is deleted.
 */
export function jsonFile(file, { add, remove }) {
  const parse = (text) => {
    if (!text?.trim()) return {};
    try {
      return JSON.parse(text);
    } catch (e) {
      throw new UserError(`${file} isn't valid JSON (${e.message}). Fix it and try again. Nothing was changed.`);
    }
  };
  // Keep the file's own indentation so the user's diff only shows our lines.
  const print = (data, text) => `${JSON.stringify(data, null, text?.match(/^([ \t]+)\S/m)?.[1] ?? 2)}\n`;
  return {
    path: file,
    add: (text) => print(add(parse(text)), text),
    remove(text) {
      const data = remove(parse(text));
      return Object.keys(data).length ? print(data, text) : null;
    },
  };
}
