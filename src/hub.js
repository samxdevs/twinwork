// The local server behind the control panel and the browser extension.
//
// It can start programs that edit files, and any website open in the user's
// browser can send it requests. So it can only be reached from this computer,
// only answers our own pages, and wants a token for everything that matters.
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { HUMAN, UserError } from './store.js';

const PARTS = {
  roster: './team.js',
  startRun: './run.js',
  WebTeam: './web.js',
  savedAIs: './config.js',
  saveAI: './config.js',
  removeAI: './config.js',
  secret: './config.js',
  PROVIDERS: './providers.js',
  listModels: './chat.js',
  connect: './init.js',
};

const EXTENSION_FILES = fileURLToPath(new URL('../extension/', import.meta.url));
const UI = fileURLToPath(new URL('./ui/', import.meta.url));
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};
const HEADERS = {
  'content-security-policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'cross-origin-resource-policy': 'same-origin',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
};

const PORTS_TO_TRY = 10;
const EXTENSION = /^(chrome|moz)-extension:\/\/[a-z0-9-]+$/;
// A website AI's answer can hold whole files, once in the text and again as code blocks.
const MAX_BODY = 4 * 1024 * 1024;
const MAX_TEXT = 20_000;
const MAX_MESSAGES = 300;

const SEEN_MS = 90_000;
const ACCOUNT_MS = 5 * 60_000; // how long to trust an app that says you're signed in
const LOOK_MS = 15_000; // how long to trust the last search for installed programs
const TICK_MS = 200;
const REFRESH_MS = 5_000;
const BEAT_MS = 15_000;
const STOP_MS = 6_000;
const MODELS_MS = 20_000;
// Chrome shuts an extension down when an answer takes more than 30 seconds.
const MAX_WAIT_S = 25;
const REPLY_MS = 10_000;

/** A request we turn down, and the status that says why. */
class Refused extends UserError {
  constructor(status, message, headers = {}) {
    super(message);
    Object.assign(this, { status, headers });
  }
}

const digest = (text) => createHash('sha256').update(text).digest();
// Comparing hashes takes just as long for a good guess as for a bad one.
const same = (a, b) => timingSafeEqual(digest(a), digest(b));

/** Wait for something, but no longer than this. */
const within = (ms, promise) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });

/** Whether changes can be undone. The project may be a folder inside a bigger repository. */
function inGit(dir) {
  if (fs.existsSync(path.join(dir, '.git'))) return true;
  return dir !== path.dirname(dir) && inGit(path.dirname(dir));
}

/** What the panel is made of. Made once, so that a request can only pick from this list and never name a path. */
function pages() {
  const list = new Map();
  for (const name of fs.readdirSync(UI)) {
    const type = TYPES[path.extname(name)];
    if (type) list.set(name === 'index.html' ? '/' : `/${name}`, { file: path.join(UI, name), type });
  }
  return list;
}

// --- checking what comes in ----------------------------------------------------

function str(from, key, { max = MAX_TEXT, optional = false } = {}) {
  const value = from[key] ?? '';
  if (typeof value !== 'string') throw new Refused(400, `"${key}" must be text.`);
  if (!optional && !value.trim()) throw new Refused(400, `"${key}" is missing.`);
  if (value.length > max) throw new Refused(400, `"${key}" is too long. The limit is ${max} characters.`);
  return value.trim();
}

function bool(from, key) {
  if (typeof from[key] !== 'boolean') throw new Refused(400, `"${key}" must be true or false.`);
  return from[key];
}

function webAddress(from, key) {
  const value = str(from, key, { max: 500, optional: true });
  if (!value) return undefined;
  let url = null;
  try {
    url = new URL(value);
  } catch {
    // answered below
  }
  if (!['http:', 'https:'].includes(url?.protocol) || url.username || url.password) {
    throw new Refused(400, 'That address doesn\'t look right. It starts with http:// or https://, for example http://localhost:1234/v1');
  }
  return url.href.replace(/\/+$/, '');
}

function apiKey(from) {
  const key = str(from, 'key', { max: 4000, optional: true });
  // Nothing else fits in a request to the service, and the error for trying would quote the key.
  if (!/^[\x21-\x7e]*$/.test(key)) throw new Refused(400, 'That key has spaces or unusual characters in it. Copy it again from the service\'s website.');
  return key || undefined;
}

async function readJson(req) {
  const raw = await new Promise((resolve, reject) => {
    let size = 0;
    let chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size <= MAX_BODY) return chunks.push(chunk);
      // Let the rest come in and drop it: answering early can cut the connection before our answer is read.
      chunks = [];
      if (size > 4 * MAX_BODY) req.destroy();
    });
    req.on('end', () => (size > MAX_BODY ? reject(new Refused(413, 'That is too much at once. The limit is 4 MB.')) : resolve(Buffer.concat(chunks))));
    req.on('error', reject);
  });
  const type = req.headers['content-type'];
  if (!raw.length && !type) return {};
  // A web page can post forms and plain text anywhere without asking, but not JSON.
  if (!/^application\/json *(;|$)/i.test(type ?? '')) throw new Refused(415, 'Send JSON, with the content type application/json.');
  let body = null;
  try {
    body = raw.length ? JSON.parse(raw) : {};
  } catch {
    // answered below
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Refused(400, 'That isn\'t a valid JSON object.');
  return body;
}

// --- the server ------------------------------------------------------------------

async function realInstallExtension() {
  if (!fs.existsSync(path.join(EXTENSION_FILES, 'manifest.json'))) throw new UserError('Run `twinwork extension` to get the browser extension.');
  return (await import('./init.js')).installExtension(EXTENSION_FILES, os.homedir());
}

async function load(deps) {
  const parts = { installExtension: realInstallExtension, ...deps };
  await Promise.all(Object.entries(PARTS).map(async ([name, file]) => {
    parts[name] ??= (await import(file))[name];
  }));
  return parts;
}

/** deps replaces any of PARTS, and installExtension, in tests. */
export async function startHub(store, { port: firstPort = 4747, deps = {} } = {}) {
  const { roster, startRun, WebTeam, savedAIs, saveAI, removeAI, secret, PROVIDERS, listModels, connect, installExtension } = await load(deps);
  const tokens = { panel: await secret('panel'), extension: await secret('extension') };
  const project = path.basename(store.root);
  const files = pages();
  let port = 0;
  let closed = null;

  // --- keys never leave ---

  const keys = new Set();
  // Local servers take any word as a key, such as "lm-studio". Blanking a word like that would garble real text.
  const remember = (key) => key?.length >= 10 && keys.add(key);
  async function saved() {
    const list = await savedAIs();
    for (const ai of list) remember(ai.key);
    return list;
  }
  await saved();
  for (const p of PROVIDERS) remember(process.env[p.envKey]);

  // A service's error can quote the key it was given, so everything on its way out goes through here.
  const hide = (text) => [...keys].reduce((t, key) => t.replaceAll(key, '[key]'), text);
  const json = (value) => JSON.stringify(value, (_, v) => (typeof v === 'string' ? hide(v) : v));
  const report = (e) => console.error(hide(inspect(e)));

  // --- questions for the person ---

  const questions = new Map();
  const asker = (work) => ({ from, title, detail, kind }, signal) =>
    new Promise((resolve) => {
      if (work.over || signal?.aborted) return resolve(false);
      const id = randomUUID();
      const cancel = () => answer((_, key) => key === id, false);
      signal?.addEventListener('abort', cancel, { once: true });
      questions.set(id, { from, title, detail, kind, work, resolve(allow) {
        signal?.removeEventListener('abort', cancel);
        resolve(allow);
      } });
    });
  function answer(which, allow) {
    for (const [id, q] of questions) {
      if (!which(q, id)) continue;
      questions.delete(id);
      q.resolve(allow);
    }
  }

  // --- the team ---

  const websites = { over: false };
  const web = new WebTeam(store, { ask: asker(websites) });

  // Searching for programs is slow, so one search serves everyone for a while.
  let look = null;
  let looks = 0;
  function installed() {
    if (!look || Date.now() - look.at > LOOK_MS) {
      const mine = { at: Date.now(), list: roster(store) };
      mine.list.catch(() => {
        if (look === mine) look = null;
      });
      look = mine;
    }
    return look.list;
  }
  function lookAgain() {
    look = null;
    looks += 1;
  }

  // --- signing in to the apps ---

  const accounts = new Map(); // name -> { state: 'checking' | 'in' | 'out' | 'unknown', plan, at, job }
  const signins = new Map(); // name -> { job, problem }

  /** Ask an app whether someone is signed in. Never in the way: the panel shows the answer when it comes. */
  function check(m) {
    const old = accounts.get(m.name);
    if (old?.job) return old.job;
    const mine = { state: old?.state ?? 'checking', plan: old?.plan ?? '', at: Date.now() };
    mine.job = m.account.check().then((now) => {
      // An app that can't tell keeps what a sign-in here told us.
      if (now.state !== 'unknown' || mine.state !== 'in') Object.assign(mine, now);
      Object.assign(mine, { at: Date.now(), job: null });
      looks += 1;
    });
    accounts.set(m.name, mine);
    return mine.job;
  }

  function beginSignIn(m) {
    if (closed) throw new Refused(503, 'twinwork is closing.');
    if (!m.found) throw new Refused(409, `Install ${m.label} first.`);
    if (!m.account) throw new Refused(409, `Open ${m.label} and sign in there. twinwork can't start that for this app.`);
    if (signins.get(m.name)?.job) return signins.get(m.name).run;
    const mine = { job: m.account.signIn(), problem: null };
    signins.set(m.name, mine);
    looks += 1;
    const done = mine.job.done.then(async (ok) => {
      await accounts.get(m.name)?.job; // that answer may be from before
      if (ok) accounts.set(m.name, { ...accounts.get(m.name), state: 'in', at: Date.now(), job: null });
      await check(m);
      const { state } = accounts.get(m.name);
      mine.job = null;
      if (!mine.cancelled && (!ok || state === 'out')) mine.problem = 'The sign-in wasn\'t finished. Try again.';
      if (!mine.problem) signins.delete(m.name);
      looks += 1;
      return ok && !mine.cancelled && state !== 'out';
    }).catch((error) => {
      mine.job = null;
      mine.problem = 'Sign-in failed. Try again.';
      report(error);
      return false;
    });
    mine.run = { done, stop() {
      mine.cancelled = true;
      mine.job?.stop();
    } };
    return mine.run;
  }

  async function team() {
    const ais = await installed();
    for (const m of ais) {
      const known = accounts.get(m.name);
      if (m.account && !signins.get(m.name)?.job && (!known || Date.now() - known.at > ACCOUNT_MS)) check(m);
    }
    const sites = web.members().map((m) => ({ ...m, kind: 'web', detail: 'In your browser', found: true }));
    return [...ais, ...sites].map((m) => ({ ...m, on: !!m.found && store.isSwitchedOn(m.name) }));
  }

  async function member(name) {
    const found = (await team()).find((m) => m.name === name);
    if (!found) throw new Refused(404, 'That AI isn\'t on the team any more.');
    return found;
  }

  // --- runs ---

  const NO_RUN = { active: false, goal: '', results: [], members: new Map() };
  let run = NO_RUN;

  async function start(goal, lead) {
    // They may have signed in outside twinwork since we last asked.
    await Promise.all((await team()).filter((m) => m.on && m.account && ['out', 'checking'].includes(accounts.get(m.name)?.state)).map(check));
    const everyone = await team();
    // Nothing below waits, so two requests at once can't both get through.
    if (closed) throw new Refused(503, 'twinwork is closing.');
    if (run.active) throw new Refused(409, 'The team is already working on something. Send them a message, or stop them first.');
    if (store.paused()) throw new Refused(409, 'The whole team is off. Turn it back on first.');
    const ais = everyone.filter((m) => m.on && m.kind !== 'web');
    if (!ais.length) {
      throw new Refused(409, everyone.some((m) => m.on)
        ? 'An AI on a website can help, but can\'t start the work. Turn on an app, or add an AI with an API key.'
        : 'No AI is on. Turn one on, or add one.');
    }
    const out = ais.filter((m) => accounts.get(m.name)?.state === 'out');
    if (out.length) throw new Refused(409, `Sign in to ${out.map((m) => m.label).join(' and ')} first, or switch ${out.length > 1 ? 'them' : 'it'} off.`);
    if (lead && !ais.some((m) => m.name === lead)) throw new Refused(400, 'The AI you picked to plan isn\'t on. Turn it on, or pick another one.');

    const mine = { active: true, over: false, goal, results: [] };
    const { members, done, stop } = startRun(store, goal, { ais, lead: lead || undefined, ask: asker(mine), signIn: beginSignIn, others: () => web.members() });
    Object.assign(mine, { members, stop });
    mine.ended = done
      .catch((e) => {
        if (!(e instanceof UserError)) report(e);
        stop();
        return [{ name: 'twinwork', ok: false, text: e instanceof UserError ? e.message : 'The run stopped because of a problem in twinwork. The terminal it runs in has the details.' }];
      })
      .then((results) => {
        Object.assign(mine, { active: false, over: true, results: results.map(({ name, ok, text }) => ({ name, ok, text })) });
        answer((q) => q.work === mine, false);
      });
    run = mine;
  }

  /** Stop everyone, and wait a moment for them to put things away. */
  async function stopRun() {
    const { active, ended } = run;
    if (active) {
      run.over = true;
      run.stop();
    }
    answer(() => true, false);
    if (active) await within(STOP_MS, ended);
  }

  // --- what the panel shows ---

  /** null for AIs without an account, and for apps that only let you sign in inside them. */
  function accountOf(m) {
    if (!m.account) return null;
    const { state = 'checking', plan = '' } = accounts.get(m.name) ?? {};
    const { job = null, problem = null } = signins.get(m.name) ?? {};
    return { state: job ? 'signing-in' : state, plan, url: job?.url() ?? null, problem };
  }

  async function snapshot() {
    const everyone = await team();
    const added = new Set((await saved()).map((ai) => ai.name));
    const s = store.state();
    const tasks = [...s.tasks.values()];
    const busy = new Set([...s.claims.map((c) => c.by), ...tasks.filter((t) => t.status === 'doing').map((t) => t.owner)]);
    const state = (m) => {
      if (m.kind === 'web') return m.state;
      const inRun = run.active && run.members.get(m.name);
      if (inRun) return inRun.state;
      if (Date.now() - store.lastSeen(m.name) > SEEN_MS) return 'away';
      return busy.has(m.name) ? 'working' : 'idle';
    };
    return {
      project: { name: project, path: store.root, git: inGit(store.root) },
      paused: store.paused(),
      team: everyone.map((m) => {
        const now = state(m);
        const problem = now === 'failed' ? (run.members.get(m.name)?.text ?? null) : null;
        const { name, label, kind, detail = '', on, found, install = null } = m;
        return { name, label, kind, detail, on, found, install, state: now, problem, saved: added.has(name), account: accountOf(m) };
      }),
      tasks: tasks.map(({ id, title, files: paths, owner, status, note }) => ({ id, title, files: paths, owner, status, note })),
      files: [...new Map(s.claims.map((c) => [`${c.by} ${c.path}`, { path: c.path, by: c.by }])).values()],
      notes: [...s.notes.values()].map((n) => ({ title: n.key, text: n.text, by: n.by })),
      messages: s.messages.slice(-MAX_MESSAGES).map(({ id, at, from, to, text, quiet }) => ({ id, at, from, to, text, quiet })),
      run: { active: run.active, goal: run.goal, results: run.results },
      questions: [...questions].map(([id, { from, title, detail = '', kind }]) => ({ id, from, title, detail, kind })),
    };
  }

  const stamp = (file) => {
    const s = fs.statSync(file, { throwIfNoEntry: false });
    return s && [s.ino, s.size, s.mtimeMs];
  };
  /** Cheap to work out, and different whenever the snapshot may be. */
  const signature = () => JSON.stringify([
    [store.log, store.teamFile, store.seenDir].map(stamp),
    run.active, run.goal, [...run.members].map(([name, m]) => [name, m.state]),
    web.members(), [...questions.keys()], looks, [...signins.values()].map((s) => s.job?.url()),
    Math.floor(Date.now() / REFRESH_MS), // some things change just because time passes, like who is away
  ]);

  const streams = new Set();
  let poll = null;
  let seen = '';
  let pushing = false;
  async function tick() {
    if (pushing) return;
    pushing = true;
    try {
      const now = signature();
      if (now === seen) return;
      seen = now;
      const text = json(await snapshot());
      for (const s of streams) {
        // A tab that isn't reading gets the newest snapshot when it catches up, not every one it missed.
        if (text === s.last || s.res.writableNeedDrain) continue;
        s.last = text;
        s.res.write(`data: ${text}\n\n`);
      }
    } catch (e) {
      report(e);
    } finally {
      pushing = false;
    }
  }

  async function openStream({ res }) {
    const last = json(await snapshot());
    if (res.destroyed || closed) return;
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.write(`data: ${last}\n\n`);
    const stream = { res, last };
    const beat = setInterval(() => res.write(':\n\n'), BEAT_MS);
    streams.add(stream);
    seen = ''; // something may have changed since that snapshot
    poll ??= setInterval(tick, TICK_MS);
    res.on('close', () => {
      clearInterval(beat);
      streams.delete(stream);
      if (streams.size) return;
      clearInterval(poll);
      poll = null;
    });
  }

  // --- requests ---

  /** Which service to use, and with what key. A saved key only ever goes to the address it was saved with. */
  async function service(body) {
    const p = PROVIDERS.find((x) => x.id === body.provider);
    if (!p) throw new Refused(400, 'Pick a service from the list.');
    const baseUrl = webAddress(body, 'baseUrl');
    if (!baseUrl && !p.baseUrl) throw new Refused(400, 'This service needs an address, for example https://example.com/v1');
    const key = apiKey(body);
    remember(key);
    if (key) return { provider: p.id, key, baseUrl };

    const address = (url) => (url || p.baseUrl || '').replace(/\/+$/, '');
    const known = (await saved()).find((ai) => ai.kind === 'api' && ai.provider === p.id && ai.key && address(ai.baseUrl) === address(baseUrl));
    if (known) return { provider: p.id, key: known.key, baseUrl: known.baseUrl };
    if (!p.local && p.id !== 'custom') throw new Refused(400, `Paste your ${p.label} key first.`);
    return { provider: p.id, key: undefined, baseUrl };
  }

  function chat(name) {
    if (!web.members().some((m) => m.name === name)) throw new Refused(404, 'This chat isn\'t connected any more. Turn twinwork off and on again in this tab.');
    return name;
  }

  const routes = {
    'GET /api/state': snapshot,
    'GET /api/stream': openStream,

    'POST /api/on': async ({ body }) => {
      const on = bool(body, 'on');
      store.setOn((await member(body.name)).name, on);
    },
    'POST /api/pause': async ({ body }) => {
      const paused = bool(body, 'paused');
      store.setPaused(paused);
      if (paused && run.active) await stopRun();
    },
    'POST /api/say': async ({ body }) => {
      const text = str(body, 'text');
      store.send(HUMAN, text, { to: body.to ? (await member(body.to)).name : null });
    },
    'POST /api/run': ({ body }) => start(str(body, 'goal'), str(body, 'lead', { max: 32, optional: true })),
    'POST /api/stop': stopRun,
    'POST /api/answer': ({ body }) => {
      const allow = bool(body, 'allow');
      if (!questions.has(body.id)) throw new Refused(404, 'That question was already answered, or the work has stopped.');
      answer((_, id) => id === body.id, allow);
    },

    'GET /api/providers': () => PROVIDERS.map(({ id, label, keyUrl = null, local }) => ({ id, label, keyUrl, local: !!local })),
    'POST /api/models': async ({ body, signal }) => {
      const models = await within(MODELS_MS, listModels({ ...(await service(body)), signal }));
      if (!models) throw new Refused(504, 'The service didn\'t answer. Check the address and your connection, then try again.');
      return { models };
    },
    'POST /api/ais': async ({ body }) => {
      const model = str(body, 'model', { max: 200 });
      const name = str(body, 'name', { max: 32, optional: true }) || undefined;
      const use = await service(body);
      if (web.members().some((m) => m.name === name)) throw new Refused(400, `"${name}" is already taken. Pick another name.`);
      const ai = await saveAI({ ...use, model, name });
      store.setOn(ai.name, true); // an earlier AI with this name may have been switched off
      lookAgain();
      return { name: ai.name };
    },
    'DELETE /api/ais/<name>': async ({ name }) => {
      if (run.active && run.members.has(name)) throw new Refused(409, 'That AI is part of the work going on now. Stop the team first.');
      await removeAI(name);
      lookAgain();
    },

    'POST /api/look': async () => {
      lookAgain();
      await Promise.all((await installed()).filter((m) => m.account).map(check));
      return snapshot();
    },
    'POST /api/signin': async ({ body }) => { beginSignIn(await member(str(body, 'name', { max: 32 }))); },
    'POST /api/signin/stop': ({ body }) => {
      const mine = signins.get(str(body, 'name', { max: 32 }));
      if (!mine?.job) return;
      mine.cancelled = true;
      mine.job.stop();
    },
    'POST /api/connect': async () => {
      const { files: changed, after } = await connect(store);
      lookAgain();
      return { files: changed, after };
    },
    'POST /api/extension': async () => ({ folder: await installExtension() }),
    'POST /api/clear': () => {
      if (run.active) throw new Refused(409, 'The team is working. Stop them before you clear the board.');
      store.tx(() => fs.rmSync(store.log, { force: true }));
      run = NO_RUN;
    },
    'GET /api/pair': () => ({ url: `http://127.0.0.1:${port}`, token: tokens.extension, project }),

    'POST /api/web/join': async ({ body }) => {
      const { name, text } = await web.join({ site: str(body, 'site', { max: 100 }), label: str(body, 'label', { max: 100 }) });
      return { name, text };
    },
    'GET /api/web/next': async ({ query, signal }) => {
      const wait = Number(query.get('wait') ?? 20);
      if (!(wait >= 0)) throw new Refused(400, '"wait" must be a number of seconds.');
      return { text: (await web.next(chat(query.get('name')), { wait: Math.min(wait, MAX_WAIT_S), signal })) ?? null };
    },
    'POST /api/web/reply': async ({ body }) => {
      const name = chat(body.name);
      const text = str(body, 'text', { max: MAX_BODY, optional: true });
      const { blocks } = body;
      if (!Array.isArray(blocks) || !blocks.every((b) => typeof b === 'string')) throw new Refused(400, '"blocks" must be a list of texts.');
      // Doing what the AI asked for can take minutes, longer than an extension may wait.
      let late = false;
      const work = web.reply(name, { text, blocks });
      work.catch((e) => late && report(e));
      await within(REPLY_MS, work);
      late = true;
    },
    'POST /api/web/state': ({ body }) => {
      if (!['idle', 'waiting', 'working'].includes(body.state)) throw new Refused(400, '"state" must be idle, waiting or working.');
      web.setState(chat(body.name), body.state);
    },
    'POST /api/web/leave': async ({ body }) => {
      const name = str(body, 'name', { max: 32 });
      if (web.members().some((m) => m.name === name)) await web.leave(name);
      answer((q) => q.work === websites && q.from === name, false);
    },
    'GET /api/web/status': async () => ({
      project,
      paused: store.paused(),
      team: (await team()).filter((m) => m.found).map(({ name, label, on }) => ({ name, label, on })),
    }),
  };

  function role(header = '') {
    const token = /^Bearer (\S+)$/i.exec(header)?.[1];
    return token && Object.keys(tokens).find((who) => same(token, tokens[who]));
  }

  function reply(res, status, value, headers = {}) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
    res.end(json(value));
  }

  async function handle(req, res) {
    for (const [name, value] of Object.entries(HEADERS)) res.setHeader(name, value);
    const { method, headers: { host, origin } } = req;
    const [where] = req.url.split('?', 1);
    const query = new URLSearchParams(req.url.slice(where.length));

    // A website can make its own domain lead to this computer. The browser still says which name it asked for.
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) throw new Refused(403, `Open http://127.0.0.1:${port} instead.`);
    const forExtension = where.startsWith('/api/web/');
    if (origin !== undefined && origin !== `http://${host}`) {
      if (!forExtension || !EXTENSION.test(origin)) throw new Refused(403, 'Other websites can\'t use twinwork.');
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('vary', 'origin');
      if (method === 'OPTIONS') {
        res.writeHead(204, { 'access-control-allow-methods': 'GET, POST', 'access-control-allow-headers': 'authorization, content-type' });
        return res.end();
      }
    }

    if (!where.startsWith('/api/')) {
      const page = files.get(where);
      if (!page) throw new Refused(404, 'There is nothing here.');
      if (method !== 'GET' && method !== 'HEAD') throw new Refused(405, 'This page can only be opened.', { allow: 'GET, HEAD' });
      const data = await fs.promises.readFile(page.file);
      res.writeHead(200, { 'content-type': page.type, 'content-length': data.length });
      return res.end(data);
    }

    const who = role(req.headers.authorization);
    if (!who) {
      throw new Refused(401, forExtension ? 'Connect the extension again from the control panel.' : 'Open the control panel with the full address twinwork shows in the terminal.', { 'www-authenticate': 'Bearer' });
    }
    if (who === 'extension' && !forExtension) throw new Refused(403, 'The extension can\'t do this. Use the control panel.');

    const name = /^\/api\/ais\/([a-z0-9_-]{1,32})$/.exec(where)?.[1];
    const route = name ? '/api/ais/<name>' : where;
    const allowed = Object.keys(routes).filter((r) => r.split(' ')[1] === route).map((r) => r.split(' ')[0]);
    if (!allowed.length) throw new Refused(404, 'There is nothing here.');
    if (!allowed.includes(method)) throw new Refused(405, `This only takes ${allowed.join(' or ')}.`, { allow: allowed.join(', ') });

    const gone = new AbortController();
    res.on('close', () => gone.abort());
    const body = method === 'GET' ? {} : await readJson(req);
    const result = await routes[`${method} ${route}`]({ name, body, query, signal: gone.signal, res });
    if (!res.headersSent) reply(res, 200, result === undefined ? { ok: true } : result);
  }

  const server = http.createServer((req, res) => {
    res.on('error', () => {}); // they left while we were writing
    handle(req, res).catch((e) => {
      if (res.destroyed) return;
      const expected = e instanceof UserError;
      if (!expected) report(e);
      if (res.headersSent) return res.destroy();
      const error = expected ? e.message : 'Something went wrong in twinwork. The terminal it runs in has the details.';
      // Only our own statuses: a service's 401 would look as if the panel's token was wrong.
      const { status, headers } = e instanceof Refused ? e : { status: expected ? 400 : 500 };
      reply(res, status, { error }, headers);
    });
  });

  for (let p = firstPort; !port; p++) {
    try {
      server.listen(p, '127.0.0.1');
      await once(server, 'listening');
      ({ port } = server.address());
    } catch (e) {
      if (e.code !== 'EADDRINUSE') throw e;
      if (p - firstPort >= PORTS_TO_TRY - 1) throw new UserError(`Ports ${firstPort} to ${p} are all in use. Close another twinwork window and try again.`);
    }
  }

  return {
    url: `http://127.0.0.1:${port}/#${tokens.panel}`,
    close: () => (closed ??= (async () => {
      websites.over = true;
      for (const { job } of signins.values()) job?.stop();
      const freed = new Promise((resolve) => server.close(resolve));
      for (const { res } of streams) res.end();
      server.closeAllConnections?.();
      await Promise.all([freed, stopRun()]);
    })()),
  };
}
