// MCP server over stdio, one per agent session. Hand-written rather than using
// the SDK so the runtime copied into each project has no dependencies and
// starts instantly.
import { eachLine } from './proc.js';
import { HUMAN, UserError } from './store.js';
import { inbox, instructions, status } from './format.js';

const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_WAIT_S = 50; // under the 60 s most clients allow for one tool call

const str = (description) => ({ type: 'string', description });
const list = (description) => ({ type: 'array', items: { type: 'string' }, description });
const tool = (name, description, properties = {}, required = [], readOnly = false) => ({
  name,
  description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
  annotations: { readOnlyHint: readOnly, destructiveHint: false, openWorldHint: false },
});

export const TOOLS = [
  tool('team_status', 'See who is here, the task board, files in use, shared notes and recent messages. Call this first.', {}, [], true),
  tool('send_message', 'Send a message to your team. They see it after their next action, even in the middle of a task.', {
    text: str('Be specific: name files, functions and data shapes.'),
    to: str('One teammate\'s name, or "human" for the person. Leave out to reach everyone.'),
  }, ['text']),
  tool('wait_for_message', 'Wait until a teammate sends something. Returns as soon as a message arrives.', {
    seconds: { type: 'number', description: `How long to wait, up to ${MAX_WAIT_S}. Default 45.` },
  }, [], true),
  tool('add_tasks', 'Add tasks to the shared board. Split work so that tasks touch different files.', {
    tasks: {
      type: 'array',
      items: {
        type: 'object',
        properties: { title: str('What to do.'), files: list('Files or folders this task will change.'), owner: str('Name of the teammate you suggest.') },
        required: ['title'],
        additionalProperties: false,
      },
    },
  }, ['tasks']),
  tool('update_task', 'Start, finish, block or give back a task. Starting one claims its files; finishing it releases them.', {
    id: { type: 'number' },
    status: { type: 'string', enum: ['todo', 'doing', 'done', 'blocked'] },
    note: str('When done: what changed. When blocked: what you need.'),
  }, ['id', 'status']),
  tool('claim_files', 'Reserve files or folders before a longer change so your teammates stay out of them.', { paths: list('Paths relative to the project.') }, ['paths']),
  tool('release_files', 'Release files you claimed.', { paths: list('Leave out to release everything you hold.') }),
  tool('share_note', 'Save something everyone must follow, such as an API shape. Reusing a title replaces that note.', {
    title: str('Short name.'),
    text: str('The decision or fact.'),
  }, ['title', 'text']),
];

async function waitForMessage(store, me, seconds, signal) {
  const s = Number(seconds ?? 45);
  const until = Date.now() + Math.min(Math.max(Number.isFinite(s) ? s : 45, 1), MAX_WAIT_S) * 1000;
  while (!signal.aborted) {
    const msgs = store.take(me);
    if (msgs.length) return inbox(msgs);
    if (Date.now() >= until) return 'No messages yet.';
    store.touch(me);
    await new Promise((r) => setTimeout(r, 250));
  }
  return '';
}

export async function callTool(store, me, name, a = {}, signal = new AbortController().signal) {
  if (!store.isOn(me)) return 'twinwork is switched off for you right now. Carry on without the team. The user can switch it back on.';
  store.touch(me);
  if (name === 'wait_for_message') return waitForMessage(store, me, a.seconds, signal);

  let text;
  switch (name) {
    case 'team_status':
      text = status(store, me);
      break;
    case 'send_message': {
      const to = a.to && a.to !== 'everyone' && a.to !== 'all' ? a.to : null;
      text = `Sent as #${store.send(me, a.text, { to })}.`;
      if (to && to !== HUMAN && !store.lastSeen(to)) text += ` Nobody called "${to}" has joined yet. They will get it if they do.`;
      break;
    }
    case 'add_tasks':
      text = store.addTasks(me, a.tasks).map((t) => `Added #${t.id} ${t.title}`).join('\n');
      break;
    case 'update_task': {
      const t = store.updateTask(me, a.id, a.status, a.note);
      text = `#${t.id} is now ${t.status}.${t.status === 'doing' && t.files.length ? ` You hold: ${t.files.join(', ')}` : ''}`;
      break;
    }
    case 'claim_files':
      text = `You hold: ${store.claim(me, a.paths).join(', ')}`;
      break;
    case 'release_files':
      text = `Released ${store.release(me, a.paths)?.join(', ') ?? 'everything you held'}.`;
      break;
    case 'share_note':
      store.note(me, a.title, a.text);
      text = 'Saved. Everyone will see it.';
      break;
    default:
      throw new UserError(`Unknown tool: ${name}`);
  }
  // Deliver mail with every result, so apps without hooks still hear quickly.
  const msgs = store.take(me);
  return msgs.length ? `${text}\n\n${inbox(msgs)}` : text;
}

/** identify(clientName, me) -> name: some apps also start servers from another app's settings, under its name. */
export function serve(store, me, version, identify = async () => me) {
  const running = new Map();
  const write = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);

  async function handle(req) {
    const { id, method, params = {} } = req;
    if (method === 'notifications/cancelled') return running.get(params.requestId)?.abort();
    if (id === undefined) return; // other notifications need nothing

    switch (method) {
      case 'initialize':
        me = await identify(params.clientInfo?.name ?? '', me);
        return write({
          id,
          result: {
            protocolVersion: PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[0],
            capabilities: { tools: {} },
            serverInfo: { name: 'twinwork', version },
            instructions: instructions(me),
          },
        });
      case 'ping':
        return write({ id, result: {} });
      case 'tools/list':
        return write({ id, result: { tools: TOOLS } });
      case 'tools/call': {
        const ctl = new AbortController();
        running.set(id, ctl);
        let result;
        try {
          result = { content: [{ type: 'text', text: await callTool(store, me, params.name, params.arguments ?? {}, ctl.signal) }] };
        } catch (e) {
          if (!(e instanceof UserError)) console.error(e);
          result = { content: [{ type: 'text', text: e.message }], isError: true };
        } finally {
          running.delete(id);
        }
        if (!ctl.signal.aborted) write({ id, result });
        return;
      }
      default:
        return write({ id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  }

  eachLine(process.stdin, (line) => {
    if (!line.trim()) return;
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      return write({ id: null, error: { code: -32700, message: 'Parse error' } });
    }
    handle(req).catch((e) => console.error(e));
  });
  process.stdin.on('end', () => {
    // Stop any wait first, or it could take a message nobody is left to read.
    for (const c of running.values()) c.abort();
    process.exit(0);
  });
}
