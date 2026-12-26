import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { acpWorker } from '../src/acp.js';
import { Store, UserError } from '../src/store.js';

const AGENT = fileURLToPath(new URL('fixtures/acp-agent.mjs', import.meta.url));
const cleanUp = [];
afterEach(async () => {
  for (const fn of cleanUp.splice(0)) await fn();
});

function setUp({ mode = '', answer = false, env } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'twinwork-acp-')));
  const root = path.join(base, 'project');
  fs.mkdirSync(root);
  const store = new Store(root);
  const questions = [];
  let log = '';
  const worker = acpWorker({
    bin: process.execPath, args: [AGENT, mode], env, root, name: 'gemini', store,
    ask: async (q) => {
      questions.push(q);
      return typeof answer === 'function' ? answer(q) : answer;
    },
    log: (t) => { log += t; },
  });
  cleanUp.push(async () => {
    await worker.close();
    fs.rmSync(base, { recursive: true, force: true });
  });
  const turn = (steps, opts) => worker.turn(`STEPS${JSON.stringify(steps)}`, opts);
  const permit = async (toolCall, options) => JSON.parse((await turn([['permission', toolCall, ...(options ? [options] : [])]])).text);
  return { base, root, store, worker, turn, permit, questions, log: () => log, at: (p) => path.join(root, p) };
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const chosen = (optionId) => ({ outcome: 'selected', optionId });
const edit = (...paths) => ({ kind: 'edit', title: 'edit', locations: paths.map((p) => ({ path: p })) });
const waitFor = async (fn) => {
  for (let i = 0; i < 200 && !fn(); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(fn());
};

test('one process and one session for every turn, with our tool server in it', async () => {
  const { turn, root } = setUp();
  const one = JSON.parse((await turn([['env']])).text);
  const two = JSON.parse((await turn([['env']])).text);
  assert.equal(one.pid, two.pid);
  assert.equal(two.prompts, 2);
  assert.deepEqual(one.session, {
    cwd: root,
    mcpServers: [{ name: 'twinwork', command: process.execPath, args: [`${root}/.twinwork/runtime/cli.js`, 'mcp', '--as', 'gemini'], env: [] }],
  });
});

test('instructions go in the first prompt only', async () => {
  const { worker } = setUp({ mode: 'echo' });
  assert.match((await worker.turn('first')).text, /^You are "gemini"[^]*\n\nfirst$/);
  assert.equal((await worker.turn('second')).text, 'second');
});

test('the closing words are what was said after the last tool call', async () => {
  const { turn } = setUp();
  const tool = (id, u = 'tool_call') => ['raw', { sessionUpdate: u, toolCallId: id, title: 'x' }];
  assert.equal((await turn([['say', 'a'], ['say', 'b']])).text, 'ab');
  assert.equal((await turn([['say', 'a', 'm1'], ['say', 'b', 'm2']])).text, 'a\n\nb');
  assert.equal((await turn([['say', 'before'], tool('1'), ['say', 'All '], tool('1', 'tool_call_update'), ['say', 'done']])).text, 'All done');
  assert.equal((await turn([['say', 'Finished.'], tool('2')])).text, 'Finished.');
  assert.match((await turn([['say', 'Half'], ['finish', 'max_tokens']])).text, /^Half\n\nIt stopped early/);
  assert.equal((await turn([['say', 'odd\u2028line']])).text, 'odd\u2028line');
});

test('our own tools are always allowed, look-alikes are not', async () => {
  const { permit, questions } = setUp();
  for (const title of ['twinwork_team_status', 'mcp__twinwork__send_message', 'mcp_twinwork_add_tasks', 'team_status (twinwork MCP Server)']) {
    assert.deepEqual(await permit({ title, kind: 'other' }), chosen('always'), title);
  }
  assert.equal(questions.length, 0);
  for (const call of [
    { title: 'twinwork_team_status', kind: 'execute' },
    { title: 'twinwork_team_status; rm -rf /', kind: 'other' },
    { title: 'send_message (slack MCP Server)', kind: 'other' },
    { title: 'send_message', kind: 'other' },
    { title: 'twinwork_team_status', name: 'shell', kind: 'other' },
  ]) assert.deepEqual(await permit(call), chosen('no'), JSON.stringify(call));
  assert.equal(questions.length, 5);
});

test('an edit is allowed once and claims every file until the turn ends', async () => {
  const { turn, store, at, questions } = setUp();
  let during;
  const claim = store.releaseAuto.bind(store);
  store.releaseAuto = (n) => {
    during = store.state().claims.map((c) => c.path).sort();
    claim(n);
  };
  const call = { ...edit(at('a.js')), content: [{ type: 'diff', path: at('b.js'), newText: '' }] };
  assert.deepEqual(JSON.parse((await turn([['permission', call]])).text), chosen('once'));
  assert.deepEqual(during, ['a.js', 'b.js']);
  assert.deepEqual(store.state().claims, []);
  assert.equal(questions.length, 0);
  assert.ok(Date.now() - store.lastSeen('gemini') < 5000);
});

test('an edit to a file someone holds is rejected and the AI is told why', async () => {
  const { permit, store, at, questions } = setUp({ answer: true });
  store.claim('claude', ['a.js']);
  assert.deepEqual(await permit(edit(at('b.js'), at('a.js'))), chosen('no'));
  assert.match(store.take('gemini').at(-1).text, /claude is working on a\.js/);
  assert.equal(questions.length, 0);
});

test('details from earlier updates count when the request only has an id', async () => {
  const { turn, store, at } = setUp({ answer: true });
  store.claim('claude', ['a.js']);
  const { text } = await turn([['raw', { sessionUpdate: 'tool_call', toolCallId: 'x', ...edit(at('a.js')), status: 'pending' }], ['permission', { toolCallId: 'x' }]]);
  assert.deepEqual(JSON.parse(text), chosen('no'));
});

test('everything else is the person\'s decision', async () => {
  const { permit, questions, at, base, root } = setUp({ answer: (q) => q.title === 'wants to run a command' });
  fs.symlinkSync(base, at('out'));
  fs.symlinkSync(path.join(base, 'not-there'), at('dangling'));
  assert.deepEqual(await permit({ kind: 'execute', title: 'Harmless', rawInput: { command: 'npm\u202e test' } }), chosen('once'));
  assert.deepEqual(questions.at(-1), { from: 'gemini', title: 'wants to run a command', detail: 'npm\\u{202e} test' });
  const no = async (call, title) => {
    assert.deepEqual(await permit(call), chosen('no'));
    assert.equal(questions.at(-1).title, title);
  };
  await no({ kind: 'fetch', title: 'x', rawInput: { url: 'https://example.com' } }, 'wants to use the internet');
  await no(edit(path.join(base, 'x')), 'wants to change a file outside the project');
  await no(edit(at('out/x')), 'wants to change a file outside the project');
  await no(edit(at('dangling')), 'wants to change a file outside the project');
  await no(edit(root), 'wants to change a file outside the project');
  await no(edit(at('.git/hooks/pre-commit')), 'wants to change a settings file');
  await no({ kind: 'edit', title: 'no path' }, 'wants to use a tool');
  await no({ kind: 'read', title: 'x', locations: [{ path: '/etc/passwd' }] }, 'wants to read outside the project');
  const before = questions.length;
  assert.deepEqual(await permit({ kind: 'read', title: 'x', locations: [{ path: at('a.js') }] }), chosen('once'));
  assert.equal(questions.length, before);
  assert.deepEqual(await permit({ kind: 'other', title: 'x' }, [{ optionId: 'y', kind: 'allow_once', name: 'Yes' }]), { outcome: 'cancelled' });
});

test('an app that edits without asking still claims the file', async () => {
  const { turn, store, at } = setUp();
  store.claim('claude', ['a.js']);
  const going = { sessionUpdate: 'tool_call', toolCallId: 'x', ...edit(at('a.js')), status: 'in_progress' };
  await turn([['raw', going], ['raw', { sessionUpdate: 'tool_call_update', toolCallId: 'x', status: 'completed' }]]);
  assert.match(store.take('gemini').at(-1).text, /in use/);
  // Announced first, asked about afterwards: it was stopped, so it must not be told it edited the file.
  await turn([['raw', going], ['permission', { toolCallId: 'x' }], ['raw', { sessionUpdate: 'tool_call_update', toolCallId: 'x', status: 'failed' }]]);
  assert.deepEqual(store.take('gemini').map((m) => /blocked/.test(m.text)), [true]);
});

test('files are read and written through us, inside the project only', async () => {
  const { turn, store, at, base } = setUp();
  const call = async (method, params) => JSON.parse((await turn([['call', method, params]])).text);
  const write = (p, content = 'x') => call('fs/write_text_file', { path: p, content });
  assert.deepEqual(await write(at('new/a.txt'), '1\n2\n3\n'), {});
  assert.deepEqual(await call('fs/read_text_file', { path: at('new/a.txt') }), { content: '1\n2\n3\n' });
  assert.deepEqual(await call('fs/read_text_file', { path: at('new/a.txt'), line: 2, limit: 1 }), { content: '2\n' });
  assert.equal((await call('fs/read_text_file', { path: at('nope') })).code, -32002);

  fs.writeFileSync(path.join(base, 'secret'), 'secret');
  fs.symlinkSync(base, at('out'));
  fs.symlinkSync(path.join(base, 'made'), at('dangling'));
  for (const p of [path.join(base, 'made'), at('../made'), at('out/made'), at('dangling')]) assert.equal((await write(p)).code, -32602, p);
  assert.equal((await call('fs/read_text_file', { path: at('out/secret') })).code, -32602);
  assert.ok(!fs.existsSync(path.join(base, 'made')));

  assert.match((await write(at('.git/hooks/pre-commit'))).message, /said no/);
  store.claim('claude', ['new']);
  assert.match((await write(at('new/a.txt'))).message, /claude is working on new/);
  assert.equal(fs.readFileSync(at('new/a.txt'), 'utf8'), '1\n2\n3\n');
  assert.equal((await call('terminal/create', { command: 'ls' })).code, -32601);
});

test('signing in, versions and failures are explained', async () => {
  const bare = () => new RegExp(`Sign in first: run \`${path.basename(process.execPath)}\` once in a terminal\\.$`);
  await assert.rejects(setUp({ mode: 'signed-out' }).turn([]), (e) => e instanceof UserError && bare().test(e.message));
  await assert.rejects(setUp({ mode: 'future' }).turn([]), /doesn't work with this version/);
  await assert.rejects(setUp().turn([['fail', { code: 429, message: 'Internal error', data: { details: 'Out of quota' } }]]), /Internal error: Out of quota/);
  const { root, store } = setUp();
  await assert.rejects(acpWorker({ bin: '/nope/kimi', root, name: 'k', store, ask: async () => false }).turn('x'), /Couldn't start kimi/);
});

test('a crash gives the useful part of the error, and the next turn starts afresh', async () => {
  const { turn } = setUp();
  await assert.rejects(turn([['die', '/x/y.js:3\n    throw e\n    ^\n\nError: Out of disk\n    at foo (y.js:3:1)\n\nNode.js v24.0.0']]), (e) => /Error: Out of disk$/.test(e.message));
  assert.equal(JSON.parse((await turn([['env']])).text).prompts, 1);
});

test('aborting settles quickly, answers open questions and leaves the session usable', async () => {
  const { turn, questions, store, at } = setUp({ answer: () => new Promise(() => {}) });
  const { pid } = JSON.parse((await turn([['env']])).text);
  const stop = new AbortController();
  const going = turn([['permission', { kind: 'execute', title: 'sleep' }], ['hang']], { signal: stop.signal });
  await waitFor(() => questions.length);
  store.claimForEdit('gemini', [at('a.js')]);
  const at0 = Date.now();
  stop.abort();
  await assert.rejects(going, /^Error: Stopped\.$/);
  assert.ok(Date.now() - at0 < 1000);
  assert.deepEqual(store.state().claims, []);
  assert.equal(JSON.parse((await turn([['env']])).text).pid, pid);
  await assert.rejects(turn([], { signal: AbortSignal.abort() }), /Stopped/);
});

test('aborting works while the app is still starting', async () => {
  const { turn } = setUp({ mode: 'silent' });
  await assert.rejects(turn([], { signal: AbortSignal.timeout(100) }), /Stopped/);
});

test('an app that ignores a stop is ended, and can take a turn again', async () => {
  const { turn, at } = setUp({ mode: 'stubborn' });
  const stop = new AbortController();
  const going = turn([['file', at('pid')], ['hang']], { signal: stop.signal });
  await waitFor(() => fs.existsSync(at('pid')) && fs.readFileSync(at('pid'), 'utf8'));
  stop.abort();
  await assert.rejects(going, /Stopped/);
  const pid = Number(fs.readFileSync(at('pid'), 'utf8'));
  assert.ok(!alive(pid));
  assert.notEqual(JSON.parse((await turn([['env']])).text).pid, pid);
});

test('close stops the app and everything it started, and settles the turn', async () => {
  const { turn, worker, at } = setUp();
  const { pid } = JSON.parse((await turn([['env']])).text);
  const child = Number((await turn([['child']])).text);
  assert.ok(alive(pid) && alive(child));
  const going = turn([['file', at('busy')], ['hang']]);
  going.catch(() => {});
  await waitFor(() => fs.existsSync(at('busy')));
  await worker.close();
  await worker.close();
  await assert.rejects(going, /Stopped/);
  await waitFor(() => !alive(pid) && !alive(child));
  await assert.rejects(turn([]), /Stopped/);
});

test('the log has the traffic but no credentials', async () => {
  const secrets = ['sk-abcdefghijklmnopqrstuv', 'AIzaSyA1234567890abcdefghijk', 'plainvalue99', 'odd!value!in!env', 'bearervalue123'];
  const { turn, log } = setUp({ env: { ...process.env, MY_API_KEY: secrets[3] } });
  await turn([['say', `${secrets[0]} ${secrets[1]} {"apiKey": "${secrets[2]}"} ${secrets[3]} Authorization: Bearer ${secrets[4]}`]]);
  assert.match(log(), /^> .*"initialize"/m);
  assert.match(log(), /^< .*agent_message_chunk/m);
  for (const s of secrets) assert.ok(!log().includes(s), s);
});
