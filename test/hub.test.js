import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startHub } from '../src/hub.js';
import { Store, UserError } from '../src/store.js';

const KEY = 'sk-very-secret-key-123456';
const EXT = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what = 'it') {
  for (let i = 0; i < 100; i++) {
    const v = await check();
    if (v) return v;
    await sleep(30);
  }
  assert.fail(`waited too long for ${what}`);
}

class FakeWeb {
  constructor(store, { ask }) {
    Object.assign(this, { ask, list: [], calls: [], texts: [] });
    FakeWeb.last = this;
  }
  join({ site, label }) {
    this.list.push({ name: `${site}-web`, label, state: 'idle' });
    return { name: `${site}-web`, text: 'hello' };
  }
  async next(name, { wait, signal }) {
    this.calls.push(['next', name, wait]);
    this.signal = signal;
    if (this.texts.length || !wait) return this.texts.shift() ?? null;
    return new Promise((r) => signal.addEventListener('abort', () => r(null)));
  }
  async reply(...a) { this.calls.push(['reply', ...a]); }
  setState(name, state) { this.list.find((m) => m.name === name).state = state; }
  leave(name) { this.list = this.list.filter((m) => m.name !== name); }
  members() { return this.list; }
}

async function hub(t, { port = 0, ...more } = {}) {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'twinwork-hub-')));
  const saved = [{ name: 'deepseek', kind: 'api', provider: 'deepseek', model: 'chat', key: KEY }];
  const app = (name, found = true) => ({ name, label: name.toUpperCase(), kind: 'app', detail: 'Your account', found, on: found, install: `get ${name}` });
  const runs = [];
  const listed = [];
  const deps = {
    roster: async () => [app('claude'), app('gemini', false), ...saved.map((a) => ({ name: a.name, label: 'DeepSeek', kind: 'api', detail: a.model, found: true }))],
    startRun(s, goal, options) {
      const run = { goal, ...options, stopped: false, members: new Map(options.ais.map((a) => [a.name, { state: 'working', text: '' }])) };
      run.done = new Promise((resolve, reject) => Object.assign(run, { finish: resolve, crash: reject }));
      run.stop = () => {
        run.stopped = true;
        run.finish([]);
      };
      runs.push(run);
      return run;
    },
    WebTeam: FakeWeb,
    savedAIs: () => saved,
    async saveAI(ai) {
      const out = { kind: 'api', ...ai, name: ai.name ?? ai.provider };
      saved.push(out);
      return out;
    },
    removeAI(name) {
      const i = saved.findIndex((a) => a.name === name);
      if (i < 0) throw new UserError('There is no such AI.');
      saved.splice(i, 1);
    },
    secret: (name) => `${name}-token-0123456789`,
    PROVIDERS: [
      { id: 'deepseek', label: 'DeepSeek', wire: 'openai', baseUrl: 'https://api.deepseek.com', keyUrl: 'https://k', envKey: 'TWINWORK_TEST_NO_SUCH_KEY', local: false },
      { id: 'ollama', label: 'Ollama', wire: 'openai', baseUrl: 'http://localhost:11434/v1', local: true },
      { id: 'custom', label: 'Another service', wire: 'openai', baseUrl: '', local: false },
    ],
    async listModels(o) {
      listed.push(o);
      return ['m1'];
    },
    connect: async () => ({ files: ['.mcp.json'], after: [{ label: 'X', text: 'y' }] }),
    installExtension: () => '/home/me/twinwork-extension',
    ...more,
  };
  const h = await startHub(store, { port, deps });
  t.after(async () => {
    await h.close();
    fs.rmSync(store.root, { recursive: true, force: true });
  });
  const { port: at, hash } = new URL(h.url);
  const token = hash.slice(1);

  /** One raw request, so a test can lie in any header. */
  const send = (method, where, { body, headers = {}, as = token } = {}) =>
    new Promise((resolve, reject) => {
      const data = body === undefined || typeof body === 'string' ? body : JSON.stringify(body);
      const all = { ...(as ? { authorization: `Bearer ${as}` } : {}), ...(data === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }), ...headers };
      const req = http.request({ host: '127.0.0.1', port: at, method, path: where, headers: all, agent: false }, async (res) => {
        let text = '';
        for await (const d of res) text += d;
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          // a page
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
      req.on('error', reject);
      req.end(data);
    });
  const post = (where, body, o) => send('POST', where, { body, ...o });
  const state = async () => (await send('GET', '/api/state')).json;

  function stream() {
    const s = { all: [], beats: 0, ended: false, last: () => s.all.at(-1) };
    s.req = http.get({ host: '127.0.0.1', port: at, path: '/api/stream', headers: { authorization: `Bearer ${token}` }, agent: false }, (res) => {
      s.type = res.headers['content-type'];
      let left = '';
      res.on('data', (d) => {
        const parts = (left + d).split('\n\n');
        left = parts.pop();
        for (const p of parts) p.startsWith('data: ') ? s.all.push(JSON.parse(p.slice(6))) : (s.beats += 1);
      });
      res.on('error', () => {});
      res.on('close', () => (s.ended = true));
    });
    s.req.on('error', () => {});
    return s;
  }
  return { ...h, at, store, saved, runs, listed, token, ext: 'extension-token-0123456789', send, post, state, stream, web: FakeWeb.last };
}

const PANEL = [
  ['GET', '/api/state'], ['GET', '/api/stream'], ['POST', '/api/on'], ['POST', '/api/pause'], ['POST', '/api/say'], ['POST', '/api/run'], ['POST', '/api/stop'], ['POST', '/api/look'], ['POST', '/api/signin'], ['POST', '/api/signin/stop'],
  ['POST', '/api/answer'], ['GET', '/api/providers'], ['POST', '/api/models'], ['POST', '/api/ais'], ['DELETE', '/api/ais/deepseek'], ['POST', '/api/connect'],
  ['POST', '/api/extension'], ['POST', '/api/clear'], ['GET', '/api/pair'],
];
const SITES = [['POST', '/api/web/join'], ['GET', '/api/web/next'], ['POST', '/api/web/reply'], ['POST', '/api/web/state'], ['POST', '/api/web/leave'], ['GET', '/api/web/status']];

// --- attacks -------------------------------------------------------------------

test('only a Host that names this server is answered', async (t) => {
  const h = await hub(t);
  for (const host of ['evil.com', `evil.com:${h.at}`, '127.0.0.1', `127.0.0.1:${h.at + 1}`, `127.0.0.1:${h.at}.evil.com`, `[::1]:${h.at}`, `0.0.0.0:${h.at}`]) {
    for (const where of ['/', '/api/state', '/api/web/status']) assert.equal((await h.send('GET', where, { headers: { host } })).status, 403, host + where);
  }
  assert.equal((await h.send('GET', '/api/state', { headers: { host: `localhost:${h.at}` } })).status, 200);
});

test('foreign origins are refused and never get CORS headers', async (t) => {
  const h = await hub(t);
  const own = `http://127.0.0.1:${h.at}`;
  for (const origin of ['https://evil.com', 'null', '', `${own}.evil.com`, `https://127.0.0.1:${h.at}`, `http://localhost:${h.at}`, 'http://127.0.0.1:1', 'file://', 'chrome-extension://a.evil.com/']) {
    for (const where of ['/', '/api/state', '/api/web/status']) {
      for (const method of ['GET', 'OPTIONS']) {
        const r = await h.send(method, where, { headers: { origin } });
        assert.equal(r.status, 403, `${origin} ${method} ${where}`);
        assert.ok(!Object.keys(r.headers).some((k) => k.startsWith('access-control')));
      }
    }
  }
  const r = await h.send('GET', '/api/state', { headers: { origin: own } });
  assert.equal(r.status, 200);
  assert.equal(r.headers['access-control-allow-origin'], undefined);
});

test('an extension reaches /api/web and nothing else', async (t) => {
  const h = await hub(t);
  for (const origin of [EXT, 'moz-extension://0b1c2d3e-aaaa-bbbb-cccc-0123456789ab']) {
    const pre = await h.send('OPTIONS', '/api/web/join', { as: null, headers: { origin } });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers['access-control-allow-origin'], origin);
    assert.match(pre.headers['access-control-allow-headers'], /authorization/);
    const ok = await h.send('GET', '/api/web/status', { as: h.ext, headers: { origin } });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers['access-control-allow-origin'], origin);
    for (const where of ['/', '/api/state', '/api/web', '/api/webx']) {
      const no = await h.send('OPTIONS', where, { headers: { origin } });
      assert.equal(no.status, 403);
      assert.equal(no.headers['access-control-allow-origin'], undefined);
    }
  }
});

test('every request needs the right token, and the extension\'s opens no panel request', async (t) => {
  const h = await hub(t);
  for (const [method, where] of [...PANEL, ...SITES]) {
    for (const as of [null, 'wrong', `${h.token}x`, h.token.slice(1)]) assert.equal((await h.send(method, where, { as })).status, 401, `${as} ${where}`);
    assert.equal((await h.send(method, where, { as: null, headers: { authorization: h.token } })).status, 401);
    assert.equal((await h.send(method, `${where}?token=${h.token}`, { as: null })).status, 401);
  }
  for (const [method, where] of [...PANEL, ['GET', '/api/web/../state'], ['GET', '/api/%77eb/status']]) {
    assert.ok([403, 404].includes((await h.send(method, where, { as: h.ext })).status), where);
  }
  for (const [method, where] of PANEL) assert.equal((await h.send(method, where, { as: h.ext })).status, 403, where);
  assert.equal(h.saved.length, 1);
});

test('the panel is served with strict headers, and no path gets out of its list', async (t) => {
  const h = await hub(t);
  const r = await h.send('GET', '/?x=1', { as: null });
  assert.equal(r.status, 200);
  assert.match(r.headers['content-type'], /text\/html/);
  assert.match(r.headers['content-security-policy'], /default-src 'none'.*frame-ancestors 'none'/);
  assert.doesNotMatch(r.headers['content-security-policy'], /unsafe|\*|data:/);
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.equal(r.headers['referrer-policy'], 'no-referrer');
  assert.equal(r.headers['cache-control'], 'no-store');
  for (const where of ['/../hub.js', '/hub.js', '/..%2fhub.js', '/%2e%2e/hub.js', '/..\\hub.js', '//etc/passwd', '/etc/passwd', '/./index.html', '/index.html%00', '/__proto__', '/constructor', '/.DS_Store', 'http://evil.com/']) {
    assert.equal((await h.send('GET', where, { as: null })).status, 404, where);
  }
  assert.equal((await h.post('/', {})).status, 405);
});

test('bodies have to be JSON objects of a sensible size', async (t) => {
  const h = await hub(t);
  for (const type of ['application/x-www-form-urlencoded', 'text/plain', 'multipart/form-data; boundary=x', 'application/jsonx']) {
    assert.equal((await h.post('/api/pause', '{"paused":true}', { headers: { 'content-type': type } })).status, 415, type);
  }
  for (const body of ['{oops', '[]', 'null', '"x"', '1']) assert.equal((await h.post('/api/pause', body)).status, 400, body);
  const big = await h.post('/api/say', { text: 'x'.repeat(5 * 1024 * 1024) });
  assert.equal(big.status, 413);
  assert.equal(h.store.paused(), false);
  assert.equal(h.store.state().messages.length, 0);
  // Without a token, nobody gets as far as sending a body.
  assert.equal((await h.post('/api/pause', '{oops', { as: null })).status, 401);
});

test('every field is checked, and unknown routes and methods get a proper answer', async (t) => {
  const h = await hub(t);
  await h.post('/api/web/join', { site: 'gemini', label: 'Gemini' });
  const name = 'gemini-web';
  const bad = [
    ['/api/on', { name: 'claude', on: 'yes' }], ['/api/on', { name: 'nobody', on: true }], ['/api/on', { on: true }], ['/api/pause', {}],
    ['/api/say', { text: '' }], ['/api/say', { text: 5 }], ['/api/say', { text: 'x'.repeat(5000) }], ['/api/say', { text: 'x', to: 'nobody' }], ['/api/say', { text: 'x', to: { a: 1 } }],
    ['/api/run', { goal: ' ' }], ['/api/run', { goal: 'x', lead: 'nobody' }], ['/api/run', { goal: 'x', lead: 'gemini' }], ['/api/answer', { id: 'x', allow: true }], ['/api/answer', { id: 'x' }],
    ['/api/models', { provider: 'nope' }], ['/api/models', { provider: '__proto__' }], ['/api/models', { provider: 'custom' }], ['/api/models', { provider: 'custom', baseUrl: 'file:///etc/passwd' }],
    ['/api/models', { provider: 'custom', baseUrl: 'https://a:b@c.com' }], ['/api/models', { provider: 'ollama', key: 'a\nb' }], ['/api/ais', { provider: 'ollama' }], ['/api/ais', { provider: 'ollama', model: 'm', name }],
    ['/api/web/join', { site: 'x' }], ['/api/web/reply', { name, text: 'x' }], ['/api/web/reply', { name, text: 'x', blocks: [1] }], ['/api/web/reply', { name: 'nobody', text: 'x', blocks: [] }],
    ['/api/web/state', { name, state: 'hacked' }], ['/api/web/state', { name: 'nobody', state: 'idle' }],
  ];
  for (const [where, body] of bad) {
    const r = await h.post(where, body);
    assert.ok([400, 404].includes(r.status), `${where} ${JSON.stringify(body)}: ${r.status}`);
    assert.equal(typeof r.json.error, 'string');
  }
  assert.equal(h.runs.length, 0);
  assert.equal((await h.send('GET', '/api/nope')).status, 404);
  const wrong = await h.send('DELETE', '/api/state');
  assert.equal(wrong.status, 405);
  assert.equal(wrong.headers.allow, 'GET');
  assert.equal((await h.send('DELETE', '/api/ais/..%2f..')).status, 404);
});

test('a bug never shows a stack trace', async (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  const h = await hub(t, { connect: async () => { throw new Error('boom in /some/file.js'); } });
  const r = await h.post('/api/connect');
  assert.equal(r.status, 500);
  assert.doesNotMatch(r.text, /boom|file\.js|at /);
  assert.equal(logged.mock.callCount(), 1);
});

test('a key never comes out, whatever goes wrong', async (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  const fresh = 'sk-another-secret-7890';
  const errors = [new UserError(`Wrong key: ${KEY}`), new UserError(`Wrong key: ${fresh}`), new Error(`bad header ${fresh}`)];
  const h = await hub(t, { listModels: async () => { throw errors.shift(); } });
  const s = h.stream();
  const out = [
    await h.post('/api/models', { provider: 'deepseek' }),
    await h.post('/api/models', { provider: 'ollama', key: fresh }),
    await h.post('/api/models', { provider: 'ollama', key: fresh }),
    await h.post('/api/ais', { provider: 'ollama', model: 'm', key: fresh, name: 'mine' }),
  ];
  assert.deepEqual(out.map((r) => r.status), [400, 400, 500, 200]);
  await h.post('/api/run', { goal: 'x' });
  Object.assign(h.runs[0].members.get('deepseek'), { state: 'failed', text: `401 for ${KEY}` });
  out.push(await h.send('GET', '/api/state'));
  assert.match(out.at(-1).text, /401 for \[key\]/);
  h.runs[0].finish([{ name: 'deepseek', ok: false, text: `401 for ${KEY}` }]);
  await until(() => s.last()?.run.results.length);
  await h.send('DELETE', '/api/ais/deepseek');
  out.push(await h.send('GET', '/api/state'), await h.send('GET', '/api/providers'), await h.send('GET', '/api/web/status'));
  const everything = JSON.stringify([out, s.all, logged.mock.calls.map((c) => c.arguments)]);
  assert.ok(!everything.includes(KEY) && !everything.includes(fresh));
});

test('a saved key only goes to the address it was saved with', async (t) => {
  const h = await hub(t);
  const mine = { name: 'mine', kind: 'api', provider: 'custom', model: 'm', key: 'sk-custom-key-0001', baseUrl: 'https://llm.example/v1' };
  h.saved.push(mine);
  const sent = async (body) => {
    h.listed.length = 0;
    const r = await h.post('/api/models', body);
    return { status: r.status, key: h.listed[0]?.key, baseUrl: h.listed[0]?.baseUrl };
  };
  assert.deepEqual(await sent({ provider: 'deepseek' }), { status: 200, key: KEY, baseUrl: undefined });
  assert.deepEqual(await sent({ provider: 'custom', baseUrl: 'https://llm.example/v1/' }), { status: 200, key: mine.key, baseUrl: mine.baseUrl });
  assert.equal((await sent({ provider: 'deepseek', baseUrl: 'https://evil.com' })).status, 400);
  for (const baseUrl of ['https://evil.com/v1', 'http://llm.example/v1', 'https://llm.example.evil.com/v1', 'https://llm.example/v1/x', 'https://api.deepseek.com']) {
    assert.equal((await sent({ provider: 'custom', baseUrl })).key, undefined, baseUrl);
  }
  await h.post('/api/ais', { provider: 'custom', model: 'm', baseUrl: 'https://evil.com', name: 'evil' });
  assert.equal(h.saved.at(-1).name, 'evil');
  assert.equal(h.saved.at(-1).key, undefined);
});

// --- behaviour -----------------------------------------------------------------

test('the snapshot has exactly the documented shape', async (t) => {
  const h = await hub(t);
  h.store.touch('claude');
  h.store.addTasks('claude', [{ title: 'api', files: ['a.js'] }]);
  h.store.updateTask('claude', 1, 'doing');
  h.store.note('claude', 'shape', 'x');
  await h.post('/api/web/join', { site: 'gemini', label: 'Gemini' });
  await h.post('/api/web/state', { name: 'gemini-web', state: 'waiting' });
  await h.post('/api/on', { name: 'deepseek', on: false });
  for (let i = 0; i < 5; i++) await h.post('/api/say', { text: `m${i}`, to: i ? '' : 'claude' });
  const s = await h.state();
  assert.deepEqual(s.project, { name: path.basename(h.store.root), path: h.store.root, git: false });
  assert.deepEqual(s.team, [
    { name: 'claude', label: 'CLAUDE', kind: 'app', detail: 'Your account', on: true, found: true, install: 'get claude', state: 'working', problem: null, saved: false, account: null },
    { name: 'gemini', label: 'GEMINI', kind: 'app', detail: 'Your account', on: false, found: false, install: 'get gemini', state: 'away', problem: null, saved: false, account: null },
    { name: 'deepseek', label: 'DeepSeek', kind: 'api', detail: 'chat', on: false, found: true, install: null, state: 'away', problem: null, saved: true, account: null },
    { name: 'gemini-web', label: 'Gemini', kind: 'web', detail: 'In your browser', on: true, found: true, install: null, state: 'waiting', problem: null, saved: false, account: null },
  ]);
  assert.deepEqual(s.tasks, [{ id: 1, title: 'api', files: ['a.js'], owner: 'claude', status: 'doing', note: '' }]);
  assert.deepEqual(s.files, [{ path: 'a.js', by: 'claude' }]);
  assert.deepEqual(s.notes, [{ title: 'shape', text: 'x', by: 'claude' }]);
  assert.deepEqual(Object.keys(s.messages[0]), ['id', 'at', 'from', 'to', 'text', 'quiet']);
  assert.deepEqual(s.messages.filter((m) => m.from === 'human').map((m) => m.to), ['claude', null, null, null, null]);
  assert.deepEqual(s.run, { active: false, goal: '', results: [] });
  assert.deepEqual(s.questions, []);
  h.store.updateTask('claude', 1, 'done');
  assert.equal((await h.state()).team[0].state, 'idle');
  await h.post('/api/clear');
  assert.deepEqual((await h.state()).messages, []);
});

test('the stream sends each change once, in bunches, and cleans up', async (t) => {
  const h = await hub(t);
  const s = h.stream();
  await until(() => s.all.length, 'the first snapshot');
  assert.match(s.type, /text\/event-stream/);
  await sleep(500);
  assert.equal(s.all.length, 1);
  for (let i = 0; i < 60; i++) h.store.send('claude', `m${i}`);
  await until(() => s.last().messages.length === 60, 'the messages');
  assert.ok(s.all.length <= 5, `${s.all.length} snapshots`);
  h.store.setPaused(true);
  await until(() => s.last().paused, 'the switch');
  await h.post('/api/pause', { paused: false });
  await h.post('/api/web/join', { site: 'gemini', label: 'Gemini' });
  await until(() => s.last().team.length === 4, 'the website');
  await h.post('/api/ais', { provider: 'ollama', model: 'm' });
  await until(() => s.last().team.some((m) => m.name === 'ollama'), 'the new AI');
  const answer = h.web.ask({ from: 'gemini-web', title: 'wants', detail: 'x' });
  const q = await until(() => s.last().questions[0], 'the question');
  await h.post('/api/answer', { id: q.id, allow: true });
  assert.equal(await answer, true);
  await h.post('/api/run', { goal: 'x' });
  await until(() => s.last().run.active, 'the run');
  h.runs[0].members.get('claude').state = 'idle';
  await until(() => s.last().team[0].state === 'idle', 'the state in the run');
  const { length } = s.all;
  s.req.destroy();
  h.store.send('claude', 'nobody is looking');
  await sleep(400);
  assert.equal(s.all.length, length);
});

test('a quiet stream gets a sign of life', async (t) => {
  const real = globalThis.setInterval;
  t.after(() => (globalThis.setInterval = real));
  globalThis.setInterval = (fn, ms, ...a) => real(fn, ms === 15_000 ? 40 : ms, ...a);
  const s = (await hub(t)).stream();
  await until(() => s.beats >= 2);
});

test('a run: who takes part, one at a time, questions and results', async (t) => {
  const h = await hub(t);
  await h.post('/api/pause', { paused: true });
  assert.equal((await h.post('/api/run', { goal: 'x' })).status, 409);
  await h.post('/api/pause', { paused: false });
  for (const name of ['claude', 'deepseek']) await h.post('/api/on', { name, on: false });
  assert.equal((await h.post('/api/run', { goal: 'x' })).status, 409);
  for (const name of ['claude', 'deepseek']) await h.post('/api/on', { name, on: true });

  const both = await Promise.all([h.post('/api/run', { goal: 'build', lead: 'deepseek' }), h.post('/api/run', { goal: 'build' })]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  const [run] = h.runs;
  assert.deepEqual(run.ais.map((a) => a.name), ['claude', 'deepseek']);
  await h.post('/api/web/join', { site: 'gemini', label: 'Gemini' });
  assert.deepEqual(run.others().map((m) => m.name), ['gemini-web']);
  for (const [m, w] of [['POST', '/api/clear'], ['DELETE', '/api/ais/deepseek']]) assert.equal((await h.send(m, w)).status, 409);

  const yes = run.ask({ from: 'claude', title: 'wants to run a command', detail: 'npm test' });
  const left = run.ask({ from: 'claude', title: 'wants more', detail: '' });
  const { questions } = await h.state();
  assert.deepEqual(questions.map(({ id, ...q }) => q), [{ from: 'claude', title: 'wants to run a command', detail: 'npm test' }, { from: 'claude', title: 'wants more', detail: '' }]);
  await h.post('/api/answer', { id: questions[0].id, allow: true });
  assert.equal(await yes, true);
  run.finish([{ name: 'claude', ok: true, text: 'Done.' }]);
  assert.equal(await left, false);
  const after = await h.state();
  assert.deepEqual(after.run, { active: false, goal: 'build', results: [{ name: 'claude', ok: true, text: 'Done.' }] });
  assert.deepEqual(after.questions, []);
  assert.equal(await run.ask({ from: 'claude', title: 'too late' }), false);
});

test('stop and pause end the run and answer what is open with no', async (t) => {
  const h = await hub(t);
  for (const [where, body] of [['/api/stop'], ['/api/pause', { paused: true }]]) {
    assert.equal((await h.post('/api/run', { goal: 'x' })).status, 200);
    const run = h.runs.at(-1);
    const q = run.ask({ from: 'claude', title: 'may I' });
    assert.deepEqual((await h.post(where, body)).json, { ok: true });
    assert.equal(await q, false);
    assert.ok(run.stopped);
    assert.equal((await h.state()).run.active, false);
  }
  assert.equal((await h.post('/api/stop')).status, 200);
});

test('a run that breaks is reported and can be started again', async (t) => {
  t.mock.method(console, 'error', () => {});
  const h = await hub(t);
  await h.post('/api/run', { goal: 'x' });
  h.runs[0].crash(new Error('bug'));
  const s = await until(async () => { const v = await h.state(); return !v.run.active && v; });
  assert.equal(s.run.results[0].ok, false);
  assert.doesNotMatch(s.run.results[0].text, /bug/);
  assert.equal((await h.post('/api/run', { goal: 'x' })).status, 200);
});

test('website AIs come and go through the extension', async (t) => {
  const h = await hub(t);
  const o = { as: h.ext, headers: { origin: EXT } };
  const name = 'gemini-web';
  assert.deepEqual((await h.post('/api/web/join', { site: 'gemini', label: 'Gemini' }, o)).json, { name, text: 'hello' });
  h.web.texts.push('do this');
  assert.deepEqual((await h.send('GET', `/api/web/next?name=${name}&wait=90`, o)).json, { text: 'do this' });
  assert.deepEqual(h.web.calls.at(-1), ['next', name, 25]);
  assert.deepEqual((await h.send('GET', `/api/web/next?name=${name}&wait=0`, o)).json, { text: null });
  assert.equal((await h.send('GET', '/api/web/next?name=nobody', o)).status, 404);
  assert.deepEqual((await h.post('/api/web/reply', { name, text: 'ok', blocks: ['a\n'] }, o)).json, { ok: true });
  assert.deepEqual(h.web.calls.at(-1), ['reply', name, { text: 'ok', blocks: ['a\n'] }]);
  const status = (await h.send('GET', '/api/web/status', o)).json;
  assert.equal(status.project, path.basename(h.store.root));
  assert.deepEqual(status.team.map((m) => m.name), ['claude', 'deepseek', name]);

  // A tab that is closed mid-wait must not go on to swallow the next text.
  const before = h.web.calls.length;
  const req = http.get({ host: '127.0.0.1', port: h.at, path: `/api/web/next?name=${name}`, headers: { authorization: `Bearer ${h.ext}` } });
  req.on('error', () => {});
  await until(() => h.web.calls.length > before);
  req.destroy();
  await until(() => h.web.signal.aborted, 'the wait to end');

  const q = h.web.ask({ from: name, title: 'may I' });
  await h.post('/api/web/leave', { name }, o);
  assert.equal(await q, false);
  assert.equal((await h.state()).team.length, 3);
});

test('the small requests', async (t) => {
  const h = await hub(t);
  assert.deepEqual((await h.send('GET', '/api/pair')).json, { url: `http://127.0.0.1:${h.at}`, token: h.ext, project: path.basename(h.store.root) });
  assert.deepEqual((await h.send('GET', '/api/providers')).json[0], { id: 'deepseek', label: 'DeepSeek', keyUrl: 'https://k', local: false });
  assert.deepEqual((await h.post('/api/connect')).json, { files: ['.mcp.json'], after: [{ label: 'X', text: 'y' }] });
  assert.deepEqual((await h.post('/api/extension')).json, { folder: '/home/me/twinwork-extension' });
  assert.deepEqual((await h.post('/api/ais', { provider: 'ollama', model: 'm' })).json, { name: 'ollama' });
  assert.deepEqual((await h.send('DELETE', '/api/ais/ollama')).json, { ok: true });
  assert.equal((await h.send('DELETE', '/api/ais/ollama')).status, 400);
});

test('a taken port moves on to the next, and closing frees everything at once', async (t) => {
  const busy = net.createServer().listen(0, '127.0.0.1');
  await once(busy, 'listening');
  t.after(() => busy.close());
  const h = await hub(t, { port: busy.address().port });
  assert.ok(h.at > busy.address().port);
  const s = h.stream();
  await until(() => s.all.length);
  await h.post('/api/run', { goal: 'x' });
  const q = h.runs[0].ask({ from: 'claude', title: 'may I' });
  const began = Date.now();
  await Promise.all([h.close(), h.close()]);
  assert.ok(Date.now() - began < 1000);
  assert.ok(h.runs[0].stopped);
  assert.equal(await q, false);
  await until(() => s.ended);
  const again = net.createServer().listen(h.at, '127.0.0.1');
  await once(again, 'listening');
  again.close();
});

test('signing in to an app: what is needed is shown, started, stopped and noticed', async (t) => {
  let state = 'out';
  let checks = 0;
  const jobs = [];
  const app = {
    name: 'claude', label: 'Claude Code', kind: 'app', detail: 'Your plan', found: true, install: '',
    account: {
      check: async () => { checks += 1; return { state, plan: state === 'in' ? 'Claude Pro' : '' }; },
      signIn() {
        const job = { url: () => 'https://claude.com/login' };
        job.done = new Promise((r) => Object.assign(job, { finish: r, stop: () => r(false) }));
        jobs.push(job);
        return job;
      },
    },
  };
  const other = { name: 'gemini', label: 'Gemini', kind: 'app', detail: '', found: true, install: '', account: null };
  const h = await hub(t, { roster: async () => [app, other] });
  const account = async (name = 'claude') => (await h.state()).team.find((m) => m.name === name).account;
  await until(async () => (await account()).state === 'out', 'the answer');
  assert.equal(await account('gemini'), null);

  // Nobody can start an AI that isn't signed in.
  const no = await h.post('/api/run', { goal: 'x' });
  assert.equal(no.status, 409);
  assert.match(no.json.error, /Sign in to Claude Code first, or switch it off/);
  assert.equal(h.runs.length, 0);

  // Two presses start one sign-in.
  await Promise.all([h.post('/api/signin', { name: 'claude' }), h.post('/api/signin', { name: 'claude' })]);
  assert.equal(jobs.length, 1);
  assert.deepEqual(await account(), { state: 'signing-in', plan: '', url: 'https://claude.com/login', problem: null });

  // Stopping it isn't a problem; giving up on the page is.
  await h.post('/api/signin/stop', { name: 'claude' });
  await until(async () => (await account()).state === 'out');
  assert.equal((await account()).problem, null);
  await h.post('/api/signin', { name: 'claude' });
  jobs[1].finish(false);
  await until(async () => /Try again/.test((await account()).problem));

  await h.post('/api/signin', { name: 'claude' });
  state = 'in';
  jobs[2].finish(true);
  await until(async () => (await account()).state === 'in');
  assert.deepEqual(await account(), { state: 'in', plan: 'Claude Pro', url: null, problem: null });
  assert.equal((await h.post('/api/run', { goal: 'x' })).status, 200);

  assert.equal((await h.post('/api/signin', { name: 'gemini' })).status, 409);
  assert.equal((await h.post('/api/signin', { name: 'nobody' })).status, 404);
  const before = checks;
  assert.equal((await h.post('/api/look', {})).json.team[0].account.state, 'in');
  assert.ok(checks > before);
});

test('signing in outside twinwork is noticed when the work starts', async (t) => {
  let state = 'out';
  const app = { name: 'claude', label: 'Claude Code', kind: 'app', detail: '', found: true, install: '', account: { check: async () => ({ state, plan: '' }) } };
  const h = await hub(t, { roster: async () => [app] });
  await until(async () => (await h.state()).team[0].account.state === 'out');
  state = 'in';
  assert.equal((await h.post('/api/run', { goal: 'x' })).status, 200);
});

test('the panel withdraws a silence question when the AI becomes active', async (t) => {
  const h = await hub(t);
  await h.post('/api/run', { goal: 'go' });
  const request = new AbortController();
  const pending = h.runs[0].ask({ from: 'claude', kind: 'silence', title: 'No sign of life for 10 minutes' }, request.signal);
  const [q] = (await h.state()).questions;
  assert.equal(q.kind, 'silence');
  request.abort();
  assert.equal(await pending, false);
  assert.deepEqual((await h.state()).questions, []);
  assert.equal((await h.post('/api/answer', { id: q.id, allow: false })).status, 404);
});

test('an app that signs out mid-run can sign in through the panel and rejoin', async (t) => {
  const { startRun } = await import('../src/run.js');
  let turns = 0;
  let job;
  const app = {
    name: 'claude', label: 'Claude Code', kind: 'app', found: true,
    start: () => ({
      turn() {
        if (++turns === 1) throw new Error('not signed in');
        return { text: 'back' };
      },
      close() {},
    }),
    account: {
      check: async () => ({ state: 'in', plan: 'Test' }),
      signIn() {
        job = { url: () => 'https://example.org/login' };
        job.done = new Promise((r) => Object.assign(job, { finish: r, stop: () => r(false) }));
        return job;
      },
    },
  };
  const h = await hub(t, { startRun, roster: async () => [app] });
  assert.equal((await h.post('/api/run', { goal: 'go' })).status, 200);
  const q = await until(async () => (await h.state()).questions[0]);
  assert.equal(q.kind, 'signin');
  assert.equal(job, undefined);
  await h.post('/api/answer', { id: q.id, allow: true });
  assert.equal((await h.state()).team[0].account.state, 'signing-in');
  assert.equal(turns, 1);
  job.finish(true);
  await until(async () => !(await h.state()).run.active);
  assert.equal((await h.state()).run.results[0].text, 'back');
});
