import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startRun } from '../src/run.js';
import { Store } from '../src/store.js';

const fresh = () => new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'twinwork-')));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A stand-in AI. script(prompt, { signal, turn }) returns its closing words. */
function ai(name, script, seen = []) {
  let turn = 0;
  return {
    name, label: name.toUpperCase(), kind: 'app', detail: '', seen,
    start: async (ctx) => ({
      turn: async (prompt, { signal }) => {
        seen.push(prompt);
        return { text: (await script(prompt, { signal, turn: ++turn, ctx })) ?? '' };
      },
      close() {},
    }),
  };
}
const doTasks = (s, name) => {
  for (const t of s.state().tasks.values()) {
    if (t.status !== 'todo' || (t.owner && t.owner !== name)) continue;
    s.updateTask(name, t.id, 'doing');
    s.updateTask(name, t.id, 'done', 'ok');
  }
};

test('the planner splits the work, everyone does their part, and the planner checks the result', async () => {
  const s = fresh();
  const order = [];
  const plan = ai('claude', (p, { turn }) => {
    order.push(`claude ${turn}`);
    if (turn === 1) {
      assert.match(p, /build a shop/);
      assert.match(p, /- chatgpt: CHATGPT\n- gemini: GEMINI/);
      s.addTasks('claude', [{ title: 'api', owner: 'chatgpt' }, { title: 'page', owner: 'gemini' }]);
      return 'planned';
    }
    assert.match(p, /Every task is done/);
    return 'all good';
  });
  const worker = (name) => ai(name, (p) => {
    order.push(name);
    assert.match(p, /claude planned the work/);
    assert.match(p, /suggested for/);
    doTasks(s, name);
    return `${name} done`;
  });
  const results = await startRun(s, 'build a shop', { ais: [plan, worker('chatgpt'), worker('gemini')] }).done;
  assert.equal(order[0], 'claude 1');
  assert.equal(order.at(-1), 'claude 2');
  assert.deepEqual(results.map((r) => [r.name, r.ok, r.text]), [['claude', true, 'all good'], ['chatgpt', true, 'chatgpt done'], ['gemini', true, 'gemini done']]);
});

test('an AI nobody needs is never started', async () => {
  const s = fresh();
  const idle = ai('gemini', () => assert.fail('should not start'));
  const results = await startRun(s, 'tiny job', { ais: [ai('claude', () => 'did it myself'), idle] }).done;
  assert.deepEqual(results.map((r) => r.name), ['claude']);
});

test('if the planner fails before planning, the next AI plans', async () => {
  const s = fresh();
  const claude = ai('claude', () => { throw new Error('usage limit reached'); });
  const chatgpt = ai('chatgpt', (p, { turn }) => {
    if (turn === 1) {
      assert.match(p, /You are planning/);
      assert.doesNotMatch(p, /- claude/);
      s.addTasks('chatgpt', [{ title: 'x', owner: 'gemini' }]);
    }
    return 'ok';
  });
  const gemini = ai('gemini', () => doTasks(s, 'gemini'));
  const results = await startRun(s, 'go', { ais: [claude, chatgpt, gemini] }).done;
  assert.deepEqual(results.map((r) => [r.name, r.ok]), [['claude', false], ['chatgpt', true], ['gemini', true]]);
  assert.equal(results[0].text, 'usage limit reached');
});

test('work left by an AI that fails goes to someone else', async () => {
  const s = fresh();
  const claude = ai('claude', (p, { turn }) => {
    if (turn === 1) s.addTasks('claude', [{ title: 'hard', files: ['a.js'], owner: 'chatgpt' }]);
    else doTasks(s, 'claude');
    return 'ok';
  });
  const chatgpt = ai('chatgpt', () => {
    s.updateTask('chatgpt', 1, 'doing');
    throw new Error('crashed');
  });
  await startRun(s, 'go', { ais: [claude, chatgpt] }).done;
  const task = s.state().tasks.get(1);
  assert.deepEqual([task.status, task.owner], ['done', 'claude']);
  assert.equal(s.state().claims.length, 0);
});

test('a message wakes an AI that had finished', async () => {
  const s = fresh();
  const claude = ai('claude', async (p, { turn }) => {
    if (turn === 1) s.addTasks('claude', [{ title: 'x', owner: 'chatgpt' }]);
    return `turn ${turn}`;
  });
  const chatgpt = ai('chatgpt', async () => {
    await sleep(500);
    s.send('chatgpt', 'which port?', { to: 'claude' });
    doTasks(s, 'chatgpt');
  });
  await startRun(s, 'go', { ais: [claude, chatgpt] }).done;
  assert.match(claude.seen[1], /which port\?/);
});

test('switching an AI off during a run stops it and frees its work', async () => {
  const s = fresh();
  const claude = ai('claude', (p, { turn }) => {
    if (turn === 1) s.addTasks('claude', [{ title: 'slow', owner: 'chatgpt' }]);
    else doTasks(s, 'claude');
    return 'ok';
  });
  const chatgpt = ai('chatgpt', (p, { signal }) => {
    s.updateTask('chatgpt', 1, 'doing');
    setTimeout(() => s.setOn('chatgpt', false), 100);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('Stopped.'))));
  });
  const results = await startRun(s, 'go', { ais: [claude, chatgpt] }).done;
  assert.equal(s.state().tasks.get(1).owner, 'claude');
  assert.ok(results.every((r) => r.ok), 'being switched off is not a failure');
});

test('two chatty AIs stop at the limit', async () => {
  const s = fresh();
  const chatty = (name) => ai(name, () => {
    s.send(name, 'thanks!');
    return 'bye';
  });
  const [a, b] = [chatty('claude'), chatty('chatgpt')];
  await startRun(s, 'go', { ais: [a, b], maxTurns: 3 }).done;
  assert.equal(a.seen.length, 3);
  assert.equal(b.seen.length, 3);
});

test('the run waits for a website AI that still has a task', async () => {
  const s = fresh();
  const claude = ai('claude', (p, { turn }) => {
    if (turn === 1) {
      assert.match(p, /gemini-web: Gemini\. In a browser tab/);
      s.addTasks('claude', [{ title: 'name ideas', owner: 'gemini-web' }]);
      setTimeout(() => {
        s.updateTask('gemini-web', 1, 'doing');
        setTimeout(() => s.updateTask('gemini-web', 1, 'done', 'five names'), 500);
      }, 300);
      return 'planned';
    }
    assert.match(p, /Every task is done/);
    return 'final';
  });
  const others = () => [{ name: 'gemini-web', label: 'Gemini', state: 'idle' }];
  const results = await startRun(s, 'go', { ais: [claude], others }).done;
  assert.equal(results[0].text, 'final');
});

test('stop ends everything promptly', async () => {
  const s = fresh();
  const claude = ai('claude', (p, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('Stopped.')))));
  const run = startRun(s, 'go', { ais: [claude] });
  await sleep(100);
  const at = Date.now();
  run.stop();
  await run.done;
  assert.ok(Date.now() - at < 1000);
});

test('a question says who is asking', async () => {
  const s = fresh();
  const asked = [];
  const claude = ai('claude', async (p, { ctx }) => ((await ctx.ask({ title: 'wants to run a command', detail: 'npm test' })) ? 'ran it' : 'could not'));
  const results = await startRun(s, 'go', { ais: [claude], ask: async (q) => asked.push(q) > 0 }).done;
  assert.deepEqual(asked, [{ from: 'claude', title: 'wants to run a command', detail: 'npm test' }]);
  assert.equal(results[0].text, 'ran it');
});

test('the planner still checks the result when the last task is finished during its closing words', async () => {
  const s = fresh();
  const prompts = [];
  const plan = ai('chatgpt', async (p, { turn }) => {
    if (turn > 1) return 'tests pass';
    s.addTasks('chatgpt', [{ title: 'add', owner: 'chatgpt' }, { title: 'sub', owner: 'claude' }]);
    doTasks(s, 'chatgpt');
    while (![...s.state().tasks.values()].every((t) => t.status === 'done')) await sleep(20);
    await sleep(50);
    return "I'll run the tests once claude is done";
  }, prompts);
  const other = ai('claude', async () => {
    await sleep(30);
    doTasks(s, 'claude');
  });
  const results = await startRun(s, 'maths', { ais: [plan, other] }).done;
  assert.match(prompts[1] ?? '', /Every task is done/);
  assert.equal(results[0].text, 'tests pass');
});

function takeWork(s) {
  const [{ id }] = s.addTasks('a', [{ title: 'work', files: ['file'] }]);
  s.updateTask('a', id, 'doing');
  s.claim('a', ['other']);
  s.claimForEdit('a', ['edited']);
}

for (const ending of ['stop', 'finish', 'fail', 'off']) {
  test(ending + ' gives back unfinished work and preserves a separate window', async () => {
    const s = fresh();
    s.claim('a', ['window']);
    s.claimForEdit('a', ['manual']);
    const a = ai('a', async (_, { signal }) => {
      takeWork(s);
      if (ending === 'fail') throw new Error('crashed');
      if (ending === 'finish') return;
      if (ending === 'off') s.setOn('a', false);
      else run.stop();
      if (!signal.aborted) await new Promise((resolve) => signal.addEventListener('abort', resolve));
    });
    const run = startRun(s, 'go', { ais: [a], maxTurns: 1 });
    await run.done;
    const { tasks, claims } = s.state();
    assert.equal(tasks.get(1).status, 'todo');
    assert.equal(tasks.get(1).owner, null);
    assert.deepEqual(claims.map((c) => c.path), ['window', 'manual']);
    s.updateTask('b', 1, 'doing');
  });
}

const hang = (signal) => new Promise((resolve) => {
  const timer = setTimeout(resolve, 900, 'ran too long');
  signal.addEventListener('abort', () => { clearTimeout(timer); resolve('stopped'); }, { once: true });
});

test('silence asks again after Keep waiting and stops just that AI', async () => {
  const s = fresh();
  const prompts = [];
  const a = ai('a', (_, { signal }) => {
    takeWork(s);
    return hang(signal);
  });
  const b = ai('b', () => { doTasks(s, 'b'); return 'finished'; });
  const results = await startRun(s, 'go', {
    ais: [a, b], quietMs: 50, maxTurns: 1,
    ask: async (q) => { prompts.push(q); return prompts.length === 1; },
  }).done;
  assert.deepEqual(prompts.map((q) => [q.from, q.kind]), [['a', 'silence'], ['a', 'silence']]);
  assert.equal(results[0].ok, false);
  assert.equal(results[1].text, 'finished');
  assert.equal(s.state().tasks.get(1).owner, 'b');
});

test('an unattended quiet turn is stopped at the configured limit', async () => {
  const s = fresh();
  const a = ai('a', (_, { signal }) => hang(signal));
  const [result] = await startRun(s, 'go', { ais: [a], idleMs: 50 }).done;
  assert.equal(result.ok, false);
  assert.match(result.text, /No sign of life/);
});

test('output and time waiting for permission do not count as silence', async () => {
  const calls = [];
  const a = ai('a', async (_, { ctx }) => {
    for (let i = 0; i < 6; i++) {
      await sleep(30);
      ctx.log('progress');
    }
    return await ctx.ask({ title: 'permission' }) ? 'done' : 'denied';
  });
  const [r] = await startRun(fresh(), 'go', {
    ais: [a], quietMs: 120,
    ask: async (q) => { calls.push(q.title); await sleep(180); return true; },
  }).done;
  assert.deepEqual(calls, ['permission']);
  assert.equal(r.text, 'done');
});

test('an obsolete silence question is withdrawn when output resumes', async () => {
  let withdrawn = false;
  const a = ai('a', async (_, { ctx }) => {
    await sleep(150);
    ctx.log('back');
    return 'done';
  });
  const [r] = await startRun(fresh(), 'go', {
    ais: [a], quietMs: 50,
    ask: (q, signal) => new Promise((resolve) => signal.addEventListener('abort', () => { withdrawn = true; resolve(false); })),
  }).done;
  assert.equal(withdrawn, true);
  assert.equal(r.ok, true);
});

test('a temporary failure resumes the same worker with a fresh board', async () => {
  const s = fresh();
  const a = ai('a', (_, { turn }) => {
    if (turn === 1) {
      takeWork(s);
      s.updateTask('a', 1, 'done', 'tested');
    }
    if (turn < 3) throw new Error('503 Service unavailable');
    return 'resumed';
  });
  let starts = 0;
  const start = a.start;
  a.start = (ctx) => { starts++; return start(ctx); };
  const [result] = await startRun(s, 'go', { ais: [a], retryMs: [5, 10], maxTurns: 1 }).done;
  assert.equal(result.text, 'resumed');
  assert.equal(starts, 1);
  assert.match(a.seen[1], /check.*files.*board.*first/i);
  assert.match(a.seen[1], /\[done\] work.*tested/);
  assert.equal(s.state().tasks.get(1).status, 'done');
});

test('retries are bounded and never doubled for API AIs or applied to a limit', async () => {
  for (const [kind, message, attempts, failure] of [
    ['app', 'ECONNRESET', 3, 'temporary'],
    ['app', 'Usage limit reached', 1, 'usage_limit'],
    ['app', 'Bad argument', 1, 'permanent'],
    ['api', 'Service unavailable', 1, 'temporary'],
  ]) {
    const a = ai('a', () => { throw new Error(message); });
    a.kind = kind;
    const run = startRun(fresh(), 'go', { ais: [a], retryMs: [5, 10] });
    await run.done;
    assert.equal(a.seen.length, attempts);
    assert.equal(run.members.get('a').failure, failure);
  }
});

test('Stop interrupts the wait for a retry', async () => {
  const a = ai('a', () => { throw new Error('connection reset'); });
  const run = startRun(fresh(), 'go', { ais: [a], retryMs: [5000] });
  await sleep(60);
  run.stop();
  await run.done;
  assert.equal(a.seen.length, 1);
});

test('a signed-out app rejoins only after the person agrees and sign-in succeeds', async () => {
  for (const [allow, ok] of [[true, true], [false, true], [true, false]]) {
    const calls = [];
    const a = ai('a', (_, { turn }) => {
      if (turn === 1) throw new Error('Not logged in');
      return 'back';
    });
    a.account = { signIn() { calls.push('login'); return { done: Promise.resolve(ok), stop() {} }; } };
    const run = startRun(fresh(), 'go', { ais: [a], ask: async (q) => { calls.push(q.kind); return allow; } });
    const [result] = await run.done;
    assert.deepEqual(calls, allow ? ['signin', 'login'] : ['signin']);
    assert.equal(result.ok, allow && ok);
    if (result.ok) assert.equal(result.text, 'back');
    else assert.equal(run.members.get('a').failure, 'signed_out');
  }
});

test('a failed app closes before its work passes to a teammate', async () => {
  const s = fresh();
  let closed = false;
  const a = ai('a', () => { takeWork(s); throw new Error('bad request'); });
  const start = a.start;
  a.start = async (ctx) => ({ ...await start(ctx), async close() { await sleep(30); closed = true; } });
  const b = ai('b', () => {
    if (!closed) return 'app still running';
    doTasks(s, 'b');
    return 'finished';
  });
  const [, result] = await startRun(s, 'go', { ais: [a, b] }).done;
  assert.equal(result.text, 'finished');
});

test('a worker that ignores cancellation cannot hang an unattended run', async () => {
  const a = ai('a', () => new Promise(() => {}));
  const run = startRun(fresh(), 'go', { ais: [a], idleMs: 50, cancelMs: 100 });
  const result = await Promise.race([run.done, sleep(1000).then(() => null)]);
  assert.equal(result?.[0].ok, false);
});
