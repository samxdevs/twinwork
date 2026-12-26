// What an AI that works through us may touch. The rules about paths are here
// too, because the file tools and the sandbox have to agree on them: a file
// that read_file refuses must not be one `cat` away.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configDir } from './config.js';

// Programs run what these contain, some of them just because a folder is opened.
const PROTECTED = [
  '.git', '.twinwork', '.claude', '.codex', '.gemini', '.qwen', '.cursor', '.vscode', '.github', '.opencode', '.husky',
  '.mcp.json', 'opencode.json',
];
const SECRET = [
  '.env', '.env.*', '.envrc', '*.pem', '*.key', '*.p12', '*.pfx', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519',
  '.npmrc', '.netrc', '.pypirc', '.git-credentials',
];
const NOT_SECRET = ['.env.example', '.env.sample', '.env.template', 'cacert.pem'];

// Where programs and their libraries live in the home folder. Only these parts:
// next to them are .cargo/credentials.toml, .local/share/uv/credentials and so on.
const TOOLCHAINS = [
  '.nvm', '.config/nvm', '.volta', '.fnm', '.local/share/fnm', '.local/state/fnm_multishells', 'Library/Application Support/fnm',
  '.nodenv', '.npm-global', 'Library/pnpm', '.local/share/pnpm', '.bun', '.deno', '.asdf', '.local/share/mise', '.sdkman',
  '.cargo/bin', '.cargo/registry', '.cargo/git', '.cargo/config.toml', '.cargo/env', '.rustup', 'go/bin', 'go/pkg',
  '.pyenv', '.local/bin', '.local/lib', '.local/share/uv/python', '.local/share/uv/tools', 'Library/Python',
  'miniconda3', 'anaconda3', 'miniforge3', '.rbenv', '.rvm',
  '.config/git/ignore', '.config/git/attributes',
];

const ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TERM', 'TMPDIR', 'JAVA_HOME', 'NVM_DIR', 'VOLTA_HOME', 'PYENV_ROOT', 'RBENV_ROOT', 'RUSTUP_HOME', 'CARGO_HOME'];

const FOLD_CASE = process.platform === 'darwin' || process.platform === 'win32';

// Mac file systems treat more than upper and lower case as equal: ".huſky" opens
// .husky. Some also ignore invisible characters.
const foldName = (s) => s.normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '').toUpperCase().toLowerCase();

const quote = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const LOOKALIKES = { k: '\u212A', s: '\u017F' };
/** A name with * in it, as the source of a regular expression. */
const pattern = (glob, letter = (c) => c) =>
  [...glob].map((c) => (c === '*' ? '[^/]*' : /[a-z]/.test(c) ? letter(c) : quote(c))).join('');
const anyCase = (c) => (LOOKALIKES[c] ? `([${c}${c.toUpperCase()}]|${LOOKALIKES[c]})` : `[${c}${c.toUpperCase()}]`);

const matcher = (globs) => {
  const re = new RegExp(`^(?:${globs.map((g) => pattern(g)).join('|')})$`, 'su');
  return (name) => re.test(foldName(name));
};
const isProtectedName = matcher(PROTECTED);
const secretName = matcher(SECRET);
const notSecretName = matcher(NOT_SECRET);

/** rel is a real path relative to the project, with forward slashes. */
export const isProtected = (rel) => rel.split('/').some(isProtectedName);
export const isSecret = (rel) => {
  const name = rel.split('/').pop();
  return secretName(name) && !notSecretName(name);
};

const foldPath = (p) => (FOLD_CASE ? p.normalize('NFC').toLowerCase() : p);
export function contains(folder, p) {
  const [a, b] = [foldPath(folder), foldPath(p)];
  return a === b || b.startsWith(a.endsWith(path.sep) ? a : a + path.sep);
}

/** The path as the system sees it: links followed and names as they are on disk, even if the end doesn't exist yet. */
export function real(p) {
  const tail = [];
  for (let cur = path.resolve(p); ; cur = path.dirname(cur)) {
    try {
      return path.join(fs.realpathSync.native(cur), ...tail);
    } catch {
      if (cur === path.dirname(cur)) return path.resolve(p);
      tail.unshift(path.basename(cur));
    }
  }
}

/** Protected folders that are links to another folder in the project: what they lead to is just as protected. */
export const linkedFolders = (root) =>
  PROTECTED.map((n) => path.join(root, n)).filter((p) => real(p) !== p && contains(root, real(p)) && real(p) !== root).map(real).filter((p) => !isProtected(path.relative(root, p).split(path.sep).join('/')));

/**
 * Finds a program that we run ourselves, outside the sandbox. PATH often
 * starts with the project's own node_modules/.bin (npx puts it there), and an
 * AI can put its own "git" in that.
 */
export function trusted(name, root) {
  const off = [root, ...temps()];
  const names = process.platform === 'win32' ? [`${name}.exe`] : [name];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    for (const n of names) {
      const p = path.join(dir, n);
      if (fs.existsSync(p) && !off.some((o) => contains(o, real(p)) || contains(o, real(dir)))) return p;
    }
  }
  return null;
}

const temps = () => [...new Set(['/tmp', '/var/tmp', os.tmpdir()].map(real))];
const homes = () => [...new Set([os.homedir(), os.userInfo().homedir].map(real))];

/** What may be used where. The last one that contains a path counts, so they go from the outermost folder to the innermost. */
function layers(root) {
  const others = process.platform === 'darwin' ? ['/Users', '/Volumes'] : ['/home', '/root', '/mnt', '/media', '/run'];
  const tools = homes().flatMap((h) => TOOLCHAINS.map((t) => path.join(h, t))).filter((p) => fs.existsSync(p));
  return [
    ...temps().map((p) => ({ path: p, use: 'write' })),
    ...[...others, ...homes()].map((p) => ({ path: p, use: 'none' })),
    ...tools.flatMap((p) => [...new Set([p, real(p)])].map((q) => ({ path: q, use: 'read' }))),
    { path: root, use: 'write' },
  ].sort((a, b) => a.path.length - b.path.length);
}

const SKIP = new Set(['node_modules', '.venv', 'venv']);
const MAX_SCAN = 50_000;

/** The protected and secret files that are in the project now. null if the project is too big to look through. */
function scan(root) {
  const found = { guarded: linkedFolders(root), secret: [] };
  let seen = 0;
  const queue = [''];
  for (const dir of queue) {
    let entries;
    try {
      entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true });
    } catch {
      continue; // gone, or not ours to read
    }
    seen += entries.length;
    if (seen > MAX_SCAN) return { ...found, partial: true };
    for (const e of entries) {
      const rel = path.posix.join(dir, e.name);
      if (isProtectedName(e.name)) found.guarded.push(path.join(root, rel));
      else if (e.isDirectory()) SKIP.has(e.name) || queue.push(rel);
      else if (isSecret(rel)) found.secret.push(path.join(root, rel));
    }
  }
  return found;
}

function environment(allowed) {
  const env = Object.fromEntries(ENV.filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  // Some programs stop looking at the first folder they aren't let into.
  const usable = (dir) => path.isAbsolute(dir) && allowed.findLast((l) => contains(l.path, real(dir)))?.use !== 'none';
  env.PATH = [...new Set((env.PATH ?? '/usr/bin:/bin').split(path.delimiter))].filter(usable).join(path.delimiter);
  // The user's own git settings hold their name and email, and sometimes a
  // token. git also gives up if it isn't allowed to read them.
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  // npm would complain about every log file it can't write to the home folder.
  env.npm_config_logs_max = '0';
  env.npm_config_update_notifier = 'false';
  return env;
}

function ancestors(p) {
  const out = [];
  for (let cur = path.dirname(p); ; cur = path.dirname(cur)) {
    out.push(cur);
    if (cur === path.dirname(cur)) return out;
  }
}

/** The rules for macOS. In this language the last rule that matches counts. */
function profile({ root, allowed, config, found }) {
  const str = (s) => `"${s.replace(/[\\"]/g, '\\$&')}"`;
  const folders = (paths) => paths.map((p) => `(subpath ${str(p)})`).join(' ');
  const exactly = (paths) => [...new Set(paths)].map((p) => `(literal ${str(p)})`).join(' ');
  const named = (globs, end) => `(regex ${str(`^${quote(root)}/(.*/)?(${globs.map((g) => pattern(g, anyCase)).join('|')})${end}`)})`;
  const holding = (paths) => exactly(paths.flatMap(ancestors));

  return [
    '(version 1)',
    // Everything not named here is refused: the network with localhost and
    // sockets, the keychain, the clipboard, and asking other apps or the
    // system to start something outside the sandbox.
    '(deny default)',
    '(allow process-exec*) (allow process-fork) (allow signal (target same-sandbox)) (allow process-info* (target same-sandbox))',
    '(allow sysctl-read) (allow ipc-posix-sem) (allow file-map-executable)',
    '(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo"))', // user names, for ls and npm
    '(allow file-read*)',
    // Reading a terminal would mean reading what the user types.
    '(deny file-read* (subpath "/dev"))',
    '(allow file-read* (literal "/dev") (literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom") (subpath "/dev/fd") (literal "/dev/stdin") (literal "/dev/stdout") (literal "/dev/stderr"))',
    '(allow file-write-data file-ioctl (literal "/dev/null") (literal "/dev/zero") (subpath "/dev/fd") (literal "/dev/stdout") (literal "/dev/stderr"))',
    ...allowed.map(({ path: p, use }) => (use === 'none' ? `(deny file-read* file-write* (subpath ${str(p)}))` : `(allow file-read* ${use === 'write' ? 'file-write* file-link ' : ''}(subpath ${str(p)}))`)),
    // Programs look at every folder on the way to a file. This shows them that it exists, not what is in it.
    `(allow file-read-metadata ${holding(allowed.filter((l) => l.use !== 'none').map((l) => l.path))})`,
    // A secret can be created, but not read, changed or moved to another name.
    // Programs don't even see that it exists: many skip a missing .env but crash on one they can't open.
    `(deny file-read* file-write-data file-write-unlink file-link ${named(SECRET, '$')})`,
    `(allow file-read* file-write* ${named(NOT_SECRET, '$')})`,
    `(deny file-write* file-link ${named(PROTECTED, '(/|$)')} ${folders(found.guarded)})`,
    // Moving a whole folder to a temp folder would take what is in it out of reach of the rules above.
    ...(found.guarded.length + found.secret.length ? [`(deny file-write-unlink ${holding([...found.guarded, ...found.secret])})`] : []),
    `(deny file-read* file-write* file-link ${folders(config)})`,
    `(deny file-write-unlink ${holding(config)})`,
  ].join('\n');
}

/** Linux. Exported because it can only be tried out where bwrap is installed. */
export function bwrapArgs(command, { root, allowed = layers(root), config = [real(configDir())], found = scan(root), shell = '/bin/sh' }) {
  const args = ['--unshare-all', '--die-with-parent', '--new-session', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc'];
  const leftovers = [];
  for (const { path: p, use } of allowed) {
    if (p === root) args.push('--bind', p, p);
    else if (use === 'read') args.push('--ro-bind-try', p, p);
    // Temp folders are empty and private. The real ones hold the sockets of
    // tmux and others, and having no network doesn't stop anyone using those.
    else if (fs.existsSync(p)) args.push('--tmpfs', p);
  }
  args.push('--ro-bind-try', '/run/current-system', '/run/current-system'); // where NixOS keeps its programs
  for (const p of found.guarded) args.push('--ro-bind-try', p, p);
  for (const p of found.secret) args.push('--ro-bind', '/dev/null', p);
  // There is no way to forbid a name, so occupy it. bwrap leaves the empty
  // folder or file behind, and whoever runs this has to clear that up.
  for (const p of PROTECTED.map((n) => path.join(root, n)).filter((x) => !fs.lstatSync(x, { throwIfNoEntry: false }))) {
    leftovers.push(p);
    if (p.endsWith('.json')) args.push('--ro-bind', '/dev/null', p);
    else args.push('--tmpfs', p, '--remount-ro', p);
  }
  for (const p of config) if (fs.existsSync(p)) args.push('--tmpfs', p);
  args.push('--chdir', root, '--', shell, '-c', command);
  return { args, leftovers };
}

// Being installed isn't enough: some Linux systems forbid bwrap, and macOS
// can't always start one sandbox inside another.
const tried = new Map();
function works(bin, args) {
  if (!tried.has(bin)) tried.set(bin, spawnSync(bin, args, { stdio: 'ignore', timeout: 5_000 }).status === 0);
  return tried.get(bin);
}

export const shell = () => (fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh');

/** The same few variables without the sandbox: API keys live in the others. */
export const plainEnvironment = () => environment([]);

/**
 * How to run a shell command so that it can only change the project and temp
 * folders. null if this system has no way to do that. leftovers: empty files
 * and folders to remove afterwards.
 */
export function sandboxed(command, { root }) {
  root = real(root);
  if (process.platform === 'darwin') {
    const bin = '/usr/bin/sandbox-exec';
    if (!works(bin, ['-p', '(version 1)(allow default)', '/usr/bin/true'])) return null;
    const allowed = layers(root);
    const rules = profile({ root, allowed, config: [real(configDir())], found: scan(root) });
    return { bin, args: ['-p', rules, shell(), '-c', command], env: environment(allowed), leftovers: [] };
  }
  if (process.platform === 'linux') {
    const bin = trusted('bwrap', root);
    if (!bin || !works(bin, ['--unshare-all', '--ro-bind', '/', '/', 'true'])) return null;
    const found = scan(root);
    if (found.partial) return null; // what we didn't find would be unprotected
    const allowed = layers(root);
    return { bin, ...bwrapArgs(command, { root, allowed, found, shell: shell() }), env: { ...environment(allowed), TMPDIR: '/tmp' } };
  }
  return null;
}
