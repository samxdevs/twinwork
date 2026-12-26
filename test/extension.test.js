import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const DIR = fileURLToPath(new URL('../extension/', import.meta.url));
const read = (file) => fs.readFileSync(path.join(DIR, file), 'utf8');
const manifest = JSON.parse(read('manifest.json'));
const [pairing, chats] = manifest.content_scripts;

test('every file the manifest and the popup name exists', () => {
  const popup = read(manifest.action.default_popup);
  const files = [
    manifest.background.service_worker,
    ...manifest.background.scripts,
    ...manifest.content_scripts.flatMap((s) => s.js),
    ...Object.values(manifest.icons),
    ...Object.values(manifest.action.default_icon),
    ...[...popup.matchAll(/(?:src|href)="(?!http|#)([^"]+)"/g)].map((m) => m[1]),
  ];
  for (const f of files) assert.ok(fs.existsSync(path.join(DIR, f)), `extension/${f} is missing`);
  for (const [size, file] of Object.entries(manifest.icons)) {
    assert.equal(fs.readFileSync(path.join(DIR, file)).readUInt32BE(16), Number(size), file);
  }
});

test('asks for no more than it needs', () => {
  assert.deepEqual(manifest.permissions, ['storage', 'scripting', 'activeTab']);
  assert.deepEqual(manifest.optional_host_permissions, ['https://*/*']);
  assert.deepEqual(manifest.host_permissions, [...pairing.matches, ...chats.matches]);
  for (const m of chats.matches) assert.match(m, /^https:\/\/[a-z0-9.-]+\/(chat\/?)?\*$/);
});

test('what a site looks like is loaded before the script that uses it', () => {
  assert.deepEqual(chats.js, ['sites.js', 'dom.js', 'content.js']);
});

test('nothing presses a button on a website', () => {
  for (const f of chats.js) assert.doesNotMatch(read(f), /\.click\(|\.submit\(|requestSubmit|new (Keyboard|Mouse|Pointer)Event/, f);
});

test('small edits keep a message ours, bigger ones do not', () => {
  const box = { location: { hostname: 'x' }, twinworkSiteFor: () => ({}), chrome: { runtime: { onMessage: { addListener() {} }, sendMessage: async () => ({}) } } };
  vm.runInNewContext(read('content.js'), box);
  const { stillOurs } = box.twinworkContent;
  const ours = 'claude: please check **src/app.js** and tell me what the header does\n- then stop';
  assert.ok(stillOurs(ours, ours));
  assert.ok(stillOurs(ours, 'claude: please check src/app.js and tell me what the header does\n\nthen stop')); // formatting was applied
  assert.ok(stillOurs(ours, `${ours} thanks`));
  assert.ok(!stillOurs(ours, 'what should I cook tonight?'));
  assert.ok(!stillOurs(ours, `${ours} and also here is a long private question of mine about something else`));
  assert.ok(!stillOurs(ours, ''));
});

/** background.js with a pretend browser around it. */
function background() {
  const area = (data = {}) => ({
    data,
    get: async (k) => structuredClone(k === null ? data : k in data ? { [k]: data[k] } : {}),
    set: async (v) => void Object.assign(data, structuredClone(v)),
    remove: async (k) => void delete data[k],
  });
  const on = {};
  const event = (name) => ({ addListener: (f) => (on[name] = f) });
  const local = area();
  const session = area();
  const chrome = {
    runtime: { id: 'me', getURL: () => 'chrome-extension://me/', getManifest: () => manifest, onMessage: event('message'), onInstalled: event('installed') },
    storage: { local: { ...local, setAccessLevel: async (l) => (on.access = l.accessLevel) }, session },
    tabs: { onRemoved: event('removed'), onUpdated: event('updated') },
    permissions: { onAdded: event('added'), onRemoved: event('dropped') },
  };
  vm.runInNewContext(read('background.js'), { chrome, fetch, URL, AbortController, AbortSignal, setTimeout, console });
  const send = (msg, sender) =>
    new Promise((resolve) => {
      if (!on.message(msg, { id: 'me', ...sender }, resolve)) resolve('ignored');
    });
  return { on, send, local: local.data, session: session.data };
}

test('the background script only does what each page may ask, and keeps the key to itself', async (t) => {
  const asked = [];
  let next = 'hello';
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const route = req.url.replace('/api/web/', '').split('?')[0];
    asked.push(route);
    const known = req.headers.authorization === 'Bearer sesame';
    const answer = { join: { name: 'gemini-web', text: 'welcome' }, next: { text: next }, status: { project: 'demo', paused: false, team: [] } }[route] ?? { ok: true };
    if (route === 'next') next = null;
    res.writeHead(known ? 200 : 401, { 'content-type': 'application/json' });
    res.end(JSON.stringify(known ? answer : { error: 'no' }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;

  const b = background();
  const panel = { url: `${url}/`, tab: { id: 1 }, frameId: 0 };
  const chat = { url: 'https://gemini.google.com/app', tab: { id: 2 }, frameId: 0 };
  const popup = { url: 'chrome-extension://me/popup.html' };
  const plain = (v) => JSON.parse(JSON.stringify(v));
  assert.equal(b.on.access, 'TRUSTED_CONTEXTS');

  const pair = { do: 'pair', token: 'sesame', project: 'demo' };
  for (const from of [chat, popup, { ...panel, frameId: 3 }, { ...panel, id: 'other' }]) assert.equal(await b.send(pair, from), 'ignored');
  await b.send({ ...pair, clicked: false }, panel);
  assert.equal(b.local.panel, undefined, 'a page cannot connect itself');
  assert.deepEqual(plain(await b.send({ ...pair, clicked: true, url: 'http://127.0.0.1:1' }, panel)), { paired: true });
  assert.equal(b.local.panel.url, url, 'the address is the page it came from');

  assert.equal(await b.send({ do: 'panel' }, chat), 'ignored');
  assert.equal(await b.send({ do: 'constructor' }, chat), 'ignored');
  const answers = [await b.send({ do: 'panel' }, popup)];
  answers.push(await b.send({ do: 'join', site: 'gemini-web', label: 'Gemini', path: '/app' }, chat));
  assert.equal(answers[1].text, 'welcome');
  answers.push(await b.send({ do: 'reply', text: 'hi', blocks: [], count: 1 }, chat));
  answers.push(await b.send({ do: 'next' }, chat));
  assert.equal(answers.at(-1).text, 'hello');

  // twinwork hands a message out once, so a reload must get it from here.
  const kept = await b.send({ do: 'hello', path: '/app' }, chat);
  assert.equal(kept.text, 'hello');
  assert.equal((await b.send({ do: 'next' }, chat)).text, 'hello');
  assert.equal(asked.filter((r) => r === 'next').length, 1);
  assert.doesNotMatch(JSON.stringify([...answers, kept]), /sesame/);

  assert.deepEqual(plain(await b.send({ do: 'hello', path: '/app/other' }, chat)), { moved: 'gemini-web' });
  assert.equal(asked.at(-1), 'leave');
  assert.deepEqual(plain(await b.send({ do: 'next' }, chat)), { problem: 'off' });

  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  assert.equal((await b.send({ do: 'join', site: 'x', label: 'X', path: '/' }, chat)).problem, 'gone');
});

test('every listed site is one sites.js knows by name', () => {
  const box = { document: {}, location: { hostname: 'x' } };
  vm.runInNewContext(read('sites.js'), box);
  const hosts = box.twinworkSites.flatMap((s) => [...s.hosts]);
  for (const m of chats.matches) assert.ok(hosts.includes(new URL(m.replace('*', '')).hostname), m);
});
