#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { findRoot, HUMAN, Store, UserError } from './store.js';

const HELP = `twinwork: any AIs, on one project, at the same time

  twinwork                    open the control panel
  twinwork run "<goal>"       start the team on a goal, here in the terminal

The team
  twinwork list               every AI found or added, and whether it's on
  twinwork on | off [name]    switch one AI, or the whole team
  twinwork add [service]      add an AI with an API key
  twinwork forget <name>      remove one you added
  twinwork extension          get the browser extension for AI websites

While they work
  twinwork watch              follow the conversation
  twinwork say "<message>"    tell everyone something (--to <name> for one)
  twinwork status             tasks, files in use and notes
  twinwork clear              start with an empty board

Using twinwork inside the AI apps you have open
  twinwork init [app]         connect them to this project
  twinwork remove             take everything twinwork added out again

Options for run
  --with claude,gemini        only these AIs
  --lead <name>               who plans (default: the first one that is on)
  --max-turns <n>             times each AI can be started or woken (default: 8)
  --idle-minutes <n>          stop after this much silence without a terminal (default: 30)
  --allow-commands            don't ask before an AI without a sandbox runs a command
  --args "claude: --model x"  extra options for one of the apps

Options for add
  --model <id>  --name <name>  --url <address>
  --command "<program and arguments>"  add any other app that speaks ACP`;

const [command, ...rest] = process.argv.slice(2);
const options = (opts, positionals = false) => parseArgs({ args: rest, options: opts, allowPositionals: positionals });
const text = { type: 'string' };

function open() {
  const root = findRoot();
  if (!root) throw new UserError('twinwork isn\'t set up here. Run `twinwork` in your project folder first.');
  return new Store(root);
}

async function prepared() {
  const { prepare } = await import('./init.js');
  return prepare(findRoot() ?? process.cwd());
}

function ownName() {
  const { values } = parseArgs({ args: rest, options: { as: text }, strict: false });
  if (!/^[a-z0-9_-]{1,32}$/.test(values.as ?? '')) throw new UserError('Pass --as <name>, for example --as claude.');
  return values.as;
}

function question(prompt, { hidden = false } = {}) {
  process.stdout.write(prompt);
  // With hidden, what's typed isn't echoed: a key shouldn't stay on screen or in the scrollback.
  const output = hidden ? new Writable({ write: (_, __, done) => done() }) : process.stdout;
  const rl = readline.createInterface({ input: process.stdin, output, terminal: hidden ? true : undefined });
  return new Promise((resolve) => {
    let answer = null;
    rl.once('line', (l) => {
      answer = l.trim();
      rl.close();
    });
    rl.once('close', () => {
      if (hidden) process.stdout.write('\n');
      if (answer === null) process.exit(130); // Ctrl+C, or nothing more to read
      resolve(answer);
    });
  });
}

function openInBrowser(url, dir) {
  // The address holds the panel's key. Handing it to `open` directly would show
  // it to everyone on this computer in the process list, so go through a private file.
  const page = path.join(dir, 'open.html');
  fs.writeFileSync(page, `<!doctype html><meta charset="utf-8"><title>twinwork</title><script>location.replace(${JSON.stringify(url)})</script>`, { mode: 0o600 });
  const [bin, args] = { darwin: ['open', [page]], win32: ['cmd', ['/c', 'start', '', page]] }[process.platform] ?? ['xdg-open', [page]];
  spawn(bin, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

function noGitWarning(root) {
  if (!fs.existsSync(path.join(root, '.git'))) {
    console.log('This folder isn\'t in git, so changes can\'t be undone. To be safe, run `git init` and commit first.\n');
  }
}

const columns = (rows) => {
  const width = (i) => Math.max(...rows.map((r) => r[i].length));
  return rows.map((r) => `  ${r.map((c, i) => (i < r.length - 1 ? c.padEnd(width(i)) : c)).join('   ')}`).join('\n');
};

const commands = {
  async panel() {
    const store = await prepared();
    const { startHub } = await import('./hub.js');
    const { configDir, secret } = await import('./config.js');
    secret('panel'); // creates the private folder the browser is sent through
    const hub = await startHub(store);
    noGitWarning(store.root);
    console.log(`The control panel is open in your browser. If it isn't, go to:\n\n  ${hub.url}\n\nKeep this window open while your AIs work. Press Ctrl+C to stop.`);
    if (!process.env.TWINWORK_NO_BROWSER) openInBrowser(hub.url, configDir());
    const quit = async () => {
      await hub.close();
      process.exit(0);
    };
    process.once('SIGINT', quit);
    process.once('SIGTERM', quit);
    process.once('SIGHUP', quit);
  },

  async run() {
    const { values, positionals } = options({ with: text, lead: text, 'max-turns': text, 'idle-minutes': text, 'allow-commands': { type: 'boolean' }, args: { ...text, multiple: true } }, true);
    const goal = positionals.join(' ').trim();
    if (!goal) throw new UserError('Say what you want done, for example: twinwork run "add a dark mode toggle"');
    const idleMinutes = Number(values['idle-minutes'] ?? 30);
    if (!Number.isSafeInteger(idleMinutes) || idleMinutes < 1) throw new UserError('--idle-minutes must be a whole number, 1 or more.');
    const maxTurns = Number(values['max-turns'] ?? 8);
    if (!Number.isInteger(maxTurns) || maxTurns < 1) throw new UserError('--max-turns must be a whole number, 1 or more.');

    const store = await prepared();
    if (store.paused()) throw new UserError('twinwork is switched off. Run `twinwork on` first.');
    const { roster } = await import('./team.js');
    const known = await roster(store);
    let ais = known.filter((m) => m.on);
    const pick = values.with?.split(',').map((n) => n.trim()).filter(Boolean);
    if (pick) {
      ais = pick.map((n) => known.find((m) => m.name === n) ?? null);
      const bad = pick[ais.findIndex((m) => !m?.found)];
      if (bad) throw new UserError(`"${bad}" isn't available. Run \`twinwork list\` to see who is.`);
      for (const m of ais) store.setOn(m.name, true); // asking for it by name is switching it on
    }
    if (!ais.length) throw new UserError('No AI is on. Run `twinwork list` to see what you have, or `twinwork add` to add one with an API key.');
    if (values.lead && !ais.some((m) => m.name === values.lead)) throw new UserError(`"${values.lead}" isn't on the team. On now: ${ais.map((m) => m.name).join(', ')}.`);
    const extra = {};
    for (const a of values.args ?? []) {
      const [, name, list] = a.match(/^\s*([a-z0-9_-]+)\s*:\s*(.+)$/s) ?? [];
      if (!name) throw new UserError('Write --args like this: --args "claude: --model opus"');
      extra[name] = list.split(/\s+/);
    }

    const { startRun } = await import('./run.js');
    const { dim, follow, who } = await import('./watch.js');
    const planner = values.lead ?? ais[0].name;
    noGitWarning(store.root);
    console.log(`${planner} plans${ais.length > 1 ? `. Also on the team: ${ais.map((m) => m.name).filter((n) => n !== planner).join(', ')}` : ', alone'}.`);
    console.log(`${process.stdin.isTTY ? 'Type a message at any time to talk to them. ' : ''}Ctrl+C stops them.\n`);

    const waiting = [];
    const show = () => {
      const q = waiting[0];
      if (!q) return;
      const choices = {
        silence: 'y to keep waiting, n to stop this AI',
        signin: 'y to sign in, n to stop this AI',
        manual: 'y to try again, n to stop this AI',
      }[q.kind] ?? 'y to allow it, n to refuse';
      console.log(`\n${who(q.from)} ${q.title}\n${q.detail ?? ''}\nType ${choices}.\n`);
    };
    const ask = (q, signal) => {
      if (signal?.aborted) return Promise.resolve(false);
      if (values['allow-commands'] && q.title === 'wants to run a command') return Promise.resolve(true);
      if (!process.stdin.isTTY) return Promise.resolve(false);
      return new Promise((resolve) => {
        const item = { ...q, resolve(answer) {
          signal?.removeEventListener('abort', cancel);
          resolve(answer);
        } };
        const cancel = () => {
          const i = waiting.indexOf(item);
          if (i >= 0) waiting.splice(i, 1);
          item.resolve(false);
          if (i === 0) show();
        };
        signal?.addEventListener('abort', cancel, { once: true });
        waiting.push(item);
        if (waiting.length === 1) show();
      });
    };

    const stopFollowing = follow(store);
    const run = startRun(store, goal, { ais, lead: values.lead, maxTurns, extra, ask, interactive: !!process.stdin.isTTY, idleMs: idleMinutes * 60_000 });
    let interrupted = false;
    const interrupt = () => {
      if (interrupted) process.exit(130);
      interrupted = true;
      console.log('Stopping. Press Ctrl+C again to quit right away.');
      for (const q of waiting.splice(0)) q.resolve(false);
      run.stop();
    };
    for (const event of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(event, interrupt);
    const input = process.stdin.isTTY ? readline.createInterface({ input: process.stdin }) : null;
    input?.on('SIGINT', interrupt);
    input?.on('line', (line) => {
      const answer = line.trim().toLowerCase();
      if (waiting.length && ['y', 'yes', 'n', 'no'].includes(answer)) {
        waiting.shift().resolve(answer.startsWith('y'));
        show();
      } else if (answer) {
        store.send(HUMAN, line);
      }
    });

    const results = await run.done;
    input?.close();
    stopFollowing();
    for (const r of results) console.log(`\n${who(r.name)} ${dim(r.ok ? 'finished' : 'stopped because of a problem')}\n${r.text}`);
    const idle = ais.filter((m) => !results.some((r) => r.name === m.name)).map((m) => m.name);
    if (idle.length && !interrupted) console.log(`\n${dim(`Not needed this time: ${idle.join(', ')}`)}`);
    process.exit(interrupted ? 130 : results.some((r) => r.ok) ? 0 : 1);
  },

  async list() {
    const store = await prepared();
    const { roster } = await import('./team.js');
    const all = await roster(store);
    const show = (title, rows) => rows.length && console.log(`${title}\n${columns(rows)}\n`);
    if (store.paused()) console.log('The whole team is switched off. Turn it back on with `twinwork on`.\n');
    show('On', all.filter((m) => m.on).map((m) => [m.name, m.label, m.detail]));
    show('Off', all.filter((m) => m.found && !m.on).map((m) => [m.name, m.label, m.detail]));
    show('Not installed', all.filter((m) => !m.found).map((m) => [m.name, m.label, m.install ?? m.detail]));
    console.log('Add one with an API key: twinwork add\nAdd a website: twinwork extension');
  },

  async add() {
    const { values, positionals } = options({ model: text, name: text, url: text, command: text }, true);
    const { saveAI } = await import('./config.js');
    if (values.command) {
      if (!values.name) throw new UserError('Give it a name too: twinwork add --name myai --command "myai acp"');
      const ai = await saveAI({ name: values.name, command: values.command });
      return console.log(`Added ${ai.name}. It's on the team.`);
    }

    const { PROVIDERS } = await import('./providers.js');
    const { listModels } = await import('./chat.js');
    const terminal = process.stdin.isTTY;
    let id = positionals[0];
    if (!id) {
      if (!terminal) throw new UserError(`Say which service: ${PROVIDERS.map((p) => p.id).join(', ')}`);
      console.log(PROVIDERS.map((p, i) => `  ${String(i + 1).padStart(2)}  ${p.label}`).join('\n'));
      id = PROVIDERS[Number(await question('\nWhich one? Type its number: ')) - 1]?.id;
    }
    const p = PROVIDERS.find((x) => x.id === id);
    if (!p) throw new UserError(`There is no service called "${id ?? ''}". Choose one of: ${PROVIDERS.map((x) => x.id).join(', ')}`);

    let baseUrl = values.url;
    if (!baseUrl && !p.baseUrl) baseUrl = terminal ? await question('Its address, for example https://example.com/v1: ') : null;
    if (!baseUrl && !p.baseUrl) throw new UserError('This service needs an address: add --url https://example.com/v1');
    let key = '';
    if (terminal) {
      if (p.keyUrl) console.log(`Get a key at ${p.keyUrl}`);
      if (!p.local) key = await question(p.id === 'custom' ? 'API key (leave empty if it needs none): ' : 'Paste your API key (it stays hidden): ', { hidden: true });
    } else {
      key = fs.readFileSync(0, 'utf8').trim(); // echo "$KEY" | twinwork add openai --model ...
    }
    if (!key && !p.local && p.id !== 'custom') throw new UserError('A key is needed for this service.');

    let { model } = values;
    if (!model) {
      const models = await listModels({ provider: p.id, key, baseUrl });
      if (!terminal) throw new UserError(`Add --model with one of: ${models.slice(0, 40).join(', ')}`);
      const shown = models.slice(0, 20);
      console.log(shown.map((m, i) => `  ${String(i + 1).padStart(2)}  ${m}`).join('\n'));
      const answer = await question(`\nWhich model? Type its number${models.length > shown.length ? ', or the name of another one' : ''}: `);
      model = shown[Number(answer) - 1] ?? answer;
    }
    if (!model) throw new UserError('Pick a model.');
    const ai = await saveAI({ provider: p.id, model, key, baseUrl, name: values.name });
    console.log(`Added ${ai.name} (${p.label}, ${model}). It's on the team in every project. Your key is stored only on this computer.`);
  },

  async forget() {
    const { removeAI } = await import('./config.js');
    if (!rest[0]) throw new UserError('Say which one: twinwork forget <name>');
    removeAI(rest[0]);
    console.log(`Removed ${rest[0]} and its key.`);
  },

  async on() {
    await flip(true);
  },

  async off() {
    await flip(false);
  },

  async extension() {
    const from = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'extension');
    if (!fs.existsSync(path.join(from, 'manifest.json'))) throw new UserError('Run `twinwork extension` to get the browser extension.');
    const { installExtension } = await import('./init.js');
    const folder = installExtension(from, os.homedir());
    console.log(`The browser extension is in ${folder}

To switch it on in Chrome, Edge, Brave or another Chromium browser:
  1. Open chrome://extensions
  2. Turn on "Developer mode", top right
  3. Press "Load unpacked" and choose the folder above
  4. Run \`twinwork\` in your project and press "Connect" under "Connect AIs"`);
  },

  async watch() {
    const { follow } = await import('./watch.js');
    console.log('Watching. Ctrl+C to stop.\n');
    follow(open(), { last: 20 });
  },

  say() {
    const { values, positionals } = options({ to: text }, true);
    open().send(HUMAN, positionals.join(' '), { to: values.to ?? null });
    console.log('Sent.');
  },

  async status() {
    const { status } = await import('./format.js');
    console.log(status(open(), null));
  },

  clear() {
    const store = open();
    store.tx(() => fs.rmSync(store.log, { force: true }));
    console.log('Cleared. Tasks, notes and messages are gone. Your files are untouched.');
  },

  async init() {
    const { positionals } = options({}, true);
    const store = await prepared();
    const { connect } = await import('./init.js');
    const { files, after } = await connect(store, positionals);
    noGitWarning(store.root);
    if (!files.length) throw new UserError('No AI app was found on this computer. Name the one you use, for example `twinwork init cursor`, or run `twinwork list` to see them all.');
    console.log(`Connected ${after.length ? '' : 'your AI apps '}in ${store.root}\n\nChanged or created:\n${files.map((f) => `  ${f}`).join('\n')}\n`);
    if (after.length) console.log(`One thing to do in each app:\n${after.map((a) => `  ${a.label}: ${a.text}`).join('\n')}\n`);
    console.log('Then tell one of them what to build, and tell the others "join in with twinwork".');
  },

  async remove() {
    const { disconnect } = await import('./init.js');
    await disconnect(open().root);
    console.log('Removed. Your other settings were left as they were.');
  },

  // --- started by the apps, not by people ---------------------------------------

  async mcp() {
    const { serve } = await import('./mcp.js');
    const { version } = await import('./init.js');
    const { allApps } = await import('./apps/index.js');
    // Some apps also start servers they find in another app's settings. Go by who is really asking.
    const identify = async (client, me) => {
      const apps = await allApps();
      const own = apps.find((a) => a.name === me);
      if (!own?.client || own.client.test(client)) return me;
      return apps.find((a) => a.client?.test(client))?.name ?? me;
    };
    const { values } = options({ as: text, run: text });
    if (values.run) process.env.TWINWORK_RUN = values.run;
    serve(open(), ownName(), version(), identify);
  },

  async hook() {
    // A bug here must never stop someone from working, so failures only get logged.
    try {
      const { appNamed } = await import('./apps/index.js');
      const { decide } = await import('./hook.js');
      const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
      const name = ownName();
      const app = await appNamed(name);
      const event = app?.hook?.in(payload);
      const result = event && decide(open(), name, event);
      if (!result) return;
      const { stdout, stderr, exit } = app.hook.out(result, payload);
      if (stdout) process.stdout.write(JSON.stringify(stdout));
      if (stderr) process.stderr.write(stderr);
      if (exit) process.exitCode = exit;
    } catch (e) {
      process.stderr.write(`twinwork hook: ${e.message}\n`);
    }
  },
};

async function flip(on) {
  const store = await prepared();
  const [name] = rest;
  if (!name) {
    store.setPaused(!on);
    return console.log(on ? 'The team is on.' : 'The whole team is off. They can\'t message each other or see new messages until you run `twinwork on`.');
  }
  const { roster } = await import('./team.js');
  const known = [...(await roster(store)).map((m) => m.name), ...store.agents().map((a) => a.name)];
  if (!known.includes(name)) throw new UserError(`There is no AI called "${name}". Run \`twinwork list\` to see them.`);
  store.setOn(name, on);
  console.log(`${name} is ${on ? 'on' : 'off'}.`);
}

try {
  if (!command) await commands.panel();
  else if (['help', '--help', '-h'].includes(command)) console.log(HELP);
  else if (['--version', '-v'].includes(command)) console.log((await import('./init.js')).version());
  else if (Object.hasOwn(commands, command)) await commands[command]();
  else throw new UserError(`Unknown command: ${command}\n\n${HELP}`);
} catch (e) {
  if (!(e instanceof UserError) && !String(e.code).startsWith('ERR_PARSE_ARGS')) throw e;
  console.error(e.message);
  process.exit(1);
}
