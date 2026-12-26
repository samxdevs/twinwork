// Signing in to the AI apps. Each app does it itself, in the user's browser, on
// its own company's page. We only start it and ask whether it worked: twinwork
// never sees a password, and never reads the files an app keeps its login in.
//
// An app that supports this has:
//   account: {
//     login: ['auth', 'login'],          // arguments that open the sign-in page
//     status: ['auth', 'status'],        // optional: arguments that say whether someone is signed in
//     read: ({ code, out }) => ({ in: true, plan: 'Claude Pro' }) or null if it can't tell,
//     env: () => ({ ... }),              // optional: the same environment the app gets when it works for us
//   }
import { spawn } from 'node:child_process';
import os from 'node:os';

const STATUS_MS = 15_000;
const LOGIN_MS = 10 * 60_000;
const WINDOWS = process.platform === 'win32';

function run(bin, args, env) {
  // npm installs .cmd files on Windows, which only start through the shell. Our arguments are fixed words.
  const shell = WINDOWS && /\.(cmd|bat)$/i.test(bin);
  // Its own process group, so that stopping it also stops whatever it started.
  const child = spawn(shell ? `"${bin}"` : bin, args, { cwd: os.homedir(), env, shell, detached: !WINDOWS, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.on('error', () => {}); // it doesn't have to read
  const stop = () => {
    try {
      if (WINDOWS) spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true });
      else process.kill(-child.pid);
    } catch {
      // it has already gone
    }
  };
  return { child, stop };
}

/** { state: 'in' | 'out' | 'unknown', plan }. Never fails. */
export function signedIn({ status, read, env = () => process.env }, bin) {
  const unknown = { state: 'unknown', plan: '' };
  if (!status) return Promise.resolve(unknown);
  return new Promise((resolve) => {
    let out = '';
    const { child, stop } = run(bin, status, env());
    const timer = setTimeout(() => {
      stop();
      resolve(unknown);
    }, STATUS_MS);
    child.stdin.end();
    for (const s of [child.stdout, child.stderr]) s.on('data', (d) => (out += d));
    const finish = (code) => {
      clearTimeout(timer);
      let found = null;
      try {
        found = code === null ? null : read({ code, out });
      } catch {
        // not the answer we know
      }
      resolve(found ? { state: found.in ? 'in' : 'out', plan: (found.in && found.plan) || '' } : unknown);
    };
    child.on('error', () => finish(null));
    child.on('close', finish);
  });
}

/** Opens the app's sign-in page. done: whether it says it worked. url(): the same page, for when no browser opened. */
export function signIn({ login, env = () => process.env }, bin, { limit = LOGIN_MS } = {}) {
  const { child, stop } = run(bin, login, env());
  let out = '';
  let url = null;
  const done = new Promise((resolve) => {
    const timer = setTimeout(stop, limit);
    // Its input stays open: some apps give up when they can't ask for a code.
    for (const s of [child.stdout, child.stderr]) {
      s.on('data', (d) => {
        if (url) return;
        out = (out + d).slice(-20_000);
        // Only once the whole address is in, so with something after it.
        url = out.match(/https:\/\/[^\s"'<>\x1b]+(?=[\s"'<>\x1b])/g)?.find((u) => /auth|login|device|activate/i.test(u)) ?? null;
      });
    }
    const finish = (ok) => {
      clearTimeout(timer);
      resolve(ok);
    };
    child.on('error', () => finish(false));
    child.on('close', (code) => finish(code === 0));
  });
  return { done, url: () => url, stop };
}
