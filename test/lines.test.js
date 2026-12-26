import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { onPath } from '../src/files.js';
import { eachLine } from '../src/proc.js';

test('lines end at a newline and nowhere else', async () => {
  const s = new PassThrough();
  const got = [];
  eachLine(s, (l) => got.push(l));
  const bytes = Buffer.from('{"a":"x\u2028y"}\n\né\nlast');
  for (const b of bytes) s.write(Buffer.from([b])); // even one byte at a time
  s.end();
  await new Promise((r) => s.on('end', r));
  assert.deepEqual(got, ['{"a":"x\u2028y"}', '', 'é', 'last']);
});

test('programs inside a project are never picked up as AI apps', { skip: process.platform === 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'twinwork-'));
  const [planted, real] = [path.join(dir, 'node_modules/.bin'), path.join(dir, 'bin')];
  const before = process.env.PATH;
  for (const d of [planted, real]) {
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'someai'), '');
  }
  try {
    process.env.PATH = [planted, real].join(path.delimiter);
    assert.equal(onPath('someai'), path.join(real, 'someai'));
  } finally {
    process.env.PATH = before;
  }
});
