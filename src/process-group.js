import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { currentRun } from './store.js';

const windows = process.platform === 'win32';
const running = new Set();
const GRACE_MS = 1000;

// No time to wait on process.exit(), including a second Ctrl+C.
process.on('exit', () => {
  for (const force of running) force();
});

function signal(pid, how) {
  try {
    process.kill(pid, how);
    return true;
  } catch {
    return false;
  }
}

// Some tools start their own process group. Find those before their parent exits.
function separateGroups(pid) {
  const { stdout } = spawnSync('/bin/ps', ['-axo', 'pid=,ppid=,pgid='], { encoding: 'utf8', timeout: 500 });
  if (!stdout) return [];
  const rows = stdout.trim().split('\n').map((s) => s.trim().split(/\s+/).map(Number));
  const family = new Set([pid]);
  for (const parent of family) {
    for (const [child, ppid] of rows) if (ppid === parent && child > 1) family.add(child);
  }
  return rows.filter(([child, , group]) => family.has(child) && group !== pid).map(([child]) => child);
}

export function launchGroup(bin, args, { cwd, env, shell = false }) {
  if (currentRun()) env = { ...env, TWINWORK_RUN: currentRun() };
  const child = spawn(shell ? `"${bin}"` : bin, args, { cwd, env, shell, detached: !windows, windowsHide: true });
  child.stdin.on('error', () => {}); // an app can exit before reading
  const { pid } = child;
  // Never signal group 0 (our own) or -1 (every allowed process).
  if (!Number.isSafeInteger(pid) || pid <= 1) return { child, stop() {}, settled: Promise.resolve() };

  let finish;
  const settled = new Promise((resolve) => { finish = resolve; });
  let timer;
  let others = [];
  function send(force) {
    if (windows) {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const taskkill = path.join(process.env.SystemRoot, 'System32', 'taskkill.exe');
      const result = spawnSync(taskkill, ['/pid', String(pid), '/t', ...(force ? ['/f'] : [])], { windowsHide: true, timeout: 1500 });
      if (force && result.status !== 0) child.kill();
    } else {
      const how = force ? 'SIGKILL' : 'SIGTERM';
      signal(-pid, how);
      for (const id of others) signal(id, how);
    }
  }
  function complete() {
    clearTimeout(timer);
    running.delete(force);
    finish();
  }
  function force() {
    send(true);
    complete();
  }
  function stop() {
    if (!timer && running.has(force)) {
      if (!windows && child.exitCode === null && child.signalCode === null) others = separateGroups(pid);
      send(false);
      timer = setTimeout(force, GRACE_MS);
    }
    return settled;
  }
  running.add(force);
  child.once('exit', () => {
    // A grandchild may ignore TERM and close all its pipes. Keep the timer
    // even after 'close' until the group itself is gone.
    if (windows || (!signal(-pid, 0) && !others.some((id) => signal(id, 0)))) complete();
    else stop();
  });
  return { child, stop, settled };
}
