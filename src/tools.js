// Files and commands for an AI that has no tools of its own. What it asks for
// can come from anything it has read, so nothing in the arguments is trusted.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { configDir } from './config.js';
import { inbox } from './format.js';
import { callTool, TOOLS } from './mcp.js';
import { contains, isProtected, isSecret, linkedFolders, plainEnvironment, real, sandboxed, shell, trusted } from './sandbox.js';
import { UserError } from './store.js';

const run = promisify(execFile);

const MAX_FILE = 10 * 1024 * 1024;
const MAX_CHARS = 40_000; // in one result
const MAX_LINES = 2_000;
const MAX_LINE = 2_000;
const MAX_LISTED = 500;
const MAX_WALK = 20_000;
const MAX_MATCHES = 100;
const SEARCH_MS = 5_000;
const KEEP_OUTPUT = 15_000; // of the start and of the end
const DEFAULT_TIMEOUT_S = 120;
const MAX_TIMEOUT_S = 600;

const SKIP = new Set(['.git', '.twinwork', 'node_modules', 'dist', 'build', 'out', 'target', 'coverage', '.next', '.nuxt', '.svelte-kit', '.turbo', '.cache', '.parcel-cache', '__pycache__', '.venv', 'venv', '.tox', '.pytest_cache', '.mypy_cache', '.gradle', 'DerivedData', '.DS_Store']);

const str = (description) => ({ type: 'string', description });
const num = (description) => ({ type: 'number', description });
const spec = (name, description, properties, required = []) => ({ name, description, parameters: { type: 'object', properties, required, additionalProperties: false } });

const SPECS = [
  spec('list_files', 'List the files in the project or in one folder. Leaves out node_modules, build output and files git ignores, unless you ask for that folder.', {
    path: str('Folder, relative to the project. Leave out for the whole project.'),
  }),
  spec('read_file', 'Read a text file. Every line starts with its number and a tab, which are not part of the file.', {
    path: str('Relative to the project.'),
    start_line: num('First line to read. Default 1.'),
    end_line: num('Last line to read.'),
  }, ['path']),
  spec('write_file', 'Create a file or replace all of it. Creates missing folders. To change part of a file, use edit_file.', {
    path: str('Relative to the project.'),
    content: str('The complete new content.'),
  }, ['path', 'content']),
  spec('edit_file', 'Replace a piece of text in a file.', {
    path: str('Relative to the project.'),
    find: str('The exact text to replace, with its spaces and line breaks but without line numbers. It must appear only once, unless all is true.'),
    replace: str('What to put there.'),
    all: { type: 'boolean', description: 'Replace every place where it appears.' },
  }, ['path', 'find', 'replace']),
  spec('search_files', 'Search the project with a regular expression, line by line. Returns file:line: text.', {
    pattern: str('JavaScript regular expression. Upper and lower case count; start with (?i) to ignore that.'),
    path: str('File or folder to search. Leave out for the whole project.'),
  }, ['pattern']),
  spec('run_command', 'Run a shell command in the project folder, for tests, builds and git. It has no network or localhost, can only change files in the project and temp folders, and can\'t read secrets such as .env. Everything it started is stopped when it ends.', {
    command: str('The command.'),
    timeout_seconds: num(`Default ${DEFAULT_TIMEOUT_S}, at most ${MAX_TIMEOUT_S}.`),
  }, ['command']),
];

const OFF = 'Error: twinwork is switched off for you right now, so nothing was done. The user can switch it back on.';
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// --- arguments ---------------------------------------------------------------

/** Websites write every argument as text, and API models sometimes do too. */
function coerce(value, { type }) {
  if (typeof value !== 'string' || type === 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return type === 'array' ? [value] : value;
  }
}

function checkArgs({ name, parameters: { properties, required } }, given) {
  if (given === null || typeof given !== 'object' || Array.isArray(given)) throw new UserError(`The arguments for ${name} have to be an object.`);
  const args = {};
  for (const [key, schema] of Object.entries(properties)) {
    const value = Object.hasOwn(given, key) ? coerce(given[key], schema) : undefined;
    if (value === undefined || value === null) {
      if (required.includes(key)) throw new UserError(`${name} needs "${key}".`);
      continue;
    }
    const type = Array.isArray(value) ? 'array' : typeof value;
    if (type !== schema.type) throw new UserError(`"${key}" has to be ${schema.type === 'array' ? 'a list' : `a ${schema.type}`}, not ${type === 'array' ? 'a list' : `a ${type}`}.`);
    args[key] = value;
  }
  return args;
}

// --- paths and files -----------------------------------------------------------

/** Where a path really leads. Throws unless that is in the project. */
function locate(root, asked) {
  if (asked.includes('\0')) throw new UserError('A path can\'t contain a zero byte.');
  if (/^~($|[\\/])/.test(asked)) throw new UserError('Paths are relative to the project folder. "~" doesn\'t work here.');
  const outside = new UserError(`${asked} is outside this project.`);
  const abs = path.resolve(root, asked);
  // Before touching the disk: on some systems just looking at a path contacts another computer.
  if (!contains(root, abs)) throw outside;
  // Windows ignores dots and spaces at the end and reads "x:y" as part of x, so ".git." is .git.
  if (process.platform === 'win32' && path.relative(root, abs).split(path.sep).some((n) => /[<>:"|?*]|[. ]$/.test(n))) {
    throw new UserError(`${asked} isn't a valid path on Windows.`);
  }
  for (let cur = abs; contains(root, cur) && cur !== root; cur = path.dirname(cur)) {
    // Writing through a link that leads nowhere would create a file wherever it points.
    if (fs.lstatSync(cur, { throwIfNoEntry: false })?.isSymbolicLink() && !fs.existsSync(cur)) {
      throw new UserError(`${asked} goes through a link that leads nowhere.`);
    }
  }
  const found = real(abs);
  if (!contains(root, found)) throw outside;
  if (contains(real(configDir()), found)) throw new UserError(`${asked} is where twinwork keeps its keys. It is off limits.`);
  return { abs: found, rel: path.relative(root, found).split(path.sep).join('/') };
}

// Refuses a link anywhere in the path, not only at the end. macOS only; not in Node's constants.
const O_NOFOLLOW_ANY = 0x20000000;
const { O_RDONLY, O_RDWR, O_CREAT, O_EXCL, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;

/**
 * Opens a path that locate() returned. A command running at the same time can
 * swap a file or folder for a link after that check, so make sure we got what
 * was checked. Not blocking, because opening a pipe would wait forever.
 */
function open(abs, flags) {
  const fd = fs.openSync(abs, flags | O_NONBLOCK | (process.platform === 'darwin' ? O_NOFOLLOW_ANY : O_NOFOLLOW), 0o666);
  try {
    const got = process.platform === 'linux' ? fs.readlinkSync(`/proc/self/fd/${fd}`) : process.platform === 'win32' ? real(abs) : abs;
    if (got !== abs) throw new UserError('The file was moved while opening it. Try again.');
    if (!fs.fstatSync(fd).isFile()) throw new UserError('That isn\'t a normal file.');
    return fd;
  } catch (e) {
    fs.closeSync(fd);
    throw e;
  }
}

function withFile(abs, flags, fn) {
  const fd = open(abs, flags);
  try {
    return fn(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function overwrite(fd, text) {
  // The same file under another name can be outside the project; package managers do this.
  if (fs.fstatSync(fd).nlink > 1) throw new UserError('This file is shared with another place on this computer (a hard link), so changing it would change it there too. Delete it first, then write it.');
  fs.ftruncateSync(fd);
  const data = Buffer.from(text);
  for (let at = 0; at < data.length; ) at += fs.writeSync(fd, data, at, data.length - at, at);
}

/** null if it isn't text. */
function readBuffer(fd) {
  const { size } = fs.fstatSync(fd);
  if (size > MAX_FILE) throw new UserError(`That file is ${Math.round(size / 1024 / 1024)} MB, too big to open here. Use run_command to look at a part of it.`);
  const data = Buffer.alloc(size);
  let at = 0;
  for (let n = -1; at < size && n; at += n) n = fs.readSync(fd, data, at, size - at, at);
  const text = data.subarray(0, at);
  return text.subarray(0, 8_000).includes(0) ? null : text;
}

const secretFile = (rel) => new UserError(`${rel} usually holds secrets, and everything you read is sent to the company that runs you. Ask the user about what you need from it.`);

function readable(root, asked) {
  const file = locate(root, asked);
  if (isSecret(file.rel)) throw secretFile(file.rel);
  if (fs.statSync(file.abs, { throwIfNoEntry: false })?.isDirectory()) throw new UserError(`${file.rel || 'That'} is a folder. Use list_files.`);
  return file;
}

function writable(store, me, root, asked) {
  const file = locate(root, asked);
  if (!file.rel) throw new UserError('That is the project folder itself. Give the path of a file.');
  if (isProtected(file.rel) || linkedFolders(root).some((p) => contains(p, file.abs))) {
    throw new UserError(`${file.rel} can't be changed from here, because programs run what is in it. Ask the user to do it.`);
  }
  // Relative, so that it still works if the store spells the project's path differently.
  const clash = store.claimForEdit(me, [file.rel], store.root);
  if (clash) throw new UserError(`${clash} Use send_message to sort it out, or work on something else until it's free.`);
  return file;
}

// --- list ----------------------------------------------------------------------

/** What git knows about, or null if this isn't a git repo. */
async function gitFiles(root, rel, signal) {
  let top = root;
  while (!fs.existsSync(path.join(top, '.git'))) {
    if (top === path.dirname(top)) return null;
    top = path.dirname(top);
  }
  const git = trusted('git', root);
  if (!git) return null;
  // This runs outside the sandbox, and a repo's settings can name programs to
  // start. Point git at the real one, or it could pick up a folder that an AI
  // made to look like a repo, and turn off the setting that ls-files acts on.
  const args = ['--git-dir', path.join(top, '.git'), '--work-tree', top, '-c', 'core.fsmonitor=false', 'ls-files', '-coz', '--exclude-standard', '--', rel || '.'];
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  try {
    const { stdout } = await run(git, args, { cwd: root, env: { ...env, GIT_LITERAL_PATHSPECS: '1' }, maxBuffer: 100 * 1024 * 1024, timeout: 10_000, signal });
    return [...new Set(stdout.split('\0').filter(Boolean))];
  } catch {
    return null; // a broken repo is no reason not to show files
  }
}

async function walk(root, from) {
  const files = [];
  const queue = [from];
  for (const dir of queue) {
    let entries;
    try {
      entries = await fs.promises.readdir(path.join(root, dir), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (SKIP.has(e.name)) continue;
      if (e.isDirectory()) queue.push(path.posix.join(dir, e.name));
      else files.push(path.posix.join(dir, e.name));
    }
    if (files.length > MAX_WALK || queue.length > MAX_WALK) return { files, partial: true };
  }
  return { files, partial: false };
}

/** Every file worth looking at in a folder, relative to the project. */
async function filesIn(root, rel, signal) {
  const below = (f) => (rel ? f.slice(rel.length + 1) : f);
  const config = real(configDir());
  const wanted = (f) => !below(f).split('/').some((n) => SKIP.has(n)) && !contains(config, path.join(root, f));
  let files = (await gitFiles(root, rel, signal))?.filter(wanted);
  let partial = false;
  // Nothing is also what git says about a folder it ignores, and the AI asked for this one.
  if (!files?.length) ({ files, partial } = await walk(root, rel));
  return { files: files.filter(wanted).sort(), partial };
}

async function listFiles({ root, signal }, { path: asked = '.' }) {
  const { abs, rel } = locate(root, asked);
  const stat = fs.statSync(abs, { throwIfNoEntry: false });
  if (!stat) throw new UserError(`There is no folder ${asked}.`);
  if (!stat.isDirectory()) return `${rel} is a file (${stat.size} bytes).`;
  let { files, partial } = await filesIn(root, rel, signal);
  const total = files.length;
  if (!total) return 'No files here.';
  let note = '';
  if (total > MAX_LISTED) {
    // An overview is more use than the first few hundred names of the alphabet.
    const folders = new Map();
    for (const f of files) {
      const [first, ...rest] = f.slice(rel ? rel.length + 1 : 0).split('/');
      const key = path.posix.join(rel, first);
      folders.set(key, (folders.get(key) ?? 0) + (rest.length ? 1 : 0));
    }
    files = [...folders].map(([name, n]) => (n ? `${name}/ (${plural(n, 'file')})` : name));
    note = `\n\n[Shortened: ${partial ? 'more than ' : ''}${total} files. List one of the folders to see what is in it.]`;
    if (files.length > MAX_LISTED) note = `\n\n[Cut: ${files.length - MAX_LISTED} more entries. Use search_files or run_command to find what you need.]`;
  } else {
    files = files.filter((f) => fs.lstatSync(path.join(root, f), { throwIfNoEntry: false })); // git also lists deleted files
  }
  return files.slice(0, MAX_LISTED).join('\n') + note;
}

// --- read and write --------------------------------------------------------------

function readFile({ root }, { path: asked, start_line: start = 1, end_line: end = Infinity }) {
  const { abs, rel } = readable(root, asked);
  const data = withFile(abs, O_RDONLY, readBuffer);
  if (!data) return `${rel} is not a text file, so it can't be shown.`;
  if (!data.length) return `${rel} is empty.`;
  const lines = data.toString().split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const first = Math.max(1, Math.floor(start) || 1);
  if (first > lines.length) throw new UserError(`${rel} has only ${plural(lines.length, 'line')}.`);
  if (end < first) throw new UserError('end_line is before start_line.');

  const out = [];
  let size = 0;
  for (let n = first; n <= Math.min(end, lines.length) && out.length < MAX_LINES; n++) {
    const line = lines[n - 1];
    const text = `${n}\t${line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)} [line cut: ${line.length} characters]` : line}`;
    size += text.length + 1;
    if (size > MAX_CHARS && out.length) break;
    out.push(text);
  }
  const last = first + out.length - 1;
  if (last < lines.length) out.push('', `[Lines ${first} to ${last} of ${lines.length}. To read on, use start_line ${last + 1}.]`);
  return out.join('\n');
}

function writeFile({ store, me, root }, { path: asked, content }) {
  const { abs, rel } = writable(store, me, root, asked);
  const stat = fs.statSync(abs, { throwIfNoEntry: false });
  if (stat?.isDirectory()) throw new UserError(`${rel} is a folder.`);
  // It can't see what it would be throwing away, and that is rarely in git.
  if (stat && isSecret(rel)) throw new UserError(`${rel} already exists and usually holds secrets, so it can't be replaced from here. Ask the user to do it.`);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  withFile(abs, O_RDWR | O_CREAT | (stat ? 0 : O_EXCL), (fd) => overwrite(fd, content));
  return `${stat ? 'Replaced' : 'Created'} ${rel} (${plural(content.split('\n').length - (content.endsWith('\n') ? 1 : 0), 'line')}).`;
}

const lineAt = (text, index) => text.slice(0, index).split('\n').length;

/** Why find isn't in the text, as far as we can tell. */
function whyNot(text, find) {
  const bare = find.replace(/^\s*\d+\t/gm, '');
  if (bare !== find && text.includes(bare)) return 'It is there without the line numbers. Leave those out of "find".';
  const lines = text.split('\n');
  const squash = (s) => s.replace(/\s+/g, ' ').trim();
  const wanted = find.split('\n').map(squash);
  while (wanted.length && !wanted[0]) wanted.shift();
  while (wanted.length && !wanted.at(-1)) wanted.pop();
  if (!wanted.length) return 'Read the file and copy the text exactly.';
  const flat = lines.map(squash);
  const show = (at) => lines.slice(at, at + Math.min(wanted.length, 30)).join('\n').slice(0, 3_000);
  let at = flat.findIndex((_, i) => wanted.every((w, j) => flat[i + j] === w));
  if (at >= 0) return `Only the spaces or tabs are different. Line ${at + 1} onwards is exactly:\n${show(at)}`;
  at = wanted.length > 1 ? flat.indexOf(wanted[0]) : -1;
  if (at >= 0) return `Its first line is at line ${at + 1}, but what follows is different:\n${show(at)}`;
  return 'The file may have changed. Read it again and copy the text exactly.';
}

function editFile({ store, me, root }, { path: asked, find, replace, all = false }) {
  if (!find) throw new UserError('"find" is empty. To create a file or replace all of it, use write_file.');
  if (find === replace) throw new UserError('"find" and "replace" are the same, so nothing would change.');
  // Answers about what is in a file are a way of reading it, so secrets are out here too.
  readable(root, asked);
  const { abs, rel } = writable(store, me, root, asked);
  return withFile(abs, O_RDWR, (fd) => {
    const data = readBuffer(fd);
    if (!data) throw new UserError(`${rel} is not a text file.`);
    const text = data.toString();
    if (!Buffer.from(text).equals(data)) throw new UserError(`${rel} isn't saved as UTF-8, so changing it here would damage it.`);
    let [from, to] = [find, replace];
    // The AI can't see that a file has Windows line endings, so don't make it guess.
    if (text.includes('\r\n') && !text.includes(from)) [from, to] = [from, to].map((s) => s.replace(/\r?\n/g, '\r\n'));

    const places = [];
    for (let i = text.indexOf(from); i >= 0; i = text.indexOf(from, i + from.length)) places.push(i);
    if (!places.length) throw new UserError(`"find" isn't in ${rel}. ${whyNot(text.replaceAll('\r\n', '\n'), find.replaceAll('\r\n', '\n'))}`);
    const at = places.slice(0, 10).map((i) => lineAt(text, i)).join(', ');
    if (places.length > 1 && !all) {
      throw new UserError(`"find" is in ${rel} ${places.length} times (line ${at}${places.length > 10 ? ' and more' : ''}). Add more of the text around the one you mean, or set all to true.`);
    }
    overwrite(fd, text.split(from).join(to));
    return `Changed ${rel} at line ${at}${places.length > 10 ? ' and more' : ''}.`;
  });
}

// --- search ----------------------------------------------------------------------

/** Runs in a worker, because a bad pattern can take hours and nothing else can interrupt it. */
function searchWorker({ root, files, source, flags }) {
  const re = new RegExp(source, flags);
  let count = 0;
  for (const rel of files) {
    let data;
    try {
      data = withFile(path.join(root, rel), O_RDONLY, readBuffer);
    } catch {
      continue; // gone, too big, or a link
    }
    if (!data) continue;
    for (const [i, line] of data.toString().split(/\r?\n/).entries()) {
      const at = line.search(re);
      if (at < 0) continue;
      const from = Math.max(0, at - 100);
      parentPort.postMessage(`${rel}:${i + 1}: ${from ? '...' : ''}${line.slice(from, from + 300).trim()}${line.length > from + 300 ? '...' : ''}`);
      if (++count > MAX_MATCHES) return;
    }
  }
}
if (!isMainThread && workerData?.twinworkSearch) searchWorker(workerData.twinworkSearch);

async function searchFiles({ root, signal }, { pattern, path: asked = '.' }) {
  const inline = /^\(\?([ims]+)\)/.exec(pattern);
  const source = inline ? pattern.slice(inline[0].length) : pattern;
  const flags = [...new Set(inline?.[1])].join('');
  try {
    new RegExp(source, flags);
  } catch (e) {
    throw new UserError(`${e.message}. To look for plain text, put a backslash before ( ) [ ] { } . * + ? ^ $ |`);
  }
  const { abs, rel } = locate(root, asked);
  const stat = fs.statSync(abs, { throwIfNoEntry: false });
  if (!stat) throw new UserError(`There is nothing at ${asked}.`);
  if (stat.isFile() && isSecret(rel)) throw secretFile(rel);
  const { files, partial } = stat.isDirectory() ? await filesIn(root, rel, signal) : { files: [rel], partial: false };

  const found = [];
  const slow = await new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { twinworkSearch: { root, files: files.filter((f) => !isSecret(f)), source, flags } },
      resourceLimits: { maxOldGenerationSizeMb: 512 },
    });
    const finish = (value) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      worker.terminate();
      resolve(value);
    };
    const stop = () => finish(false);
    const timer = setTimeout(() => finish(true), SEARCH_MS);
    signal?.addEventListener('abort', stop);
    if (signal?.aborted) stop();
    worker.on('message', (line) => found.push(line));
    worker.on('error', (e) => { finish(false); reject(e); });
    worker.on('exit', () => finish(false));
  });
  if (signal?.aborted) return 'Error: Stopped.';
  const notes = [];
  if (slow) notes.push(`[Stopped after ${SEARCH_MS / 1000} seconds, so there may be more. Use a simpler pattern or search a smaller folder.]`);
  if (partial) notes.push('[This folder has too many files to search them all. Search a smaller one.]');
  if (found.length > MAX_MATCHES) notes.push(`[Only the first ${MAX_MATCHES} matches. Make the pattern more specific or search a smaller folder.]`);
  return [...(found.length ? found.slice(0, MAX_MATCHES) : ['No matches.']), ...notes].join('\n');
}

// --- commands -------------------------------------------------------------------

/** Keeps the start and the end of the output: errors are at one or the other. */
function keeper() {
  let head = '';
  let tail = '';
  let total = 0;
  return {
    add(s) {
      total += s.length;
      const room = KEEP_OUTPUT - head.length;
      head += s.slice(0, room);
      if (s.length > room) tail = (tail + s.slice(Math.max(0, room))).slice(-KEEP_OUTPUT);
    },
    text() {
      const cut = total - head.length - tail.length;
      return cut ? `${head}\n[... ${cut} characters left out ...]\n${tail}` : head + tail;
    },
  };
}

/** Everything a process started, also what moved to a group of its own. */
async function descendants(pid) {
  const { stdout } = await run('/bin/ps', ['-axo', 'pid=,ppid=']).catch(() => ({ stdout: '' }));
  const pairs = stdout.trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number));
  const all = [pid];
  for (const p of all) all.push(...pairs.filter(([, parent]) => parent === p).map(([child]) => child));
  return all.slice(1);
}

async function killAll(child) {
  if (process.platform === 'win32') {
    await run('taskkill', ['/pid', String(child.pid), '/T', '/F']).catch(() => {});
    return;
  }
  const kill = (pid) => {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  };
  const others = await descendants(child.pid);
  kill(-child.pid);
  others.forEach(kill);
}

function execute({ bin, args, options = {} }, { cwd, env, seconds, signal }) {
  return new Promise((resolve) => {
    // A group of its own, so all of it can be stopped, and no terminal it could type into.
    const child = spawn(bin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true, ...options });
    const output = keeper();
    let why = null;
    const end = (reason) => () => {
      why ??= reason;
      killAll(child);
    };
    const abort = end('stopped');
    const timer = setTimeout(end('timeout'), seconds * 1000);
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({ why, output: output.text().trimEnd(), ...result });
    };
    for (const s of [child.stdout, child.stderr]) s?.setEncoding('utf8').on('data', output.add);
    child.on('error', (e) => finish({ error: e }));
    child.on('close', (code, sig) => finish({ code, sig }));
    child.on('exit', (code, sig) => {
      // Something left in the background would keep our end of the output open, and itself running.
      if (process.platform !== 'win32') {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // nothing left
        }
      }
      setTimeout(() => finish({ code, sig }), 1_000);
    });
    signal?.addEventListener('abort', abort);
    if (signal?.aborted) abort();
  });
}

async function runCommand({ store, me, root, ask, signal }, { command, timeout_seconds: asked = DEFAULT_TIMEOUT_S }) {
  if (!command.trim()) throw new UserError('The command is empty.');
  if (command.includes('\0')) throw new UserError('A command can\'t contain a zero byte.');
  const seconds = Math.min(Math.max(asked || DEFAULT_TIMEOUT_S, 1), MAX_TIMEOUT_S);
  let box = sandboxed(command, { root });
  if (!box) {
    // The person has to see all of what they are agreeing to.
    if (/[^\P{C}\n\t]/u.test(command)) throw new UserError('The command has invisible characters in it. Write it without them.');
    if (!(await ask({ from: me, title: 'wants to run a command', detail: command }))) {
      throw new UserError('The user didn\'t allow this command. Do it another way, or tell them what to run and why.');
    }
    if (signal?.aborted) return 'Error: Stopped.';
    if (!store.isOn(me)) return OFF;
    const env = plainEnvironment();
    box = process.platform === 'win32'
      ? { bin: command, args: [], options: { shell: true }, env: { ...env, SystemRoot: process.env.SystemRoot, PATHEXT: process.env.PATHEXT, TEMP: process.env.TEMP, TMP: process.env.TMP, USERPROFILE: process.env.USERPROFILE } }
      : { bin: shell(), args: ['-c', command], env };
  }
  const { why, output, code, sig, error } = await execute(box, { cwd: root, env: box.env, seconds, signal });
  for (const p of box.leftovers ?? []) {
    // Only if empty: anything with content isn't ours.
    try {
      const stat = fs.lstatSync(p);
      if (stat.isDirectory()) fs.rmdirSync(p);
      else if (!stat.size) fs.unlinkSync(p);
    } catch {
      // in use by another command, which will clear it up
    }
  }
  if (error) throw new UserError(`The command couldn't be started: ${error.message}`);
  if (why === 'stopped') return `Error: Stopped.\n${output}`;
  if (why === 'timeout') return `Error: Stopped after ${seconds} seconds because it was still running. Output until then:\n${output || '(none)'}`;
  return `${sig ? `Ended by ${sig}` : `Exit code ${code}`}\n${output || '(no output)'}`;
}

// --- together --------------------------------------------------------------------

const OWN = { list_files: listFiles, read_file: readFile, write_file: writeFile, edit_file: editFile, search_files: searchFiles, run_command: runCommand };

const REASONS = {
  ENOENT: 'there is no such file', EACCES: 'the system doesn\'t allow it', EPERM: 'the system doesn\'t allow it', ENOTDIR: 'part of the path is a file, not a folder',
  EEXIST: 'something is already there', ELOOP: 'the path goes through a link that just changed', ENOSPC: 'the disk is full', EROFS: 'the disk is read-only', ENAMETOOLONG: 'the name is too long', ENXIO: 'that isn\'t a normal file',
};

export function toolset(store, me, { ask = async () => false } = {}) {
  const root = real(store.root);
  const specs = [...TOOLS.map(({ name, description, inputSchema }) => ({ name, description, parameters: inputSchema })), ...SPECS];

  async function call(name, given = {}, { signal } = {}) {
    let text;
    try {
      const wanted = specs.find((s) => s.name === name);
      if (!wanted) throw new UserError(`There is no tool called "${name}". You have ${specs.map((s) => s.name).join(', ')}.`);
      const args = checkArgs(wanted, given);
      if (!Object.hasOwn(OWN, name)) return await callTool(store, me, name, args, signal);
      if (!store.isOn(me)) return OFF;
      store.touch(me);
      text = await OWN[name]({ store, me, root, ask, signal }, args);
    } catch (e) {
      if (!(e instanceof UserError) && !e.code) throw e; // a bug of ours, not something the AI can fix
      text = `Error: ${e instanceof UserError ? e.message : `${REASONS[e.code] ?? e.message} (${e.code})`}`;
    }
    // Nobody will read this result, so leave the messages for the next one.
    if (signal?.aborted || !store.isOn(me)) return text;
    const mail = store.take(me);
    return mail.length ? `${text}\n\n${inbox(mail)}` : text;
  }

  return { specs, call };
}
