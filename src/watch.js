import fs from 'node:fs';
import { HUMAN } from './store.js';

const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code, s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const COLORS = [33, 32, 35, 34, 31, 93, 92, 95, 94, 91];
const seen = [];
export function who(name) {
  if (name === HUMAN) return paint(36, 'you'.padEnd(12));
  if (!seen.includes(name)) seen.push(name);
  return paint(COLORS[seen.indexOf(name) % COLORS.length], name.padEnd(12));
}
export const dim = (s) => paint(2, s);

export function render(e) {
  const at = dim(new Date(e.at).toLocaleTimeString([], { hour12: false }));
  switch (e.t) {
    case 'msg':
      return `${at} ${who(e.from)} ${e.to ? dim(`to ${e.to === HUMAN ? 'you' : e.to}: `) : ''}${e.quiet ? dim(e.text) : e.text}`;
    case 'claim':
      return `${at} ${who(e.by)} ${dim(`${e.auto ? 'editing' : 'holding'} ${e.paths.join(', ')}`)}`;
    default:
      return null;
  }
}

/** Print new log lines as they land. Returns a function that prints what's left and stops. */
export function follow(store, { last = 0, print = console.log } = {}) {
  let seen = store.events().length;
  if (last) store.events().map(render).filter(Boolean).slice(-last).forEach((l) => print(l));
  let size = -1;
  const tick = () => {
    const now = fs.statSync(store.log, { throwIfNoEntry: false })?.size ?? 0;
    if (now === size) return;
    size = now;
    const events = store.events();
    if (events.length < seen) seen = 0; // log was cleared
    for (const e of events.slice(seen)) {
      const line = render(e);
      if (line) print(line);
    }
    seen = events.length;
  };
  const timer = setInterval(tick, 250);
  return () => {
    clearInterval(timer);
    tick();
  };
}
