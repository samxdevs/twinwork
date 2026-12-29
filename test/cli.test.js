import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'twinwork-')));
// A computer of its own: no apps, settings or keys from the one running the tests.
const HOME = tmp();
const ENV = {
  PATH: path.dirname(process.execPath), HOME, USERPROFILE: HOME, TWINWORK_CONFIG: path.join(HOME, 'config'),
  TWINWORK_CLAUDE: process.execPath, TWINWORK_CODEX: process.execPath, TWINWORK_NO_BROWSER: '1',
};
const cli = (cwd, args, { input = '', env = {} } = {}) =>
  spawnSync(process.execPath, [CLI, ...args], { cwd, input, encoding: 'utf8', timeout: 20_000, env: { ...ENV, ...env } });
const read = (...p) => fs.readFileSync(path.join(...p), 'utf8');

function client(root, as) {
  const child = spawn(process.execPath, ['.twinwork/runtime/cli.js', 'mcp', '--as', as], { cwd: root, stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map();
  readline.createInterface({ input: child.stdout }).on('line', (l) => {
    const m = JSON.parse(l);
    waiting.get(m.id)?.(m);
  });
  let id = 0;
  const send = (msg) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
  const request = (method, params) => {
    const n = ++id;
    send({ id: n, method, params });
    return Object.assign(new Promise((r) => waiting.set(n, r)), { id: n });
  };
  const call = async (name, args) => (await request('tools/call', { name, arguments: args })).result;
  return { child, send, request, call, close: () => child.stdin.end() };
}

test('init keeps existing settings, is repeatable, and remove restores everything', () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, '.claude'));
  fs.mkdirSync(path.join(root, '.codex'));
  const mine = { model: 'opus', permissions: { allow: ['Bash(ls)'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] } };
  fs.writeFileSync(path.join(root, '.claude/settings.json'), `${JSON.stringify(mine, null, 2)}\n`);
  fs.writeFileSync(path.join(root, '.codex/config.toml'), 'model = "x"\n\n[mcp_servers.other]\ncommand = "y"\n');
  fs.writeFileSync(path.join(root, '.mcp.json'), `${JSON.stringify({ mcpServers: { other: { command: 'z' } } }, null, 2)}\n`);
  const files = ['.claude/settings.json', '.codex/config.toml', '.mcp.json'];
  const before = files.map((f) => read(root, f));

  assert.equal(cli(root, ['init']).status, 0);
  const once = files.map((f) => read(root, f));
  assert.equal(cli(root, ['init']).status, 0);
  assert.deepEqual(files.map((f) => read(root, f)), once);

  const claude = JSON.parse(once[0]);
  assert.equal(claude.hooks.Stop.length, 2);
  assert.deepEqual(claude.permissions.allow, ['Bash(ls)', 'mcp__twinwork']);
  assert.match(once[1], /\[mcp_servers\.other\]/);
  assert.match(once[1], /\[mcp_servers\.twinwork\]/);

  assert.equal(cli(root, ['remove']).status, 0);
  assert.deepEqual(files.map((f) => read(root, f)), before);
  assert.ok(!fs.existsSync(path.join(root, '.twinwork')));
});

test('remove leaves an untouched folder empty', () => {
  const root = tmp();
  cli(root, ['init']);
  cli(root, ['remove']);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('init changes nothing if a settings file is broken', () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, '.mcp.json'), '{ oops');
  const r = cli(root, ['init']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /isn't valid JSON/);
  assert.equal(read(root, '.mcp.json'), '{ oops');
  assert.deepEqual(fs.readdirSync(root).sort(), ['.mcp.json', '.twinwork'], 'no other app was touched');
});

test('init refuses the home folder', () => {
  const home = tmp();
  const r = cli(home, ['init'], { env: { HOME: home, USERPROFILE: home } });
  assert.equal(r.status, 1);
  assert.deepEqual(fs.readdirSync(home), []);
});

test('a waiting agent hears a message as soon as it is sent', async () => {
  const root = tmp();
  cli(root, ['init']);
  const claude = client(root, 'claude');
  const gpt = client(root, 'chatgpt');
  try {
    const hello = await claude.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    assert.equal(hello.result.protocolVersion, '2025-06-18');
    assert.ok(hello.result.instructions.length < 2048, `${hello.result.instructions.length} characters`);
    assert.equal((await claude.request('tools/list')).result.tools.length, 8);

    const wait = gpt.call('wait_for_message', { seconds: 20 });
    await new Promise((r) => setTimeout(r, 500));
    const sent = Date.now();
    await claude.call('send_message', { text: 'ready for you' });
    assert.match((await wait).content[0].text, /ready for you/);
    assert.ok(Date.now() - sent < 1500);

    const bad = await gpt.call('update_task', { id: 99, status: 'doing' });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /no task #99/);
  } finally {
    claude.close();
    gpt.close();
  }
});

test('a cancelled wait leaves the message for next time', async () => {
  const root = tmp();
  cli(root, ['init']);
  const gpt = client(root, 'chatgpt');
  const store = new Store(root);
  try {
    const wait = gpt.request('tools/call', { name: 'wait_for_message', arguments: { seconds: 20 } });
    await new Promise((r) => setTimeout(r, 400));
    gpt.send({ method: 'notifications/cancelled', params: { requestId: wait.id } });
    await new Promise((r) => setTimeout(r, 400));
    store.send('claude', 'not lost');
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(store.peek('chatgpt').length, 1);
  } finally {
    gpt.close();
  }
});

test('a broken hook call never blocks the app', () => {
  const root = tmp();
  cli(root, ['init']);
  const r = cli(root, ['hook', '--as', 'claude'], { input: 'not json' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});

// Stand-ins for the real apps, speaking their output formats. `store` works on the shared log.
function stub(root, name, body) {
  const p = path.join(HOME, `${path.basename(root)}-${name}.mjs`);
  fs.writeFileSync(p, `#!${process.execPath}
import fs from 'node:fs';
import { Store } from ${JSON.stringify(new URL('../src/store.js', import.meta.url).href)};
const store = new Store(${JSON.stringify(root)});
const prompt = fs.readFileSync(0, 'utf8');
const args = process.argv.slice(2);
const out = (o) => console.log(JSON.stringify(o));
${body}`);
  fs.chmodSync(p, 0o755);
  return p;
}
const CLAUDE = (body) => `out({ type: 'system', subtype: 'init' });\n${body}`;

test('run: Claude plans, ChatGPT does its task, Claude is resumed to check it', () => {
  const root = tmp();
  const claude = stub(root, 'claude', CLAUDE(`
if (!args.includes('--resume')) store.addTasks('claude', [{ title: 'api', owner: 'chatgpt' }]);
if (process.env.ANTHROPIC_API_KEY) throw new Error('would charge the key, not the plan');
out({ type: 'result', result: args.includes('--resume') ? 'checked: ' + prompt.slice(0, 19) : 'planned' });`));
  const codex = stub(root, 'codex', `
out({ type: 'thread.started', thread_id: 't1' });
store.updateTask('chatgpt', 1, 'doing');
store.updateTask('chatgpt', 1, 'done', 'GET /items works');
out({ type: 'item.completed', item: { type: 'agent_message', text: 'api finished' } });`);
  const r = cli(root, ['run', '--with', 'claude,chatgpt', 'build', 'it'], { env: { ANTHROPIC_API_KEY: 'sk-x', TWINWORK_CLAUDE: claude, TWINWORK_CODEX: codex } });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /claude plans\. Also on the team: chatgpt/);
  assert.match(r.stdout, /checked: Every task is done/);
  assert.match(r.stdout, /api finished/);
  assert.ok(!fs.existsSync(path.join(root, '.claude')), 'run leaves the apps\' settings alone');
});

test('run: one AI failing does not stop the other', () => {
  const root = tmp();
  const claude = stub(root, 'claude', `console.error('not signed in'); process.exit(1);`);
  const codex = stub(root, 'codex', `out({ type: 'item.completed', item: { type: 'agent_message', text: 'did it alone' } });`);
  const r = cli(root, ['run', '--with', 'claude,chatgpt', 'build it'], { env: { TWINWORK_CLAUDE: claude, TWINWORK_CODEX: codex } });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /stopped because of a problem[\s\S]*not signed in/);
  assert.match(r.stdout, /did it alone/);
});

test('switching off reaches a running tool server at once, and back on again', async () => {
  const root = tmp();
  cli(root, ['init']);
  const gpt = client(root, 'chatgpt');
  try {
    assert.match((await gpt.call('team_status', {})).content[0].text, /You are "chatgpt"/);
    assert.equal(cli(root, ['off', 'chatgpt']).status, 0);
    assert.match((await gpt.call('team_status', {})).content[0].text, /switched off/);
    assert.equal(cli(root, ['on', 'chatgpt']).status, 0);
    assert.match((await gpt.call('team_status', {})).content[0].text, /You are "chatgpt"/);
    assert.match(cli(root, ['off', 'nobody']).stderr, /no AI called "nobody"/);
  } finally {
    gpt.close();
  }
});

test('an app that starts Claude\'s server from Claude\'s settings gets its own name', async () => {
  const root = tmp();
  cli(root, ['init']);
  const c = client(root, 'claude');
  try {
    const hello = await c.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex-mcp-client', version: '1' } });
    assert.match(hello.result.instructions, /^You are "chatgpt"/);
  } finally {
    c.close();
  }
});

test('an AI with an API key can be added, listed and forgotten without showing the key', () => {
  const root = tmp();
  const added = cli(root, ['add', 'openai', '--model', 'some-model', '--name', 'mybot'], { input: 'sk-very-secret\n' });
  assert.equal(added.status, 0, added.stderr);
  const listed = cli(root, ['list']);
  assert.match(listed.stdout, /mybot .*some-model/);
  assert.ok(!(added.stdout + listed.stdout).includes('sk-very-secret'));
  assert.equal(cli(root, ['forget', 'mybot']).status, 0);
  assert.doesNotMatch(cli(root, ['list']).stdout, /mybot/);
});

test('init connects an app by name even when it was not found', async () => {
  const { connect, prepare } = await import('../src/init.js');
  const store = prepare(fs.mkdtempSync(path.join(os.tmpdir(), 'twinwork-')));
  assert.ok((await connect(store, ['cursor'])).files.includes(path.join('.cursor', 'mcp.json')));
  await assert.rejects(connect(store, ['nope']), /can't connect "nope".*cursor/);
});

test('without trusted hooks Codex reports a completed clash to both AIs', () => {
  const root = tmp();
  const s = new Store(root);
  s.claim('a', ['src']);
  const codex = stub(root, 'codex', `
if (args.includes('--dangerously-bypass-hook-trust') || args.includes('--trust')) throw new Error('changed trust');
const edit = (status, paths) => out({ type: 'item.completed', item: {
  type: 'file_change', status, changes: paths.map(path => ({path, kind: 'update'})),
} });
edit('failed', ['src/skipped.js']);
edit('completed', ['free.js', 'src/taken.js']);
`);
  const r = cli(root, ['run', '--with', 'chatgpt', '--max-turns', '1', 'edit'], { env: { TWINWORK_CODEX: codex } });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  for (const to of ['chatgpt', 'a']) {
    const messages = s.state().messages.filter((m) => m.to === to);
    assert.equal(messages.length, 1);
    assert.match(messages[0].text, /chatgpt.*src\/taken.js.*a /);
  }
  assert.deepEqual(s.state().claims.map((c) => c.path), ['src']);
  assert.ok(!fs.existsSync(path.join(root, '.codex')));
});

test('the unattended silence limit must be a positive whole number', () => {
  const r = cli(tmp(), ['run', '--idle-minutes', '0', 'go']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /--idle-minutes must be/);
});

test('a retry resumes the Codex thread and checks finished tasks before continuing', () => {
  const root = tmp();
  const codex = stub(root, 'codex', `
if (!args.includes('resume')) {
  out({ type: 'thread.started', thread_id: 'same-thread' });
  store.addTasks('chatgpt', [{ title: 'done once' }]);
  store.updateTask('chatgpt', 1, 'done');
  out({ type: 'turn.failed', error: { message: 'connection reset' } });
} else {
  if (args[args.indexOf('resume') + 1] !== 'same-thread' || !prompt.includes('[done] done once')) throw new Error('lost work');
  out({ type: 'item.completed', item: { type: 'agent_message', text: 'resumed safely' } });
}
`);
  const r = cli(root, ['run', '--with', 'chatgpt', 'go'], { env: { TWINWORK_CODEX: codex } });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /resumed safely/);
  assert.equal(new Store(root).state().tasks.size, 1);
});

test('ending a CLI run stops the app and its child and frees their work', { skip: process.platform === 'win32' }, async () => {
  const root = tmp();
  const s = new Store(root);
  const codex = stub(root, 'codex', `
import { spawn } from 'node:child_process';
store.addTasks('chatgpt', [{ title: 'unfinished', files: ['task.js'] }]);
store.updateTask('chatgpt', 1, 'doing');
store.claim('chatgpt', ['manual.js']);
const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); console.log(process.pid); setTimeout(() => {}, 10000)"]);
child.stdout.once('data', () => fs.writeFileSync('started', JSON.stringify([process.pid, child.pid])));
`);
  const run = spawn(process.execPath, [CLI, 'run', '--with', 'chatgpt', 'go'], {
    cwd: root, env: { ...ENV, TWINWORK_CODEX: codex }, timeout: 7000,
  });
  const ended = new Promise((resolve) => run.once('close', resolve));
  for (let i = 0; i < 150 && !fs.existsSync(path.join(root, 'started')); i++) await new Promise((r) => setTimeout(r, 25));
  const pids = JSON.parse(read(root, 'started'));
  assert.equal(s.state().tasks.get(1).status, 'doing');
  run.kill('SIGTERM');
  assert.equal(await ended, 130);
  assert.equal(s.state().tasks.get(1).status, 'todo');
  assert.deepEqual(s.state().claims, []);
  for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});
