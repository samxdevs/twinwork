import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import more from '../src/apps/more.js';
import opencode, { askFirst, askingRules } from '../src/apps/opencode.js';
import { prepare } from '../src/init.js';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'twinwork-more-')));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const apps = [...more, opencode];
const [config, plugin] = opencode.files;
const posix = { skip: process.platform === 'win32' };

/** Run fn with an empty home folder and only `dir` on PATH. */
function withPath(dir, fn) {
  const before = { ...process.env };
  Object.assign(process.env, { PATH: dir, HOME: tmp, USERPROFILE: tmp });
  try {
    return fn();
  } finally {
    for (const k of ['PATH', 'HOME', 'USERPROFILE']) {
      if (before[k] === undefined) delete process.env[k];
      else process.env[k] = before[k];
    }
  }
}

function program(dir, name, says) {
  const file = path.join(tmp, dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\necho '${says}'\n`, { mode: 0o755 });
  return file;
}

test('every app is complete', () => {
  for (const a of apps) {
    assert.match(a.name, /^[a-z0-9_-]{1,32}$/);
    for (const key of ['label', 'detail', 'install']) assert.ok(a[key]?.trim(), `${a.name} needs ${key}`);
    assert.match(a.install, /^(npm i -g|uv tool install|https:\/\/)/, a.name);
    assert.equal(typeof a.find, 'function');
    assert.equal(typeof a.start, 'function');
  }
});

test('names are unique and not reserved', () => {
  const names = apps.map((a) => a.name);
  assert.equal(new Set(names).size, names.length);
  assert.ok(!names.includes('human') && !names.includes('twinwork'));
});

test('find() is null when nothing is installed', () => {
  withPath(path.join(tmp, 'empty'), () => {
    for (const a of apps) assert.equal(a.find(), null, a.name);
  });
});

test('find() looks on PATH, then in the usual folders', posix, () => {
  const bin = program('bin', 'kimi', 'hi');
  withPath(path.join(tmp, 'bin'), () => assert.equal(more.find((a) => a.name === 'kimi').find(), bin));
  const local = program('.opencode/bin', 'opencode', 'hi');
  withPath(path.join(tmp, 'empty'), () => assert.equal(opencode.find(), local));
  fs.rmSync(local);
});

test('another program with the same name is not mistaken for the AI', posix, () => {
  const goose = more.find((a) => a.name === 'goose');
  program('other', 'goose', 'Usage: goose DRIVER DBSTRING COMMAND');
  withPath(path.join(tmp, 'other'), () => assert.equal(goose.find(), null));
  const real = program('real', 'goose', 'Run goose as an ACP agent server on stdio');
  withPath(path.join(tmp, 'real'), () => assert.equal(goose.find(), real));
});

test('opencode settings: adding twice is the same as once, and removing gives back the original', () => {
  const original = `${JSON.stringify({ model: 'x/y', mcp: { other: { type: 'remote', url: 'https://example.com' } } }, null, 2)}\n`;
  for (const before of [null, original]) {
    const once = config.add(before);
    assert.equal(config.add(once), once);
    assert.deepEqual(JSON.parse(once).mcp.twinwork.command, ['node', '.twinwork/runtime/cli.js', 'mcp', '--as', 'opencode']);
    assert.equal(config.remove(once), before);
  }
  assert.equal(plugin.add(plugin.add(null)), plugin.add(null));
  assert.equal(plugin.remove(plugin.add(null)), null);
});

/** What opencode would do: the last rule that matches wins. */
function verdict(rules, action, target) {
  const matches = (glob, s) => new RegExp(`^${glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}$`).test(s);
  const flat = Object.entries(rules).flatMap(([a, r]) => (typeof r === 'string' ? [[a, '*', r]] : Object.entries(r).map(([p, e]) => [a, p, e])));
  return flat.filter(([a, p]) => matches(a, action) && matches(p, target)).at(-1)[2];
}

test('opencode asks before edits and commands, and reads freely', () => {
  const rules = askingRules([{}], 'build');
  assert.equal(verdict(rules, 'edit', 'a.js'), 'ask');
  assert.equal(verdict(rules, 'bash', 'npm test'), 'ask');
  assert.equal(verdict(rules, 'read', 'a.js'), 'allow');
  assert.equal(verdict(rules, 'read', 'config/.env'), 'ask');
  assert.equal(verdict(rules, 'twinwork_send_message', '*'), 'allow');
  assert.equal(verdict(rules, 'task', 'general'), 'deny');
});

test('opencode rules: nothing the user denies is loosened, in either version\'s format', () => {
  const v1 = [{ permission: { bash: { 'rm *': 'deny', 'git status': 'allow' }, edit: 'deny', read: { 'secret/*': 'deny' }, webfetch: 'allow' }, agent: { build: { permission: { glob: 'deny' } } } }];
  const v2 = [
    { permissions: [{ action: 'bash', resource: 'rm *', effect: 'deny' }, { action: 'bash', resource: 'git status', effect: 'allow' }] },
    { permissions: [{ action: 'edit', resource: '*', effect: 'deny' }, { action: 'read', resource: 'secret/*', effect: 'deny' }], agents: { build: { permissions: [{ action: 'glob', resource: '*', effect: 'deny' }] } } },
  ];
  for (const configs of [v1, v2]) {
    const rules = askingRules(configs, 'build');
    assert.equal(verdict(rules, 'bash', 'rm -rf x'), 'deny');
    assert.equal(verdict(rules, 'bash', 'git status'), 'allow');
    assert.equal(verdict(rules, 'bash', 'npm test'), 'ask');
    assert.equal(verdict(rules, 'edit', 'a.js'), 'deny');
    assert.equal(verdict(rules, 'read', 'secret/key'), 'deny');
    assert.equal(verdict(rules, 'glob', '*'), 'deny');
  }
  const open = askingRules([{ permission: { '*': 'allow', edit: { 'src/*': 'allow' }, bash: 'allow', task: 'allow' } }], 'build');
  assert.equal(verdict(open, 'edit', 'src/a.js'), 'ask');
  assert.equal(verdict(open, 'bash', 'npm test'), 'ask');
  assert.equal(verdict(open, 'task', 'general'), 'deny');
  assert.equal(verdict(askingRules([{ permission: 'deny' }], 'build'), 'edit', 'a.js'), 'deny');
});

test('opencode is started with those rules, and not at all if its settings can\'t be read', posix, async () => {
  const options = { variable: 'TWINWORK_TEST_CONFIG', agent: 'build' };
  const bin = program('cfg', 'opencode', '{"permission":{"edit":"deny"}}');
  const env = await askFirst({ bin, root: tmp }, options);
  const sent = JSON.parse(env.TWINWORK_TEST_CONFIG);
  assert.equal(sent.default_agent, 'twinwork');
  assert.equal(verdict(sent.agent.twinwork.permission, 'edit', 'a.js'), 'deny');
  assert.equal(env.PATH, process.env.PATH);
  await assert.rejects(askFirst({ bin: program('bad', 'opencode', 'oops'), root: tmp }, options), /Couldn't read the settings of opencode/);
});

test('the opencode plugin delivers messages, stops clashing edits and wakes a finished chat, in both versions', async () => {
  const root = path.join(tmp, 'project');
  fs.mkdirSync(root);
  const store = prepare(root);
  const file = path.join(root, plugin.path);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, plugin.add(null));
  fs.writeFileSync(path.join(root, '.opencode/package.json'), '{"type":"module"}');
  const { default: loaded } = await import(pathToFileURL(file));
  store.claim('claude', ['taken.js']);
  const tell = (text) => store.send('claude', text, { to: 'opencode' });
  const parentOf = (id) => (id === 'child' ? 'main' : undefined);

  // version 2
  const hooks = {};
  const woke = [];
  const on = { hook: async (name, fn) => (hooks[name] = fn) };
  await loaded.setup({
    location: { directory: root },
    tool: on,
    session: { ...on, get: async ({ sessionID }) => ({ parentID: parentOf(sessionID) }), synthetic: async (m) => woke.push(m) },
  });
  const step = async (sessionID, first) => {
    const messages = [];
    await hooks['experimental.step']({ sessionID, first, messages });
    return messages.map((m) => m.text).join();
  };
  const before = (tool, input) => hooks['execute.before']({ tool, input });
  tell('one');
  assert.equal(await step('child', true), '', 'a subagent leaves the message for the main chat');
  assert.match(await step('main', true), /one/);
  assert.equal(await step('main', false), '');
  await assert.rejects(before('write', { path: 'taken.js' }), /claude is working on taken\.js/);
  await assert.rejects(before('patch', { patchText: '*** Begin Patch\n*** Update File: taken.js\n' }), /claude/);
  await before('read', { path: 'taken.js' });
  await before('edit', { path: 'free.js' });
  assert.ok(store.state().claims.some((c) => c.path === 'free.js' && c.by === 'opencode'));
  await hooks['experimental.idle']({ sessionID: 'main' });
  assert.equal(woke.length, 0);
  assert.ok(!store.state().claims.some((c) => c.by === 'opencode'), 'files are free again after the turn');
  tell('two');
  await hooks['experimental.idle']({ sessionID: 'main' });
  assert.match(woke[0].text, /two/);
  await step('main', true);
  assert.equal(store.state().wakes.opencode, 1, 'waking it does not count as a new request, so the limit holds');

  // version 1
  const sent = [];
  const v1 = await loaded.server({
    directory: root,
    client: { session: { get: async ({ path: { id } }) => ({ data: { parentID: parentOf(id) } }), promptAsync: async (m) => sent.push(m) } },
  });
  tell('three');
  const parts = [{ type: 'text', text: 'hi' }];
  await v1['chat.message']({ sessionID: 'main' }, { parts });
  assert.match(parts[0].text, /^hi\n\n[^]*three/);
  await assert.rejects(v1['tool.execute.before']({ tool: 'edit' }, { args: { filePath: path.join(root, 'taken.js') } }), /claude/);
  tell('four');
  const result = { output: 'done' };
  await v1['tool.execute.after']({ sessionID: 'main' }, result);
  assert.match(result.output, /^done\n\n[^]*four/);
  tell('five');
  await v1.event({ event: { type: 'session.idle', properties: { sessionID: 'main' } } });
  assert.match(sent[0].body.parts[0].text, /five/);
});
