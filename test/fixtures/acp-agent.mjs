// A pretend AI app that speaks ACP. The prompt is a JSON list of steps after
// the marker "STEPS", so each test says exactly what the "AI" does.
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const mode = process.argv[2];
const out = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
const waiting = new Map();
let ids = 100;
let calls = 0;
let prompts = 0;
let cancel = () => {};
let session;

const ask = (method, params) => new Promise((r) => {
  const id = ids++;
  waiting.set(id, r);
  out({ id, method, params: { sessionId: 's1', ...params } });
});
const update = (u) => out({ method: 'session/update', params: { sessionId: 's1', update: u } });
const say = (text, messageId) => update({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } });
const options = [
  { optionId: 'always', name: 'Always', kind: 'allow_always' },
  { optionId: 'once', name: 'Once', kind: 'allow_once' },
  { optionId: 'no', name: 'No', kind: 'reject_once' },
];

const steps = {
  say: (text, id) => say(text, id),
  raw: (u) => update(u),
  permission: async (toolCall, opts = options) => {
    const { result } = await ask('session/request_permission', { toolCall: { toolCallId: `c${++calls}`, ...toolCall }, options: opts });
    if (result.outcome.outcome !== 'cancelled' || !opts.some((o) => o.kind.startsWith('reject'))) say(JSON.stringify(result.outcome));
  },
  call: async (method, params) => {
    const { result, error } = await ask(method, params);
    say(JSON.stringify(result ?? error));
  },
  env: () => say(JSON.stringify({ pid: process.pid, prompts, session })),
  child: () => {
    const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    say(String(c.pid));
  },
  file: (path) => fs.writeFileSync(path, String(process.pid)),
  die: (text) => {
    console.error(text);
    process.exit(3);
  },
  hang: () => new Promise(() => {}),
  finish: () => {},
};

async function prompt(id, text) {
  prompts += 1;
  if (mode === 'echo') say(text);
  let over = false;
  const cancelled = new Promise((r) => {
    cancel = () => {
      if (mode === 'stubborn') return;
      over = true;
      r('cancelled');
    };
  });
  const work = (async () => {
    let stopReason = 'end_turn';
    for (const [name, ...args] of JSON.parse(text.split('STEPS')[1] ?? '[]')) {
      if (over) return null;
      if (name === 'finish') stopReason = args[0];
      if (name === 'fail') return out({ id, error: args[0] });
      await steps[name]?.(...args);
    }
    return stopReason;
  })();
  const stopReason = await Promise.race([work, cancelled]);
  if (stopReason) out({ id, result: { stopReason } });
}

let rest = '';
process.stdin.setEncoding('utf8').on('data', (d) => {
  const lines = (rest + d).split('\n');
  rest = lines.pop();
  for (const line of lines) {
    const m = JSON.parse(line);
    if (!m.method) {
      waiting.get(m.id)?.(m);
    } else if (m.method === 'initialize') {
      if (mode === 'silent') continue;
      out({ id: m.id, result: { protocolVersion: mode === 'future' ? 2 : 1 } });
    } else if (m.method === 'session/new') {
      session = m.params;
      if (mode === 'signed-out') out({ id: m.id, error: { code: -32000, message: 'Authentication required' } });
      else out({ id: m.id, result: { sessionId: 's1' } });
    } else if (m.method === 'session/prompt') {
      prompt(m.id, m.params.prompt[0].text);
    } else if (m.method === 'session/cancel') {
      cancel();
    }
  }
}).on('end', () => mode !== 'stubborn' && process.exit(0));
if (mode === 'stubborn') process.on('SIGTERM', () => {});
