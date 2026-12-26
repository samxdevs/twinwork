import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { apiWorker } from '../src/api.js';
import { inbox } from '../src/format.js';
import { Store } from '../src/store.js';

const KEY = 'sk-very-secret-key';
let ids = 0;
const uses = (name, args = {}) => ({ id: `c${++ids}`, name, args });
const asks = (...toolCalls) => ({ toolCalls });
const says = (text) => ({ text });
const tooLong = () => Object.assign(new Error('This is too long for the model.'), { code: 'too_long' });
const never = () => new Promise(() => {});

/** What the strictest services accept: sides take turns, and every call is answered once, in order. */
function check(messages) {
  let open = [];
  let prev = null;
  for (const m of messages) {
    assert.equal(typeof m.text, 'string');
    if (m.role === 'tool') {
      const call = open.shift();
      assert.deepEqual([m.id, m.name], [call?.id, call?.name], 'a result without its call');
      assert.ok(m.text);
    } else {
      assert.equal(open.length, 0, 'a call without a result');
      if (m.role === 'user') assert.ok(!prev || prev.role === 'assistant', `user after ${prev?.role}`);
      else {
        assert.equal(m.role, 'assistant');
        assert.ok(prev && prev.role !== 'assistant', 'assistant out of turn');
        assert.ok(m.text.trim() || m.toolCalls.length, 'an empty answer in the history');
        if (m.raw) assert.deepEqual(m.raw.calls, m.toolCalls.map((c) => c.id));
        open = [...m.toolCalls];
      }
    }
    prev = m;
  }
  assert.equal(open.length, 0, 'a call without a result');
  assert.ok(prev && prev.role !== 'assistant', 'nothing for the model to answer');
}

function setup(script, { tools = {}, files = {}, key = KEY } = {}) {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'twinwork-')));
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(store.root, file), text);
  const requests = [];
  const calls = [];
  let log = '';
  const chat = async (req) => {
    check(req.messages);
    requests.push(structuredClone({ ...req, signal: null }));
    const step = Array.isArray(script) ? script.shift() : script;
    assert.ok(step, 'one request too many');
    const out = typeof step === 'function' ? await step(req, requests.length) : step;
    if (out instanceof Error) throw out;
    const toolCalls = out.toolCalls ?? [];
    return { text: out.text ?? '', toolCalls, raw: { calls: toolCalls.map((c) => c.id) } };
  };
  const all = { look: () => 'fine', fail: () => 'Error: no such file', ...tools };
  const toolset = () => ({
    specs: Object.keys(all).map((name) => ({ name, description: name, parameters: { type: 'object' } })),
    call: async (name, args, opts) => {
      calls.push([name, args]);
      return all[name](args, opts);
    },
  });
  const ai = { provider: 'p', model: 'm', key, baseUrl: 'http://x' };
  const worker = apiWorker({ ai, root: store.root, name: 'deepseek', store, ask: async () => false, log: (t) => (log += t), chat, toolset });
  return { store, worker, requests, calls, log: () => log, last: () => requests.at(-1).messages };
}

test('runs the tools in order, sends the results and returns the closing words', async () => {
  const s = setup([asks(uses('look', { n: 1 }), uses('look', { n: 2 })), says('All done.')]);
  assert.deepEqual(await s.worker.turn('build it'), { text: 'All done.' });
  assert.deepEqual(s.calls, [['look', { n: 1 }], ['look', { n: 2 }]]);
  assert.deepEqual(s.last().map((m) => m.role), ['user', 'assistant', 'tool', 'tool']);
  const { provider, model, key, baseUrl, tools } = s.requests[0];
  assert.deepEqual([provider, model, key, baseUrl, tools.length], ['p', 'm', KEY, 'http://x', 2]);
});

test('remembers earlier turns', async () => {
  const s = setup([says('one'), says('two')]);
  await s.worker.turn('first');
  await s.worker.turn('second');
  assert.deepEqual(s.last().map((m) => m.text), ['first', 'one', 'second']);
});

test('broken arguments, unknown tools and crashing tools come back as errors', async () => {
  const s = setup([
    asks(uses('look', '{"path": "a'), uses('look', null), uses('fly'), uses('crash')),
    says('ok'),
  ], { tools: { crash: () => { throw new Error('boom'); } } });
  await s.worker.turn('go');
  const [cut, none, unknown, crash] = s.last().slice(2).map((m) => m.text);
  assert.match(cut, /^Error: .*JSON object.*path/);
  assert.match(none, /^Error: .*JSON object/);
  assert.match(unknown, /^Error: .*"fly".*look/);
  assert.equal(crash, 'Error: boom');
  assert.deepEqual(s.calls.map((c) => c[0]), ['crash']);
});

test('an important message keeps the turn going, a routine one does not', async () => {
  const s = setup([
    () => (s.store.send('claude', 'use port 80'), says('done')),
    () => (s.store.send('claude', 'fyi', { quiet: true }), says('done, on port 80')),
  ]);
  assert.equal((await s.worker.turn('go')).text, 'done, on port 80');
  assert.match(s.last().at(-1).text, /use port 80/);
  assert.equal(s.store.peek('deepseek').length, 1);
});

test('two AIs cannot keep each other going forever', async () => {
  const s = setup(() => (s.store.send('claude', 'thanks!'), says('you too')));
  await s.worker.turn('go');
  assert.equal(s.requests.length, 4);
  assert.equal(s.store.peek('deepseek').length, 1); // still there for the next turn
});

test('an empty answer is asked about once', async () => {
  const silent = setup([asks(uses('look')), says(''), says(' \n'), says('hello')]);
  assert.equal((await silent.worker.turn('go')).text, '');
  assert.equal(silent.requests.length, 3);
  assert.match(silent.last().at(-1).text, /fine[\s\S]*was empty/);
  await silent.worker.turn('again');
  assert.equal(silent.last().at(-1).text, 'again');
});

test('a call that keeps failing gets a nudge', async () => {
  const s = setup((_, n) => (n <= 3 ? asks(uses('fail', { a: 1 })) : n === 4 ? asks(uses('fail', { a: 2 })) : says('gave up')));
  await s.worker.turn('go');
  const results = s.last().filter((m) => m.role === 'tool').map((m) => /failing 3 times/.test(m.text));
  assert.deepEqual(results, [false, false, true, false]);
});

test('a turn stops at 80 requests, after a warning, and the next one works', async () => {
  let busy = true;
  const s = setup(() => (busy ? { text: 'working', ...asks(uses('look')) } : says('ok')));
  assert.match((await s.worker.turn('go')).text, /^working\n\n\(Stopped after 80 steps/);
  assert.equal(s.requests.length, 80);
  assert.doesNotMatch(JSON.stringify(s.requests[74].messages), /This turn ends/);
  assert.match(s.requests[75].messages.at(-1).text, /after 5 more answers.*update your task/);
  assert.match(s.last().at(-1).text, /after your next answer/);
  busy = false;
  assert.equal((await s.worker.turn('more')).text, 'ok');
});

test('when it gets too long, old results go first and the team\'s messages stay', async () => {
  const mail = inbox([{ id: 7, at: new Date().toISOString(), from: 'claude', to: null, text: 'the port is 8123' }]);
  const s = setup([
    ...Array.from({ length: 20 }, (_, i) => asks(uses('read', { i }))),
    tooLong,
    says('done'),
  ], { tools: { read: ({ i }) => `${i}:a${'😀'.repeat(2500)}${i === 0 ? `\n\n${mail}` : ''}` } });
  await s.worker.turn('the goal');
  const results = s.last().filter((m) => m.role === 'tool').map((m) => m.text);
  assert.equal(s.last()[0].text, 'the goal');
  assert.ok(results[0].length < 1000);
  assert.match(results[0], /Cut to save space[\s\S]*port is 8123/);
  assert.ok(results.slice(-6).every((t) => t.length > 5000));
  assert.doesNotMatch(JSON.stringify(s.last()), /\\ud[89a-f]/); // no half emoji
});

test('a long session stays within its limit without losing the goal or a message', async () => {
  const mail = (i) => inbox([{ id: i, at: new Date().toISOString(), from: 'claude', to: null, text: `fact ${i}.` }]);
  const s = setup((_, n) => (n % 60 ? asks(uses('write', { i: n, content: 'x'.repeat(9000) })) : says(`report ${n}`)), {
    tools: { write: ({ i }) => (i % 20 === 1 ? `ok\n\n${mail(i)}` : 'y'.repeat(4000)) },
  });
  await s.worker.turn('the goal');
  await s.worker.turn('part two');
  const sizes = s.requests.map((r) => JSON.stringify(r.messages).length);
  assert.ok(Math.max(...sizes) <= 240_000, `${Math.max(...sizes)}`);
  assert.ok(s.last()[0].text.startsWith('the goal\n\n[twinwork] Some of your steps'));
  for (const i of [1, 21, 41, 61, 81, 101]) assert.match(JSON.stringify(s.last()), new RegExp(`fact ${i}\\.`));
  assert.ok(s.last().some((m) => m.text === 'report 60'));
});

test('a giant newest result is cut only as far as needed', async () => {
  const s = setup([asks(uses('read')), says('ok')], { tools: { read: () => 'z'.repeat(400_000) } });
  await s.worker.turn('go');
  assert.ok(s.last()[2].text.length > 19_000 && s.last()[2].text.length < 21_000);
});

test('gives up when it is still too long with nothing left to cut', async () => {
  const s = setup((_, n) => (n < 12 ? asks(uses('read')) : tooLong()), { tools: { read: () => 'z'.repeat(8000) } });
  await assert.rejects(s.worker.turn('go'), /too long for the model/);
  assert.ok(s.requests.length < 25, `${s.requests.length}`);
});

test('stopping during a tool is immediate and keeps what the tool did', async () => {
  let finish;
  const s = setup([asks(uses('slow'), uses('look')), says('back')], { tools: { slow: () => new Promise((r) => (finish = r)) } });
  const ctl = new AbortController();
  s.store.claimForEdit('deepseek', ['a.js']);
  const turn = s.worker.turn('go', { signal: ctl.signal });
  while (!finish) await new Promise(setImmediate);
  ctl.abort();
  await assert.rejects(turn, /^Error: Stopped\.$/);
  assert.equal(s.store.state().claims.length, 0);
  finish('written after all');
  await new Promise(setImmediate);
  assert.equal((await s.worker.turn('again')).text, 'back');
  assert.deepEqual(s.last().slice(2, 4).map((m) => m.text), ['written after all', 'Error: the turn was stopped before this finished.']);
  assert.equal(s.last().at(-1).text, 'again');
  assert.equal(s.calls.length, 1);
});

test('stopping works while the model thinks, before the start, and through close', async () => {
  const s = setup([never, never, says('hi')]);
  const ctl = new AbortController();
  const first = s.worker.turn('one', { signal: ctl.signal });
  setTimeout(() => ctl.abort(), 10);
  await assert.rejects(first, /Stopped/);
  await assert.rejects(s.worker.turn('two', { signal: ctl.signal }), /Stopped/);
  assert.equal(s.requests.length, 1);
  const third = s.worker.turn('three');
  setTimeout(() => (s.worker.close(), s.worker.close()), 10);
  await assert.rejects(third, /Stopped/);
  assert.equal((await s.worker.turn('four')).text, 'hi');
});

test('a problem with the service ends the turn with its message, without the key', async () => {
  const s = setup([new Error('No credit left. Add some.'), new Error(`Wrong key: ${KEY}`), new DOMException('It took too long.', 'TimeoutError'), says('ok')]);
  s.store.claimForEdit('deepseek', ['a.js']);
  await assert.rejects(s.worker.turn('go'), { message: 'No credit left. Add some.' });
  assert.equal(s.store.state().claims.length, 0);
  await assert.rejects(s.worker.turn('go'), { message: 'Wrong key: [key]' });
  await assert.rejects(s.worker.turn('go'), { message: 'It took too long.' });
  assert.equal((await s.worker.turn('go')).text, 'ok');
});

test('the log is readable, short and never has the key', async () => {
  const s = setup([{ text: 'Reading.', ...asks(uses('read', { path: '.env' })) }, says(`It is ${KEY}`)], { tools: { read: () => `${'a'.repeat(190)}${KEY}${'b'.repeat(9000)}` } });
  assert.equal((await s.worker.turn('go')).text, 'It is [key]');
  assert.match(s.log(), /> go\nReading\.\n-> read \{"path":"\.env"\}\n<- a+/);
  assert.ok(s.log().length < 600);
  assert.doesNotMatch(s.log(), /sk-/);
});

test('shows as active while it waits for a slow model, and not after', async (t) => {
  let beat;
  t.mock.method(globalThis, 'setInterval', (fn, ms) => (beat = { fn, ms, id: 'beat' }));
  const clear = t.mock.method(globalThis, 'clearInterval', () => {});
  const s = setup([() => {
    const seen = path.join(s.store.seenDir, 'deepseek');
    assert.ok(fs.existsSync(seen)); // before the request
    fs.rmSync(seen);
    beat.fn();
    assert.ok(fs.existsSync(seen));
    fs.rmSync(s.store.seenDir, { recursive: true });
    beat.fn(); // must not throw: nothing could catch it
    return says('ok');
  }]);
  await s.worker.turn('go');
  assert.ok(beat.ms <= 60_000);
  assert.equal(clear.mock.calls.at(-1).arguments[0], beat);
});

test('the system prompt has the job, the team rules and the project\'s own instructions', async () => {
  const system = async (files, prepare = () => {}) => {
    const s = setup([says('ok')], { files });
    prepare(s.store.root);
    await s.worker.turn('go');
    assert.ok(s.requests[0].system.includes(s.store.root));
    return s.requests[0].system;
  };
  const both = await system({ 'AGENTS.md': 'Use tabs.', 'CLAUDE.md': 'Use spaces.' });
  assert.match(both, /no network[\s\S]*You are "deepseek"[\s\S]*come from the project[\s\S]*Use tabs\./);
  assert.ok(both.includes(new Date().toDateString()));
  assert.doesNotMatch(both, /Use spaces/);
  assert.match(await system({ 'AGENTS.md': ' \n', 'CLAUDE.md': 'Use spaces.' }), /Use spaces/);
  assert.ok((await system({ 'AGENTS.md': 'x'.repeat(100_000) })).length < 25_000);
  assert.doesNotMatch(await system({}), /AGENTS\.md/);

  const secret = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'twinwork-')), 'secret');
  fs.writeFileSync(secret, 'my-password');
  if (process.platform !== 'win32') assert.doesNotMatch(await system({}, (root) => fs.symlinkSync(secret, path.join(root, 'AGENTS.md'))), /my-password/);
});

test('whatever happens, every history sent is valid', async () => {
  for (let seed = 1; seed <= 25; seed++) {
    let x = seed;
    const random = (n) => (x = (x * 48271) % 2147483647) % n;
    let ctl;
    const s = setup(() => {
      const r = random(20);
      if (r === 0) return ctl.abort(), never();
      if (r === 1) return tooLong();
      if (r === 2) return new Error('offline');
      if (r === 3) return says('');
      if (r === 4) return s.store.send('claude', 'hey'), says('done');
      if (r === 5) return says('done');
      return asks(...Array.from({ length: 1 + random(3) }, () => uses(['read', 'fail', 'nope', 'stop'][random(12) && random(3)] ?? 'stop', random(9) ? {} : 'x')));
    }, { tools: {
      read: () => 'r'.repeat(random(40_000)) + (random(4) ? '' : `\n\n${inbox([{ id: 1, at: new Date().toISOString(), from: 'claude', text: 'hi' }])}`),
      stop: () => (ctl.abort(), 'late'),
    } });
    for (let n = 0; n < 6; n++) {
      ctl = new AbortController();
      await s.worker.turn(`turn ${n}`, { signal: ctl.signal }).catch((e) => assert.match(e.message, /^(Stopped\.|offline|This is too long for the model\.)$/));
    }
    assert.ok(s.requests.length > 6);
    assert.ok(s.last()[0].text.startsWith('turn 0'));
  }
});
