// Shared state for one project: a single append-only log that every agent
// replays. One appended line per change means a crash can never leave two
// files disagreeing, and `twinwork watch` is just a tail of the same file.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// A window opened by the user can have the same AI name as a worker.
// Carry ownership through async tool calls, and across the app boundary.
const runs = new AsyncLocalStorage();
export const currentRun = () => runs.getStore() ?? process.env.TWINWORK_RUN;

export const DIR = '.twinwork';
export const HUMAN = 'human';
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = LOCK_STALE_MS + 1_000;
// Long enough to survive a slow build, short enough that a closed window
// doesn't hold files for the rest of the day.
const CLAIM_IDLE_MS = 30 * 60_000;
const MAX_TEXT = 4_000;
const FOLD_CASE = process.platform === 'darwin' || process.platform === 'win32';

export class UserError extends Error {}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function findRoot(start = process.cwd()) {
  if (process.env.TWINWORK_ROOT) return process.env.TWINWORK_ROOT;
  // The copy inside a project always belongs to that project, wherever the
  // agent happened to start it from.
  const runtime = path.dirname(fileURLToPath(import.meta.url));
  if (path.basename(runtime) === 'runtime' && path.basename(path.dirname(runtime)) === DIR) {
    return path.dirname(path.dirname(runtime));
  }
  for (let dir = path.resolve(start); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, DIR))) return dir;
    if (dir === path.dirname(dir)) return null;
  }
}

/** Resolve symlinks even when the last part of the path doesn't exist yet. */
function realish(p) {
  const tail = [];
  for (let cur = p; ; cur = path.dirname(cur)) {
    try {
      return path.join(fs.realpathSync(cur), ...tail);
    } catch {
      if (cur === path.dirname(cur)) return p;
      tail.unshift(path.basename(cur));
    }
  }
}

const fold = (p) => (FOLD_CASE ? p.toLowerCase() : p);

export function overlaps(a, b) {
  const x = fold(a);
  const y = fold(b);
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

const covers = (outer, inner) => fold(outer) === fold(inner) || fold(inner).startsWith(`${fold(outer)}/`);

export class Store {
  constructor(root) {
    this.root = realish(path.resolve(root));
    this.dir = path.join(this.root, DIR);
    this.log = path.join(this.dir, 'log.jsonl');
    this.lockDir = path.join(this.dir, 'lock');
    this.seenDir = path.join(this.dir, 'seen');
    this.teamFile = path.join(this.dir, 'team.json');
    fs.mkdirSync(this.seenDir, { recursive: true });
  }

  /** Project-relative path with forward slashes, or null if it's outside the project. */
  rel(p, cwd = this.root) {
    const r = path.relative(this.root, realish(path.resolve(cwd, p)));
    if (r === '..' || r.startsWith(`..${path.sep}`) || path.isAbsolute(r)) return null;
    return r.split(path.sep).join('/');
  }

  // --- log -----------------------------------------------------------------

  events() {
    let raw;
    try {
      raw = fs.readFileSync(this.log, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw e;
    }
    const out = [];
    for (const line of raw.split('\n')) {
      if (!line) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        // A write cut off by a crash. Every other line still stands.
      }
    }
    return out;
  }

  state() {
    const s = { runs: new Map(), messages: [], tasks: new Map(), notes: new Map(), claims: [], cursors: {}, wakes: {}, msgSeq: 0, taskSeq: 0 };
    for (const e of this.events()) {
      switch (e.t) {
        case 'workers':
          s.runs.set(e.run, e);
          break;
        case 'free': {
          const owned = (name) => e.names.includes(name);
          for (const task of s.tasks.values()) {
            if (task.run !== e.run || !owned(task.owner) || task.status === 'done') continue;
            if (task.status === 'doing') task.status = 'todo';
            task.owner = null;
          }
          s.claims = s.claims.filter((c) => c.run !== e.run || !owned(c.by));
          if (e.end) s.runs.delete(e.run);
          break;
        }
        case 'msg':
          s.messages.push(e);
          s.msgSeq = e.id;
          break;
        case 'read':
          s.cursors[e.by] = e.upto;
          break;
        case 'task':
          s.tasks.set(e.id, { run: e.run, id: e.id, title: e.title, files: e.files, owner: e.owner, status: 'todo', note: '' });
          s.taskSeq = e.id;
          break;
        case 'task_set': {
          const task = s.tasks.get(e.id);
          if (task) Object.assign(task, { run: e.run, status: e.status, owner: e.owner, note: e.note ?? task.note, at: e.at });
          break;
        }
        case 'claim':
          for (const p of e.paths) s.claims.push({ run: e.run, path: p, by: e.by, auto: !!e.auto, task: e.task ?? null, at: Date.parse(e.at) });
          break;
        case 'release':
          s.claims = s.claims.filter(
            (c) =>
              c.by !== e.by || c.run !== e.run ||
              (e.auto && !c.auto) ||
              (e.task != null && c.task !== e.task) ||
              (e.paths && !e.paths.some((p) => covers(p, c.path))),
          );
          break;
        case 'note':
          s.notes.set(e.key, { key: e.key, text: e.text, by: e.by });
          break;
        case 'wake':
          s.wakes[e.by] = (s.wakes[e.by] ?? 0) + 1;
          break;
        case 'prompt':
          s.wakes[e.by] = 0;
          break;
      }
    }
    s.claims = s.claims.filter((c) => Date.now() - Math.max(c.at, this.lastSeen(c.by)) < CLAIM_IDLE_MS);
    return s;
  }

  /** Run fn(state, append) with every other agent locked out. */
  tx(fn) {
    this.#lock();
    try {
      const state = this.state();
      const run = currentRun();
      return fn(state, (e) => {
        if (['claim', 'release', 'task', 'task_set'].includes(e.t)) {
          if (run && !state.runs.has(run)) throw new UserError('This run has ended.');
          e.run = run;
        }
        this.#append(e);
      });
    } finally {
      fs.rmSync(this.lockDir, { recursive: true, force: true });
    }
  }

  #append(e) {
    const fd = fs.openSync(this.log, 'a+');
    try {
      const { size } = fs.fstatSync(fd);
      const last = Buffer.alloc(1);
      if (size) fs.readSync(fd, last, 0, 1, size - 1);
      const torn = size > 0 && last[0] !== 0x0a;
      fs.writeSync(fd, `${torn ? '\n' : ''}${JSON.stringify({ at: new Date().toISOString(), ...e })}\n`);
    } finally {
      fs.closeSync(fd);
    }
  }

  #lock() {
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        fs.mkdirSync(this.lockDir);
        return;
      } catch (e) {
        if (e.code !== 'EEXIST' && e.code !== 'EPERM') throw e;
      }
      try {
        if (Date.now() - fs.statSync(this.lockDir).mtimeMs > LOCK_STALE_MS) {
          // Rename first: only one waiter can win it, so two can't both "clean up".
          const dead = `${this.lockDir}.${process.pid}.${Date.now()}`;
          fs.renameSync(this.lockDir, dead);
          fs.rmSync(dead, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue; // released while we looked
      }
      if (Date.now() > deadline) {
        throw new UserError(`twinwork is locked by another process. If this persists, delete ${this.lockDir}`);
      }
      sleep(5 + Math.random() * 20);
    }
  }

  recover() {
    if (!this.state().runs.size) return;
    this.tx((s, append) => {
      for (const { run, names, pid } of s.runs.values()) {
        if (!Number.isSafeInteger(pid) || pid <= 0) continue;
        try {
          process.kill(pid, 0);
        } catch (e) {
          if (e.code === 'ESRCH') append({ t: 'free', run, names, end: true });
        }
      }
    });
  }

  async withWorkers(names, work) {
    this.recover();
    const run = randomUUID();
    this.tx((_, append) => append({ t: 'workers', run, names, pid: process.pid }));
    try {
      return await runs.run(run, work);
    } finally {
      this.tx((_, append) => append({ t: 'free', run, names, end: true }));
    }
  }

  freeWorker(name) {
    const run = currentRun();
    if (run) this.tx((_, append) => append({ t: 'free', run, names: [name] }));
  }

  // --- presence ------------------------------------------------------------

  touch(agent) {
    fs.writeFileSync(path.join(this.seenDir, agent), '');
  }

  lastSeen(agent) {
    try {
      return fs.statSync(path.join(this.seenDir, agent)).mtimeMs;
    } catch {
      return 0;
    }
  }

  agents() {
    return fs.readdirSync(this.seenDir).filter((n) => !n.startsWith('.')).map((name) => ({ name, seen: this.lastSeen(name) }));
  }

  // --- switches ------------------------------------------------------------

  #team() {
    try {
      return { paused: false, off: [], ...JSON.parse(fs.readFileSync(this.teamFile, 'utf8')) };
    } catch {
      return { paused: false, off: [] };
    }
  }

  #saveTeam(team) {
    // Swap the file in one step: hooks read it all the time and must never see half of it.
    const tmp = `${this.teamFile}.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(team));
    fs.renameSync(tmp, this.teamFile);
  }

  paused() {
    return this.#team().paused;
  }

  setPaused(paused) {
    this.tx(() => this.#saveTeam({ ...this.#team(), paused: !!paused }));
  }

  /** The user's own switch for this AI, whether or not everything is paused. */
  isSwitchedOn(name) {
    return !this.#team().off.includes(name);
  }

  isOn(name) {
    const { paused, off } = this.#team();
    return !paused && !off.includes(name);
  }

  setOn(name, on) {
    this.tx(() => {
      const team = this.#team();
      const off = team.off.filter((n) => n !== name);
      this.#saveTeam({ ...team, off: on ? off : [...off, name] });
    });
  }

  // --- messages ------------------------------------------------------------

  /** quiet = worth knowing, not worth waking someone up for. */
  send(from, text, { to = null, quiet = false } = {}) {
    const body = String(text ?? '').trim();
    if (!body) throw new UserError('The message is empty.');
    if (body.length > MAX_TEXT) {
      throw new UserError(`That message is ${body.length} characters; the limit is ${MAX_TEXT}. Put the detail in a file and send its path.`);
    }
    return this.tx((s, append) => {
      const id = s.msgSeq + 1;
      append({ t: 'msg', id, from, to, quiet, text: body });
      return id;
    });
  }

  static unread(s, agent) {
    const after = s.cursors[agent] ?? 0;
    return s.messages.filter((m) => m.id > after && m.from !== agent && (!m.to || m.to === agent));
  }

  peek(agent) {
    return Store.unread(this.state(), agent);
  }

  /** Take unread messages. Whoever takes them first (tool or hook) is the only one to deliver them. */
  take(agent) {
    if (!this.peek(agent).length) return []; // skip the lock on the common path
    return this.tx((s, append) => {
      const msgs = Store.unread(s, agent);
      if (msgs.length) append({ t: 'read', by: agent, upto: msgs.at(-1).id });
      return msgs;
    });
  }

  /** At end of turn: take messages only if one needs attention and the wake budget allows. */
  takeToWake(agent, maxWakes) {
    return this.tx((s, append) => {
      const msgs = Store.unread(s, agent);
      if (!msgs.some((m) => !m.quiet) || (s.wakes[agent] ?? 0) >= maxWakes) return [];
      append({ t: 'read', by: agent, upto: msgs.at(-1).id });
      append({ t: 'wake', by: agent });
      return msgs;
    });
  }

  newPrompt(agent) {
    this.tx((_, append) => append({ t: 'prompt', by: agent }));
  }

  // --- tasks ---------------------------------------------------------------

  addTasks(by, tasks) {
    if (!Array.isArray(tasks) || !tasks.length) throw new UserError('Pass at least one task.');
    const clean = tasks.map((t) => {
      const title = String(t?.title ?? '').trim();
      if (!title) throw new UserError('Every task needs a title.');
      return { title, files: this.#paths(t.files ?? []), owner: t.owner || null };
    });
    return this.tx((s, append) => {
      let id = s.taskSeq;
      const added = clean.map((t) => ({ id: ++id, ...t }));
      for (const t of added) append({ t: 'task', by, ...t });
      const list = added.map((t) => `#${t.id} ${t.title}${t.owner ? ` (${t.owner})` : ''}`).join('; ');
      append({ t: 'msg', id: s.msgSeq + 1, from: by, to: null, quiet: true, text: `Added tasks: ${list}`.slice(0, MAX_TEXT) });
      return added;
    });
  }

  updateTask(by, id, status, note) {
    if (!['todo', 'doing', 'done', 'blocked'].includes(status)) {
      throw new UserError('status must be todo, doing, done or blocked.');
    }
    return this.tx((s, append) => {
      const task = s.tasks.get(Number(id));
      if (!task) throw new UserError(`There is no task #${id}. Call team_status to see the board.`);
      if (task.status === 'doing' && task.owner && (task.owner !== by || task.run !== currentRun())) {
        throw new UserError(`${task.owner} is already working on #${task.id}. Pick another task, or message them first.`);
      }
      if (status === 'doing') {
        const clash = this.#conflict(s, by, task.files);
        if (clash) throw new UserError(`Can't start #${task.id} yet: ${clash}`);
      }
      const owner = status === 'todo' ? null : by;
      append({ t: 'task_set', by, id: task.id, status, owner, ...(note ? { note: String(note) } : {}) });
      if (status === 'doing' && task.files.length) append({ t: 'claim', by, paths: task.files, task: task.id });
      if (status !== 'doing') append({ t: 'release', by, task: task.id });
      append({
        t: 'msg',
        id: s.msgSeq + 1,
        from: by,
        to: null,
        quiet: status !== 'blocked',
        text: `Task #${task.id} "${task.title}" is now ${status}.${note ? ` ${note}` : ''}`.slice(0, MAX_TEXT),
      });
      return { ...task, status, owner };
    });
  }

  // --- file claims ---------------------------------------------------------

  #paths(list) {
    if (!Array.isArray(list)) throw new UserError('Pass file paths as a list.');
    return list.map((p) => {
      const r = this.rel(String(p));
      if (r === null) throw new UserError(`${p} is outside this project.`);
      if (r === '') throw new UserError('Claim specific files or folders, not the whole project.');
      return r;
    });
  }

  #conflict(s, by, paths) {
    for (const p of paths) {
      const c = s.claims.find((x) => (x.by !== by || x.run !== currentRun()) && overlaps(x.path, p));
      if (c) return `${c.by} is working on ${c.path}${c.task ? ` for task #${c.task}` : ''}.`;
    }
    return null;
  }

  claim(by, paths) {
    const clean = this.#paths(paths);
    if (!clean.length) throw new UserError('Pass at least one path.');
    return this.tx((s, append) => {
      const clash = this.#conflict(s, by, clean);
      if (clash) throw new UserError(`${clash} Message them, or work on something else.`);
      append({ t: 'claim', by, paths: clean });
      return clean;
    });
  }

  /** Called before every edit. Returns why it can't go ahead, or null after claiming the files. */
  claimForEdit(by, files, cwd) {
    const paths = files.map((f) => this.rel(f, cwd)).filter(Boolean);
    if (!paths.length) return null;
    return this.tx((s, append) => {
      const clash = this.#conflict(s, by, paths);
      if (clash) return clash;
      const fresh = paths.filter((p) => !s.claims.some((c) => c.by === by && covers(c.path, p)));
      if (fresh.length) append({ t: 'claim', by, paths: fresh, auto: true });
      return null;
    });
  }

  // The app already made this edit. Warn both sides while the claim is
  // still visible, and reserve the other files in the same patch.
  edited(by, files) {
    const paths = new Set(files.map((f) => this.rel(f)).filter(Boolean));
    if (!paths.size) return;
    this.tx((s, append) => {
      let id = s.msgSeq;
      const fresh = [];
      for (const p of paths) {
        const owners = new Set(s.claims.filter((c) => overlaps(c.path, p) && (c.by !== by || c.run !== currentRun())).map((c) => c.by));
        for (const owner of owners) {
          const text = `${by} changed ${p} while ${owner} had it in use. Check the changes together before editing it again.`;
          for (const to of new Set([by, owner])) append({ t: 'msg', id: ++id, from: 'twinwork', to, quiet: false, text: text.slice(0, MAX_TEXT) });
        }
        if (!owners.size && !s.claims.some((c) => covers(c.path, p))) fresh.push(p);
      }
      if (fresh.length) append({ t: 'claim', by, paths: fresh, auto: true });
    });
  }

  release(by, paths) {
    const clean = paths?.length ? this.#paths(paths) : null;
    this.tx((_, append) => append({ t: 'release', by, paths: clean }));
    return clean;
  }

  releaseAuto(by) {
    if (!this.state().claims.some((c) => c.by === by && c.run === currentRun() && c.auto)) return;
    this.tx((_, append) => append({ t: 'release', by, auto: true }));
  }

  // --- notes ---------------------------------------------------------------

  note(by, key, text) {
    const k = String(key ?? '').trim();
    const body = String(text ?? '').trim();
    if (!k || !body) throw new UserError('A note needs a title and some text.');
    if (body.length > MAX_TEXT) throw new UserError(`Keep notes under ${MAX_TEXT} characters; put the rest in a file.`);
    this.tx((s, append) => {
      append({ t: 'note', by, key: k, text: body });
      append({ t: 'msg', id: s.msgSeq + 1, from: by, to: null, quiet: true, text: `Note "${k}": ${body}`.slice(0, MAX_TEXT) });
    });
  }
}
