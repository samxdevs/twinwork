import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

process.env.TWINWORK_CONFIG = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'twinwork-')), 'config');
const { removeAI, saveAI, savedAIs, secret } = await import('../src/config.js');
const file = (n) => path.join(process.env.TWINWORK_CONFIG, n);

test('added AIs are kept with their key, readable only by the user', async () => {
  const ai = await saveAI({ provider: 'deepseek', model: 'deepseek-chat', key: 'sk-secret' });
  assert.equal(ai.name, 'deepseek');
  assert.equal(savedAIs()[0].key, 'sk-secret');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file('ais.json')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(process.env.TWINWORK_CONFIG).mode & 0o777, 0o700);
  }
});

test('names stay unique, readable, and clear of the apps', async () => {
  assert.equal((await saveAI({ provider: 'deepseek', model: 'deepseek-reasoner', key: 'k' })).name, 'deepseek-api');
  assert.equal((await saveAI({ provider: 'deepseek', model: 'org/DeepSeek V4', key: 'k' })).name, 'deepseek-v4');
  assert.equal((await saveAI({ provider: 'deepseek', model: 'org/DeepSeek V4', key: 'k' })).name, 'deepseek-2');
  await assert.rejects(saveAI({ name: 'claude', provider: 'x', model: 'y' }), /already taken/);
  await assert.rejects(saveAI({ name: 'human', provider: 'x', model: 'y' }), /already taken/);
  await assert.rejects(saveAI({ name: 'No Spaces', provider: 'x', model: 'y' }), /small letters/);
});

test('forgetting an AI deletes its key from disk', () => {
  removeAI('deepseek');
  assert.ok(!fs.readFileSync(file('ais.json'), 'utf8').includes('sk-secret'));
  assert.throws(() => removeAI('nobody'), /no added AI/);
});

test('secrets are long, separate, and stay the same', () => {
  assert.equal(secret('panel'), secret('panel'));
  assert.notEqual(secret('panel'), secret('extension'));
  assert.ok(secret('panel').length >= 32);
});
