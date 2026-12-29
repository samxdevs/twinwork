import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import { runTurn } from '../src/proc.js';

const stubborn = "process.on('SIGTERM', () => {}); console.log(process.pid); setTimeout(() => {}, 10000)";
const launcher = `const sub = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(stubborn)}], { stdio: ['ignore', 'pipe', 'ignore'] }); sub.stdout.pipe(process.stdout); setTimeout(() => {}, 10000)`;

async function checkGone(pid) {
  assert.ok(pid > 1);
  for (let i = 0; i < 25; i++) {
    try { process.kill(pid, 0); } catch (e) { if (e.code === 'ESRCH') return; throw e; }
    await wait(20);
  }
  process.kill(pid, 'SIGKILL');
  assert.fail('A program was still running.');
}

test('Stop reaches a grandchild even if it ignores the first request', async () => {
  const stop = new AbortController();
  let pid;
  const turn = runTurn({
    bin: process.execPath, args: ['-e', launcher], signal: stop.signal,
    onLine(line) { pid = Number(line); stop.abort(); },
  });
  await assert.rejects(turn, /Stopped/);
  await checkGone(pid);
});

test('exiting twinwork also stops its app', async () => {
  const child = `import { runTurn } from '${new URL('../src/proc.js', import.meta.url)}';
    runTurn({ bin: process.execPath, args: ['-e', ${JSON.stringify(stubborn)}],
      onLine(line) { console.log(line); process.exit(0); } });`;
  await checkGone(Number(execFileSync(process.execPath, ['--input-type=module', '-e', child])));
});
