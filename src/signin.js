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
import { launchGroup } from './process-group.js';
import os from 'node:os';

const STATUS_MS = 15_000;
const LOGIN_MS = 10 * 60_000;
const WINDOWS = process.platform === 'win32';

function run(bin, args, env) {
  // npm installs .cmd files on Windows, which only start through the shell. Our arguments are fixed words.
  const shell = WINDOWS && /\.(cmd|bat)$/i.test(bin);
  return launchGroup(bin, args, { cwd: os.homedir(), env, shell });
}

/** { state: 'in' | 'out' | 'unknown', plan }. Never fails. */
export function signedIn({ status, read, env = () => process.env }, bin) {
  const unknown = { state: 'unknown', plan: '' };
  if (!status) return Promise.resolve(unknown);
  return new Promise((resolve) => {
    let out = '';
    const { child, stop, settled } = run(bin, status, env());
    const timer = setTimeout(() => {
      stop();
      resolve(settled.then(() => unknown));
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
      resolve(settled.then(() => found ? { state: found.in ? 'in' : 'out', plan: (found.in && found.plan) || '' } : unknown));
    };
    child.on('error', () => finish(null));
    child.on('close', finish);
  });
}

/** Opens the app's sign-in page. done: whether it says it worked. url(): the same page, for when no browser opened. */
export function signIn({ login, env = () => process.env }, bin, { limit = LOGIN_MS } = {}) {
  const { child, stop, settled } = run(bin, login, env());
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
      resolve(settled.then(() => ok));
    };
    child.on('error', () => finish(false));
    child.on('close', (code) => finish(code === 0));
  });
  return { done, url: () => url, stop };
}
