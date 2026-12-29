// `twinwork run "goal"`: a team of AIs on one goal. One AI plans. The others
// start when there is something for them, so nobody burns their plan waiting,
// and anyone is woken again when a message or a task needs them.
import fs from 'node:fs';
import path from 'node:path';
import { inbox, status } from './format.js';
import { attemptTurn } from './retry.js';
import { watchSilence } from './silence.js';
import { currentRun, Store } from './store.js';

const POLL_MS = 300;
// A website AI may be waiting for the person to press send, and they may have gone home.
const WEB_PATIENCE_MS = 10 * 60_000;

const teamList = (team) => team.map((t) => `- ${t.name}: ${t.label}${t.note ? `. ${t.note}` : ''}`).join('\n');

const lead = (goal, team) => `The user wants this done:

${goal}

${team.length ? `Your team:\n${teamList(team)}

You are planning. Look at the project, then split the work with add_tasks into tasks that touch different files, and suggest an owner for each so everyone gets a fair share. Put anything two of you rely on, such as an API shape, in share_note before you add the tasks: teammates start as soon as a task appears. Then do your own tasks. If you finish before the others, stop. You will be woken when they are done.` : 'You are working alone. Do it, check that it works, and finish with a short summary for the user.'}`;

const join = (goal, planner, board) => `The user wants your team to do this:

${goal}

${planner} planned the work and you are one of the team. This is where things stand:

${board}

Take the tasks suggested for you, then any that nobody has. If something in the plan looks wrong, tell ${planner} now. When your tasks are done, stop. You will be woken if someone needs you.`;

const offer = (t) => `Task #${t.id} "${t.title}" is still open. Please do it now, or tell the team why you can't.`;
const unfinished = (t) => `Task #${t.id} "${t.title}" is still marked as yours and in progress. Finish it, or mark it blocked or todo and say why.`;
const finalCheck = 'Every task is done. Check that the combined result works, run the tests if there are any, fix small problems, and finish with a short summary for the user. If you have checked all of it already, just give the summary.';

// An app gets time to acknowledge cancellation and stop its children.
// Never wait forever for a missing reply from a broken connector.
async function cancellable(work, signal, cancelMs) {
  let timer;
  let cancel;
  const cancelled = new Promise((_, reject) => {
    cancel = () => { timer = setTimeout(reject, cancelMs, signal.reason); };
    signal.addEventListener('abort', cancel, { once: true });
  });
  try {
    return await Promise.race([work(), cancelled]);
  } finally {
    signal.removeEventListener('abort', cancel);
    clearTimeout(timer);
  }
}

export function startRun(store, goal, {
  ais, lead: leadName, maxTurns = 8, extra = {}, others = () => [],
  signIn = (ai) => ai.account.signIn(), retryMs = [2000, 5000, 10000],
  ask, interactive = !!ask, quietMs = 10 * 60_000, idleMs = 30 * 60_000, cancelMs = 5000,
}) {
  const logs = path.join(store.dir, 'run');
  fs.mkdirSync(logs, { recursive: true });

  const members = new Map();
  for (const ai of ais) {
    fs.writeFileSync(path.join(logs, `${ai.name}.log`), '');
    store.take(ai.name); // mail from an earlier run isn't about this goal
    members.set(ai.name, { ai, state: 'idle', text: '', turns: 0, worker: null, stop: null, asked: false, seen: new Set() });
  }
  let planner = members.get(leadName) ?? members.values().next().value;
  let stopped = false;
  let cleanupError;
  let checked = false;
  const turns = new Set();

  const all = () => [...members.values()];
  const usable = (m) => m.state !== 'failed' && store.isOn(m.ai.name);
  const working = () => all().some((m) => m.state === 'working');
  const website = () => others().filter((w) => store.isOn(w.name));
  const available = (name) => (members.has(name) ? usable(members.get(name)) : website().some((w) => w.name === name));

  async function close(m) {
    const worker = m.worker;
    m.worker = null;
    await worker?.close();
  }

  async function leave(m, why) {
    await close(m);
    m.left = true;
    store.freeWorker(m.ai.name);
    // Quiet: anyone waiting for a reply hears it, nobody is woken just for this.
    store.send('twinwork', `${m.ai.name} ${why} and won't reply. Carry on without them.`, { quiet: true });
    if (m === planner) planner = all().find((other) => other !== m && usable(other)) ?? planner;
  }

  function begin(m, prompt) {
    m.left = false;
    m.state = 'working';
    m.turns += 1;
    m.stop = new AbortController();
    const { name } = m.ai;
    const { signal } = m.stop;
    m.watch = watchSilence({
      name, stop: m.stop, ask: ask ?? (() => false), interactive, quietMs, idleMs,
      lastSeen: () => m.ai.kind === 'api' ? 0 : store.lastSeen(name),
    });
    // Workers persist across turns, so callbacks must use the current clock.
    const activity = () => m.watch.activity();
    const log = (text) => {
      activity();
      fs.appendFileSync(path.join(logs, `${name}.log`), text);
    };
    const turn = Promise.resolve().then(async () => {
      try {
        const work = () => attemptTurn(m, prompt, { store, goal, retryMs, signIn, interactive }, async (input) => {
          if (!m.worker) {
            const worker = await m.ai.start({
              root: store.root, name, extra: extra[name] ?? [], store, log, activity, signal, ask: (q) => m.watch.ask(q),
            });
            if (signal.aborted) {
              await worker.close();
              throw signal.reason;
            }
            m.worker = worker;
          }
          return m.worker.turn(input, { signal });
        });
        const { text } = await cancellable(work, signal, cancelMs);
        signal.throwIfAborted();
        if (text) m.text = text;
        m.state = 'idle';
      } catch (e) {
        if (stopped) {
          m.state = 'idle';
        } else if (signal.reason?.name === 'AbortError') {
          await leave(m, 'was switched off');
          m.state = 'idle';
        } else {
          m.text = (signal.reason ?? e).message;
          await leave(m, 'stopped because of a problem');
          m.state = 'failed';
        }
      } finally {
        m.watch.close();
        store.releaseAuto(name);
        turns.delete(turn);
      }
    });
    turns.add(turn);
    // A failed cleanup must not leave the scheduler waiting for this turn.
    turn.catch((error) => {
      cleanupError ??= error;
      stopped = true;
    });
  }

  /** The next thing for an AI that is free, or null. */
  function nextFor(m, s) {
    const { name } = m.ai;
    const firstTime = m.turns === 0;
    if (m === planner && !m.asked) {
      m.asked = true;
      if (!s.tasks.size) {
        const team = [
          ...all().filter((x) => x !== m && usable(x)).map((x) => ({ name: x.ai.name, label: `${x.ai.label}${x.ai.kind === 'api' ? `, ${x.ai.detail}` : ''}` })),
          ...website().map((w) => ({ ...w, note: 'In a browser tab, so slower: give it small tasks that stand on their own' })),
        ];
        return lead(goal, team);
      }
    }

    const mail = Store.unread(s, name).some((x) => !x.quiet);
    const mine = (t) => t.owner === name;
    const free = (t) => !t.owner || !available(t.owner);
    const taken = (t) => all().some((x) => x !== m && x.state === 'working' && x.seen.has(t.id));
    const open = [...s.tasks.values()].filter((t) => t.status === 'todo' && !m.seen.has(t.id));
    const task = open.find(mine) ?? open.find((t) => free(t) && !taken(t));
    if (!mail && !task) return null;

    if (task) m.seen.add(task.id);
    if (firstTime) {
      for (const t of open.filter(mine)) m.seen.add(t.id); // they are all on the board it's about to read
      const news = store.take(name).filter((x) => !x.quiet);
      return `${join(goal, planner.ai.name, status(store, name))}${news.length ? `\n\n${inbox(news)}` : ''}`;
    }
    const news = mail ? inbox(store.take(name)) : '';
    return [news, task && offer(task)].filter(Boolean).join('\n\n');
  }

  /** When everyone has stopped: loose ends first, then one last look by the planner. */
  function lastCall(m, s) {
    const left = [...s.tasks.values()].find((t) => t.status === 'doing' && t.run === currentRun() && t.owner === m.ai.name && !m.seen.has(`doing ${t.id}`));
    if (left) {
      m.seen.add(`doing ${left.id}`);
      return unfinished(left);
    }
    const tasks = [...s.tasks.values()];
    // Not when its turn ended: a task can be finished while the planner is still writing its last words.
    const did = [...tasks.filter((t) => t.owner === m.ai.name), ...s.messages.filter((x) => x.from === m.ai.name)];
    const lastAct = Math.max(0, ...did.map((x) => Date.parse(x.at) || 0));
    const news = tasks.some((t) => t.status === 'done' && t.owner !== m.ai.name && Date.parse(t.at) > lastAct);
    if (m === planner && !checked && news && tasks.every((t) => t.status === 'done')) {
      checked = true;
      return finalCheck;
    }
    return null;
  }

  function websiteBusy(s) {
    const lastChange = fs.statSync(store.log, { throwIfNoEntry: false })?.mtimeMs ?? 0;
    if (Date.now() - lastChange > WEB_PATIENCE_MS) return false;
    return website().some(
      (w) =>
        w.state === 'working' ||
        Store.unread(s, w.name).some((x) => !x.quiet) ||
        [...s.tasks.values()].some((t) => t.owner === w.name && (t.status === 'doing' || t.status === 'todo')),
    );
  }

  async function schedule() {
    while (!stopped) {
      for (const m of all()) {
        if (!m.turns || m.left || store.isOn(m.ai.name)) continue;
        if (m.state === 'working') m.stop.abort();
        else await leave(m, 'was switched off');
      }
      const s = store.state();
      const free = all().filter((m) => m.state === 'idle' && m.turns < maxTurns && usable(m));
      for (const m of free) {
        const prompt = nextFor(m, s);
        if (prompt) begin(m, prompt);
      }
      if (!working() && !websiteBusy(s)) {
        for (const m of free) {
          const prompt = lastCall(m, s);
          if (prompt) begin(m, prompt);
        }
        if (!working()) break;
      }
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  }

  async function loop() {
    try {
      await schedule();
    } finally {
      for (const m of all()) if (m.state === 'working') m.stop.abort();
      await Promise.allSettled(turns);
      const closed = await Promise.allSettled(all().map(close));
      for (const result of closed) if (result.status === 'rejected') cleanupError ??= result.reason;
    }
    if (cleanupError) throw cleanupError;
    return all().filter((m) => m.turns).map((m) => ({ name: m.ai.name, ok: m.state !== 'failed', text: m.text }));
  }

  return {
    members,
    done: store.withWorkers([...members.keys()], loop),
    stop() {
      stopped = true;
      for (const m of all()) m.stop?.abort();
    },
  };
}
