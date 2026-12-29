import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { inbox } from '../src/format.js';
import { overlaps, Store } from '../src/store.js';

const run = promisify(execFile);
const fresh = () => new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'twinwork-')));
const storeUrl = new URL('../src/store.js', import.meta.url).href;
const inProcess = (root, code) =>
  run(process.execPath, ['--input-type=module', '-e', `import { Store } from ${JSON.stringify(storeUrl)}; const s = new Store(${JSON.stringify(root)}); ${code}`]);

test('a message reaches the other agent once, and never its sender', () => {
  const s = fresh();
  s.send('claude', 'hello');
  assert.deepEqual(s.take('claude'), []);
  assert.deepEqual(s.take('chatgpt').map((m) => m.text), ['hello']);
  assert.deepEqual(s.take('chatgpt'), []);
});

test('a message addressed to one agent stays out of the others\' inboxes', () => {
  const s = fresh();
  s.send('claude', 'just you', { to: 'chatgpt' });
  assert.equal(s.take('gemini').length, 0);
  assert.equal(s.take('chatgpt').length, 1);
});

test('processes writing at once lose nothing and never share an id', async () => {
  const s = fresh();
  await Promise.all(Array.from({ length: 6 }, (_, i) => inProcess(s.root, `for (let n = 0; n < 25; n++) s.send('a${i}', 'm' + n);`)));
  const ids = s.state().messages.map((m) => m.id);
  assert.equal(ids.length, 150);
  assert.equal(new Set(ids).size, 150);
});

test('readers racing for the same mail deliver each message exactly once', async () => {
  const s = fresh();
  for (let i = 0; i < 40; i++) s.send('claude', `m${i}`);
  const outs = await Promise.all(Array.from({ length: 6 }, () => inProcess(s.root, `console.log(JSON.stringify(s.take('chatgpt').map(m => m.id)))`)));
  const ids = outs.flatMap((o) => JSON.parse(o.stdout));
  assert.equal(ids.length, 40);
  assert.equal(new Set(ids).size, 40);
});

test('only one of two agents racing for a task gets it', async () => {
  const s = fresh();
  s.addTasks('claude', [{ title: 'login', files: ['src/login.js'] }]);
  const grab = (who) => inProcess(s.root, `try { s.updateTask('${who}', 1, 'doing'); console.log('won') } catch (e) { console.log(e.message) }`);
  const outs = (await Promise.all([grab('claude'), grab('chatgpt')])).map((o) => o.stdout.trim());
  assert.equal(outs.filter((o) => o === 'won').length, 1, outs.join(' | '));
});

test('starting a task holds its files and finishing it frees them', () => {
  const s = fresh();
  s.addTasks('claude', [{ title: 'api', files: ['src/api'] }]);
  s.updateTask('claude', 1, 'doing');
  assert.match(s.claimForEdit('chatgpt', ['src/api/users.js']), /claude is working on src\/api for task #1/);
  s.updateTask('claude', 1, 'done');
  assert.equal(s.claimForEdit('chatgpt', ['src/api/users.js']), null);
});

test('files claimed by editing are freed at end of turn, deliberate claims are not', () => {
  const s = fresh();
  s.claimForEdit('claude', ['a.js']);
  s.claim('claude', ['b.js']);
  s.releaseAuto('claude');
  assert.equal(s.claimForEdit('chatgpt', ['a.js']), null);
  assert.match(s.claimForEdit('chatgpt', ['b.js']), /claude/);
});

test('claims expire when their owner has been gone for a while', () => {
  const s = fresh();
  const old = new Date(Date.now() - 31 * 60_000);
  fs.writeFileSync(s.log, `${JSON.stringify({ t: 'claim', by: 'claude', paths: ['a.js'], at: old.toISOString() })}\n`);
  s.touch('claude');
  assert.equal(s.state().claims.length, 1);
  fs.utimesSync(path.join(s.seenDir, 'claude'), old, old);
  assert.equal(s.state().claims.length, 0);
});

test('similar names do not count as overlapping', () => {
  assert.ok(overlaps('src/api', 'src/api/users.js'));
  assert.ok(!overlaps('src/api', 'src/api-client.js'));
});

test('paths outside the project are ignored for edits and refused for claims', () => {
  const s = fresh();
  assert.equal(s.claimForEdit('claude', ['/etc/hosts']), null);
  assert.equal(s.state().claims.length, 0);
  assert.throws(() => s.claim('claude', ['../elsewhere']), /outside this project/);
  assert.throws(() => s.claim('claude', ['.']), /not the whole project/);
});

test('a line cut off by a crash does not lose what comes after it', () => {
  const s = fresh();
  s.send('claude', 'one');
  fs.appendFileSync(s.log, '{"t":"msg","id":2,"fr');
  s.send('claude', 'two');
  assert.deepEqual(s.take('chatgpt').map((m) => m.text), ['one', 'two']);
});

test('a lock left by a crashed process is cleared', () => {
  const s = fresh();
  fs.mkdirSync(s.lockDir);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(s.lockDir, old, old);
  s.send('claude', 'still works');
  assert.equal(s.take('chatgpt').length, 1);
  assert.ok(!fs.existsSync(s.lockDir));
});

test('a big backlog is trimmed to the newest messages', () => {
  const s = fresh();
  for (let i = 0; i < 10; i++) s.send('claude', `${i}:${'x'.repeat(3000)}`);
  const text = inbox(s.take('chatgpt'));
  assert.ok(text.length < 9000);
  assert.match(text, /9:xxx/);
  assert.match(text, /older not shown/);
});

test('startup reclaims a dead run but leaves open windows and live runs alone', async () => {
  const s = fresh();
  s.claim('a', ['window']);
  const runUrl = new URL('../src/run.js', import.meta.url).href;
  await inProcess(s.root, `
    import { startRun } from '${runUrl}';
    startRun(s, 'go', { ais: [{ name: 'a', start: () => ({ turn() {
      s.addTasks('a', [{ title: 'work', files: ['file'] }]);
      s.updateTask('a', 1, 'doing');
      s.claim('a', ['other']);
      process.exit(0);
    } }) }] });
  `);
  assert.equal(s.state().tasks.get(1).status, 'doing');
  const { prepare } = await import('../src/init.js');
  const restarted = prepare(s.root);
  assert.deepEqual(restarted.state().claims.map((c) => c.path), ['window']);
  await restarted.withWorkers(['b'], async () => {
    restarted.updateTask('b', 1, 'doing');
    prepare(s.root);
    assert.equal(s.state().tasks.get(1).status, 'doing');
  });
});

test('both switches wait for an in-progress settings change', async () => {
  for (const change of ["s.setOn('b', false)", 's.setPaused(true)']) {
    const s = fresh();
    await inProcess(s.root, `
      import fs from 'node:fs';
      import { spawn } from 'node:child_process';
      fs.mkdirSync(s.lockDir);
      spawn(process.execPath, ['-e', "const fs = require('fs'); setTimeout(() => { fs.writeFileSync(process.argv[1], JSON.stringify({off:['a']})); fs.rmdirSync(process.argv[2]); }, 100)", s.teamFile, s.lockDir]);
      ${change};
    `);
    assert.equal(s.isSwitchedOn('a'), false);
    assert.equal(s.isSwitchedOn('b'), change.includes('Paused'));
    assert.equal(s.paused(), change.includes('Paused'));
  }
});

test('a late tool call cannot reclaim work after the run ended', async () => {
  const s = fresh();
  let finish;
  let late;
  const gate = new Promise((resolve) => { finish = resolve; });
  await s.withWorkers(['a'], async () => {
    s.addTasks('a', [{ title: 'work', files: ['late'] }]);
    late = gate.then(() => s.updateTask('a', 1, 'doing'));
  });
  finish();
  await assert.rejects(late, /run has ended/);
  assert.equal(s.state().tasks.get(1).status, 'todo');
  assert.deepEqual(s.state().claims, []);
});
