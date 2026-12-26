import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import chatgpt from '../src/apps/chatgpt.js';
import claude from '../src/apps/claude.js';
import cursor from '../src/apps/cursor.js';
import { signedIn, signIn } from '../src/signin.js';

const node = process.execPath;
const js = (code) => ['-e', code];
const says = (out, code = 0) => js(`console.log(${JSON.stringify(out)}); process.exitCode = ${code}`);
const ask = (app, out, code) => signedIn({ ...app.account, status: says(out, code) }, node);

// Answers as recorded from Claude Code 2.1.181, Codex 0.180 and Cursor CLI 2026.12.23.
test('each app\'s answer is understood', async () => {
  assert.deepEqual(await ask(claude, '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"pro"}'), { state: 'in', plan: 'Claude Pro' });
  assert.deepEqual(await ask(claude, '{"loggedIn":false,"authMethod":"none"}', 1), { state: 'out', plan: '' });
  assert.deepEqual(await ask(chatgpt, 'Logged in using ChatGPT'), { state: 'in', plan: 'ChatGPT account' });
  assert.deepEqual(await ask(chatgpt, 'Not logged in', 1), { state: 'out', plan: '' });
  assert.deepEqual(await ask(cursor, '{"status":"unauthenticated","isAuthenticated":false}'), { state: 'out', plan: '' });
});

test('an answer we don\'t know, or no answer, is never taken for signed out', async () => {
  const unknown = { state: 'unknown', plan: '' };
  assert.deepEqual(await ask(claude, 'error: unknown command', 1), unknown);
  assert.deepEqual(await ask(chatgpt, 'something new'), unknown);
  assert.deepEqual(await signedIn(claude.account, '/no/such/program'), unknown);
  assert.deepEqual(await signedIn({ login: [] }, node), unknown);
});

test('a key in the environment doesn\'t pass for the user\'s plan', () => {
  process.env.ANTHROPIC_API_KEY = process.env.CODEX_API_KEY = 'x';
  try {
    assert.equal('ANTHROPIC_API_KEY' in claude.account.env(), false);
    assert.equal('CODEX_API_KEY' in chatgpt.account.env(), false);
  } finally {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.CODEX_API_KEY;
  }
});

test('a sign-in gives its page, even in pieces, and says whether it worked', async () => {
  const code = `process.stdout.write('Starting on http://localhost:1455\\nGo to https://auth.example.com/oa'); setTimeout(() => process.stdout.write('uth?state=1\\n'), 60); setTimeout(() => process.exit(0), 250)`;
  const job = signIn({ login: js(code) }, node);
  const seen = new Set();
  const look = setInterval(() => seen.add(job.url()), 10);
  assert.equal(await job.done, true);
  clearInterval(look);
  assert.deepEqual([...seen].filter(Boolean), ['https://auth.example.com/oauth?state=1']);
  assert.equal(await signIn({ login: js('process.exit(1)') }, node).done, false);
});

test('stopping a sign-in also stops what it started', { skip: process.platform === 'win32' }, async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'twinwork-')), 'pid');
  const code = `const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']); require('fs').writeFileSync(${JSON.stringify(file)}, String(c.pid)); setInterval(() => {}, 1000)`;
  const job = signIn({ login: js(code) }, node);
  while (!fs.existsSync(file) || !fs.readFileSync(file, 'utf8')) await new Promise((r) => setTimeout(r, 20));
  job.stop();
  assert.equal(await job.done, false);
  await new Promise((r) => setTimeout(r, 100));
  assert.throws(() => process.kill(Number(fs.readFileSync(file, 'utf8')), 0));
});
