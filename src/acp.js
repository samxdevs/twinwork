// Drives any app that speaks the Agent Client Protocol (version 1): one
// process and one session, given one turn after another.
// https://agentclientprotocol.com
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { localServer } from './files.js';
import { instructions } from './format.js';
import { version } from './init.js';
import { TOOLS } from './mcp.js';
import { eachLine } from './proc.js';
import { UserError } from './store.js';

const PROTOCOL = 1;
const READY_MS = 120_000; // the first start may download the app or wait for its other tool servers
const CANCEL_MS = 3_000;
const KILL_MS = 1_500;
const TOUCH_MS = 1_000;
const WINDOWS = process.platform === 'win32';

const AUTH_REQUIRED = -32000;
const NOT_FOUND = -32002;
const NO_METHOD = -32601;
const BAD_PARAMS = -32602;
const INTERNAL = -32603;
const REFUSED = 1; // ours: outside the range the protocol keeps for itself

const EARLY = {
  max_tokens: 'It stopped early: it ran out of room to write.',
  max_turn_requests: 'It stopped early: it reached its limit of steps for one turn.',
  refusal: 'It stopped early: it declined to continue.',
};

// Our tools as the apps name them: twinwork_x, mcp__twinwork__x, "x (twinwork
// MCP Server)". A bare name isn't enough: other servers have a send_message too.
const names = TOOLS.map((t) => t.name).join('|');
const TEAM_TOOL = new RegExp(`^(?:(?:mcp_{1,2})?twinwork[\\W_]{1,3}(?:${names})|(?:${names}) \\(twinwork MCP Server\\))$`);
const HARMLESS = [undefined, 'other', 'read', 'search', 'think'];
const EDITS = ['edit', 'delete', 'move'];

// Hooks and settings run code later, so changing one is more than an edit.
const RUNS_LATER = /(^|\/)(\.[^/]+\/|\.git$|\.mcp\.json$|opencode\.jsonc?$)/i;

// Every repeat is limited: these run on each line, and lines can be megabytes long.
const SECRETS = [
  /\b(?:sk|pk|rk|gsk|xai|hf|npm|glpat|xox[abprs]|gh[pousr]|github_pat)[-_][\w-]{12,}/g,
  /\b(?:AIza|AKIA|ya29\.|AQ\.)[\w-]{12,}/g,
  /\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]*/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----.*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gs,
  /(?<=(?:api[-_]?key|token|secret|passw(?:or)?d|authorization|cookie)[\\"']{0,8}\s{0,8}[:=]\s{0,8}[\\"']{0,8}(?:(?:bearer|basic)\s{1,8})?)(?!(?:bearer|basic)\s)[^\s"'\\,;}]{6,}/gi,
];

function redactor(env) {
  const known = Object.entries(env)
    .filter(([k, v]) => /key|token|secret|passw/i.test(k) && v?.length >= 8)
    .map(([, v]) => v);
  return (text) => {
    for (const v of known) text = text.replaceAll(v, '[hidden]');
    return SECRETS.reduce((t, re) => t.replace(re, '[hidden]'), text);
  };
}

/** Show characters that could make a question look like a different one. */
const visible = (text) =>
  String(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e007f}]/gu, (c) => `\\u{${c.codePointAt(0).toString(16)}}`);

const NOISE = /^\s*$|^\s+at |^\s*\^+\s*$|^Node\.js v|^\(Use `node --trace|\b(?:Deprecation|Experimental)Warning\b/;

const problem = (code, message) => Object.assign(new Error(message), { code });
const stopped = () => new Error('Stopped.');

// If we exit without closing, take the apps with us.
const running = new Set();
process.on('exit', () => running.forEach((kill) => kill('SIGKILL')));

/** One app process and the JSON-RPC connection to it. onEnd gets the reason it stopped. */
function launch({ bin, args, env, cwd, log, onRequest, onUpdate, onEnd }) {
  const redact = redactor(env);
  const note = (text) => log(redact(text));
  // npm installs .cmd files on Windows, which only start through the shell.
  const shell = WINDOWS && /\.(cmd|bat)$/i.test(bin);
  // Its own process group, so that stopping it also stops whatever it started.
  const child = spawn(shell ? `"${bin}"` : bin, args, { cwd, env, shell, detached: !WINDOWS, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = new Map();
  let nextId = 0;
  let ended = null;
  let finish;
  const gone = new Promise((r) => { finish = r; });
  let tail = [];
  const complain = (line) => {
    const clean = line.replace(/\x1b\[[\d;?]*[A-Za-z]/g, '').trimEnd();
    if (!NOISE.test(clean)) tail = [...tail, redact(clean).slice(0, 500)].slice(-5);
  };

  function signal(name) {
    if (!child.pid) return;
    if (WINDOWS) {
      if (child.exitCode === null) spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true });
      return;
    }
    try {
      process.kill(-child.pid, name);
    } catch {
      // nothing left in the group
    }
  }
  running.add(signal);

  function end(error) {
    if (ended) return;
    ended = error;
    running.delete(signal);
    for (const w of waiting.values()) w.reject(error);
    waiting.clear();
    onEnd(error);
    finish();
  }

  function write(message) {
    const line = JSON.stringify({ jsonrpc: '2.0', ...message });
    note(`> ${line}\n`);
    if (!ended) child.stdin.write(`${line}\n`);
  }

  async function answer({ id, method, params }) {
    try {
      write({ id, result: await onRequest(method, params ?? {}) });
    } catch (e) {
      write({ id, error: { code: Number.isInteger(e.code) ? e.code : INTERNAL, message: e.message } });
    }
  }

  eachLine(child.stdout, (line) => {
    if (!line.trim()) return;
    note(`< ${line}\n`);
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return complain(line); // some apps print plain errors here
    }
    if (message?.method) {
      if (message.id !== undefined) return void answer(message);
      try {
        if (message.method === 'session/update') onUpdate(message.params ?? {});
      } catch (e) {
        note(`! ${e.stack}\n`); // one odd update must not take everyone down
      }
      return;
    }
    const w = waiting.get(message?.id);
    if (!w) return;
    waiting.delete(message.id);
    if (message.error) w.reject(Object.assign(new Error(reason(message.error, redact)), { code: message.error.code, fromApp: true }));
    else w.resolve(message.result ?? {});
  });
  eachLine(child.stderr, (line) => {
    note(`${line}\n`);
    complain(line);
  });
  child.stdin.on('error', () => {}); // it exited before reading; 'exit' says why

  child.on('error', (e) => end(new UserError(`Couldn't start ${path.basename(bin)}: ${e.message}`)));
  const report = (code, sig) => end(new Error(tail.join('\n') || (sig ? `It was stopped by the system (${sig}).` : `It exited with code ${code}.`)));
  child.on('close', report);
  child.on('exit', (code, sig) => {
    signal('SIGKILL'); // whatever it left running
    // 'close' brings the last of its output, but never comes if something else still holds the pipe.
    setTimeout(report, 300, code, sig);
  });

  return {
    notify: (method, params) => write({ method, params }),
    request: (method, params) =>
      new Promise((resolve, reject) => {
        if (ended) return reject(ended);
        const id = nextId++;
        waiting.set(id, { resolve, reject });
        write({ id, method, params });
      }),
    kill() {
      if (!ended) {
        child.stdin.end();
        signal('SIGTERM');
        setTimeout(() => !ended && signal('SIGKILL'), KILL_MS).unref();
      }
      return gone;
    },
  };
}

function reason({ message, data }, redact) {
  const detail = typeof data === 'string' ? data : data?.details ?? data?.message;
  const text = String(message || 'It reported a problem without saying what.');
  return redact(typeof detail === 'string' && !text.includes(detail) ? `${text}: ${detail}` : text);
}

/** ownFiles: the app reads and writes files itself. Claims are then checked when it asks permission to edit. */
export function acpWorker({ bin, args = [], env = process.env, root, name, store, ask, log = () => {}, ownFiles = false }) {
  const command = path.basename(bin).replace(/\.(exe|cmd|bat)$/i, '');
  const acpSwitch = args.findIndex((a) => /^-*(experimental-)?(acp|agent|stdio)\b/.test(a));
  const byHand = [command, ...args.slice(0, Math.max(acpSwitch, 0))].join(' ');

  let app = null; // the process
  let ready = null; // resolves to the session id
  let introduced = false;
  let turnNow = null;
  let closed = false;
  let touched = 0;

  // --- what the app asks us -------------------------------------------------

  async function askPerson(title, detail) {
    try {
      return (await ask({ from: name, title, detail: visible(detail) })) === true;
    } catch {
      return false;
    }
  }

  /** Project-relative path, or null if it's outside or only looks as if it's inside. */
  function inProject(file) {
    const rel = store.rel(String(file));
    if (!rel) return null;
    // rel() has followed every link that leads somewhere. One that's left points
    // at nothing yet, and writing through it would create a file who knows where.
    let at = store.root;
    for (const part of rel.split('/')) {
      at = path.join(at, part);
      if (fs.lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) return null;
    }
    return rel;
  }

  /** Null if the change may go ahead, else why not. The person's own "no" needs no reason: ''. */
  async function refuseEdit(files, turn) {
    const rels = files.map(inProject);
    if (rels.includes(null)) {
      if (!(await askPerson('wants to change a file outside the project', files.join('\n')))) return '';
    } else if (rels.some((r) => RUNS_LATER.test(r))) {
      if (!(await askPerson('wants to change a settings file', rels.join('\n')))) return '';
    }
    if (turn?.halted) return ''; // stopped while the person was thinking: claim nothing
    return store.claimForEdit(name, files);
  }

  const filesIn = (call) => [
    ...new Set([...(call.locations ?? []), ...(call.content ?? []).filter((c) => c?.type === 'diff')].map((x) => x?.path).filter((p) => typeof p === 'string' && p)),
  ];
  const isEdit = (call) => EDITS.includes(call.kind) || ((call.kind ?? 'other') === 'other' && (call.content ?? []).some((c) => c?.type === 'diff'));
  const isOurs = (call) => HARMLESS.includes(call.kind ?? undefined) && TEAM_TOOL.test(call.name ?? call.title ?? '') && !filesIn(call).length;

  async function allowed(call, turn) {
    const files = filesIn(call);
    if (isEdit(call) && files.length) {
      const why = await refuseEdit(files, turn);
      // The protocol has no field for a reason, so it goes in a message.
      if (why) store.send('twinwork', `Your edit was blocked. ${why} Message them, or work on something else.`, { to: name });
      return why === null;
    }
    if (['read', 'search'].includes(call.kind) && files.length) {
      if (files.every((f) => store.rel(f) !== null)) return true;
      return askPerson('wants to read outside the project', files.join('\n'));
    }
    const input = call.rawInput ?? {};
    const words = (call.content ?? []).map((c) => c?.content?.text).filter((t) => typeof t === 'string');
    const about = [call.title ?? call.name ?? 'It did not say what.', ...words].join('\n');
    if (call.kind === 'execute') {
      const line = Array.isArray(input.command) ? input.command.join(' ') : input.command;
      return askPerson('wants to run a command', typeof line === 'string' && line ? line : about);
    }
    if (call.kind === 'fetch') return askPerson('wants to use the internet', typeof input.url === 'string' ? input.url : about);
    return askPerson('wants to use a tool', about);
  }

  async function permission({ toolCall = {}, options = [] }) {
    const turn = turnNow;
    const cancelled = { outcome: { outcome: 'cancelled' } };
    if (!turn || turn.halted) return cancelled;
    const call = track(turn, toolCall);
    turn.asked.add(call.toolCallId);

    const ours = isOurs(call);
    const yes = ours || (await Promise.race([allowed(call, turn), turn.halt]));
    if (turn.halted) return cancelled;
    // "Always" would stop the app telling us about later edits, so it's the last choice except for our own tools.
    const kinds = !yes ? ['reject_once', 'reject_always'] : ours ? ['allow_always', 'allow_once'] : ['allow_once', 'allow_always'];
    const option = kinds.map((k) => options.find((o) => o.kind === k)).find(Boolean);
    return option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : cancelled;
  }

  function regularFile(rel) {
    const file = path.join(store.root, rel);
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw problem(BAD_PARAMS, `${rel} is not a file.`);
    return { file, exists: !!stat };
  }

  function readFile({ path: asked, line, limit }) {
    const rel = inProject(asked);
    if (!rel) throw problem(BAD_PARAMS, `${asked} is outside this project.`);
    const { file, exists } = regularFile(rel);
    if (!exists) throw problem(NOT_FOUND, `Resource not found: ${asked}`);
    const text = fs.readFileSync(file, 'utf8');
    if (line == null && limit == null) return { content: text };
    const from = Math.max((line ?? 1) - 1, 0);
    return { content: text.split(/(?<=\n)/).slice(from, limit == null ? undefined : from + limit).join('') };
  }

  async function writeFile({ path: asked, content }) {
    const turn = turnNow;
    if (!turn || turn.halted) throw problem(REFUSED, 'The turn has ended, so nothing was written.');
    if (typeof content !== 'string') throw problem(BAD_PARAMS, 'content must be text.');
    if (!inProject(asked)) throw problem(BAD_PARAMS, `${asked} is outside this project.`);
    const why = await Promise.race([refuseEdit([asked], turn), turn.halt.then(() => '')]);
    if (why !== null) throw problem(REFUSED, why ? `${why} Message them, or work on something else.` : 'The user said no to this change.');
    const rel = inProject(asked); // again: time passed if the person was asked
    if (!rel) throw problem(BAD_PARAMS, `${asked} is outside this project.`);
    const { file } = regularFile(rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const { O_WRONLY, O_CREAT, O_TRUNC, O_NOFOLLOW = 0 } = fs.constants;
    fs.writeFileSync(file, content, { flag: O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW });
    return {};
  }

  function onRequest(method, params) {
    if (method === 'session/request_permission') return permission(params);
    if (method === 'fs/read_text_file') return readFile(params);
    if (method === 'fs/write_text_file') return writeFile(params);
    throw problem(NO_METHOD, `Method not found: ${method}`);
  }

  // --- what the app tells us ------------------------------------------------

  /** Updates only carry what changed, so keep the whole picture of each tool call. */
  function track(turn, update) {
    const id = update.toolCallId;
    // The first sight of a tool call ends what was said before it. Some apps
    // never announce one, they just ask permission.
    if (!turn.calls.has(id)) turn.fresh = true;
    const known = Object.fromEntries(Object.entries(update).filter(([, v]) => v != null));
    const call = { ...turn.calls.get(id), ...known };
    turn.calls.set(id, call);
    return call;
  }

  function onUpdate({ update }) {
    if (Date.now() - touched > TOUCH_MS) {
      touched = Date.now();
      store.touch(name);
    }
    const turn = turnNow;
    if (!turn || !update) return;
    if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
      // Only new words replace the old ones: an AI that ends on a tool call has still said something.
      if (turn.fresh) turn.text = '';
      else if (turn.text && update.messageId && update.messageId !== turn.messageId) turn.text += '\n\n';
      turn.fresh = false;
      turn.messageId = update.messageId;
      turn.text += update.content.text;
    }
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      const call = track(turn, update);
      // An app set to edit without asking still says what it touches. Too late
      // to stop it, but the others can be kept off that file. Not before it's
      // done: some apps announce an edit first and ask about it afterwards.
      if (isEdit(call) && call.status === 'completed' && !turn.asked.has(call.toolCallId) && filesIn(call).length) {
        turn.asked.add(call.toolCallId);
        const why = store.claimForEdit(name, filesIn(call));
        if (why) store.send('twinwork', `You edited a file that is in use. ${why} Tell them what you changed, and leave it alone from now on.`, { to: name });
      }
    }
  }

  // --- turns ----------------------------------------------------------------

  async function start() {
    const mine = launch({
      bin, args, env, cwd: root, log, onRequest, onUpdate,
      onEnd() {
        if (app === mine) app = ready = null;
      },
    });
    app = mine;
    introduced = false;
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(reject, READY_MS, new UserError(`${command} didn't get ready in time. Run \`${byHand}\` in a terminal to see what it is waiting for.`));
    });
    try {
      return await Promise.race([late, (async () => {
        const hello = await mine.request('initialize', {
          protocolVersion: PROTOCOL,
          clientCapabilities: { fs: { readTextFile: !ownFiles, writeTextFile: !ownFiles }, terminal: false },
          clientInfo: { name: 'twinwork', title: 'twinwork', version: version() },
        });
        if (hello.protocolVersion !== PROTOCOL) {
          throw new UserError(`This version of ${command} doesn't work with this version of twinwork. Update both and try again.`);
        }
        // We never change its mode: the ones that edit without asking would hide edits from us.
        const session = await mine.request('session/new', { cwd: store.root, mcpServers: [{ name: 'twinwork', ...localServer(name, store.root), env: [] }] });
        return session.sessionId;
      })()]);
    } catch (e) {
      mine.kill();
      throw explain(e);
    } finally {
      clearTimeout(timer);
    }
  }

  function explain(e) {
    if (closed) return stopped();
    if (!e.fromApp) return e;
    if (e.code !== AUTH_REQUIRED) return new UserError(e.message);
    const said = /^authentication (is )?required\.?$/i.test(e.message) ? '' : ` It said: ${e.message}`;
    return new UserError(`Sign in first: run \`${byHand}\` once in a terminal.${said}`);
  }

  async function run(turn, prompt) {
    ready ??= start().catch((e) => {
      ready = null; // so a later turn can try again, after signing in for example
      throw e;
    });
    const sessionId = await Promise.race([ready, turn.halt]);
    if (turn.halted) throw stopped();
    const mine = app;
    if (!mine) throw new Error('It stopped before the turn began.');
    // Not every app shows its model what a tool server says about itself.
    const text = introduced ? prompt : `${instructions(name)}\n\n${prompt}`;
    turnNow = turn;
    const reply = mine.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
    reply.catch(() => {});
    await Promise.race([reply, turn.halt]);
    if (turn.halted) {
      // Give it a moment to stop by itself and keep its memory. One that
      // doesn't would go on editing after the person said stop.
      mine.notify('session/cancel', { sessionId });
      let timer;
      const late = new Promise((r) => { timer = setTimeout(r, CANCEL_MS, 'late'); });
      const how = await Promise.race([reply.catch(() => {}), late]);
      clearTimeout(timer);
      if (how === 'late') await mine.kill();
      throw stopped();
    }
    const { stopReason } = await reply;
    introduced = stopReason !== 'refusal'; // a refused prompt is dropped from its memory
    return { text: [turn.text.trim(), EARLY[stopReason]].filter(Boolean).join('\n\n') };
  }

  return {
    async turn(prompt, { signal } = {}) {
      if (closed || signal?.aborted) throw stopped();
      const turn = { text: '', fresh: false, messageId: undefined, calls: new Map(), asked: new Set(), halted: false };
      turn.halt = new Promise((resolve) => {
        turn.stop = () => {
          turn.halted = true;
          resolve(false);
        };
      });
      signal?.addEventListener('abort', turn.stop, { once: true });
      try {
        return await run(turn, prompt);
      } catch (e) {
        throw explain(e);
      } finally {
        signal?.removeEventListener('abort', turn.stop);
        turn.halted = true; // anything still being decided is now moot
        if (turnNow === turn) turnNow = null;
        store.releaseAuto(name);
      }
    },

    async close() {
      closed = true;
      await app?.kill();
    },
  };
}
