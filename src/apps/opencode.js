import os from 'node:os';
import path from 'node:path';
import { CLI, firstExisting, jsonFile, onPath, serverCommand } from '../files.js';
import { runTurn } from '../proc.js';
import { UserError } from '../store.js';

// opencode has no hook commands, only plugins, so this one passes what happens
// on to ours. Version 2 calls setup(), version 1 calls server(). It must not
// import anything from opencode: nothing is installed next to it.
const PLUGIN = `// Added by twinwork, removed by \`twinwork remove\`. Shows opencode its team's
// messages as they arrive and stops edits to files someone else is working on.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../../${CLI}', import.meta.url));

function editedFiles(tool, input) {
  if (!['edit', 'write', 'multiedit', 'patch', 'apply_patch'].includes(tool) || !input) return [];
  const patch = input.patchText ?? input.patch;
  if (patch) return [...String(patch).matchAll(/^\\*\\*\\* (?:(?:Add|Update|Delete) File|Move to): (.+?)\\s*$/gm)].map((m) => m[1]);
  return [input.filePath ?? input.path].filter(Boolean);
}

// Never fails: a problem in twinwork must not stop anyone from working.
const hook = (event) =>
  new Promise((resolve) => {
    let out = '';
    const child = spawn('node', [CLI, 'hook', '--as', 'opencode'], { stdio: ['pipe', 'pipe', 'ignore'], timeout: 15000 });
    child.on('error', () => resolve({}));
    child.stdin.on('error', () => {});
    child.stdout.on('data', (d) => (out += d));
    child.on('close', () => {
      try {
        resolve(JSON.parse(out));
      } catch {
        resolve({}); // nothing to say
      }
    });
    child.stdin.end(JSON.stringify(event));
  });

function team(cwd, parentOf) {
  const subagents = new Map();
  const woken = new Set(); // sessions we restarted ourselves: not a new request from the user
  const subagent = async (id) => {
    if (!subagents.has(id)) subagents.set(id, !!(await parentOf(id).catch(() => null)));
    return subagents.get(id);
  };
  const ask = async (event, id) => hook({ event, cwd, subagent: await subagent(id) });
  return {
    async beforeEdit(tool, input) {
      const files = editedFiles(tool, input);
      if (!files.length) return;
      const { deny } = await hook({ event: 'before-edit', files, cwd });
      if (deny) throw new Error(deny);
    },
    prompt: async (id) => (await ask(woken.delete(id) ? 'after-tool' : 'prompt', id)).context,
    step: async (id) => (await ask('after-tool', id)).context,
    async stop(id) {
      const { resume } = await ask('stop', id);
      if (resume) woken.add(id);
      return resume;
    },
  };
}

export default {
  id: 'twinwork',

  async setup(ctx) {
    const t = team(ctx.location.directory, async (sessionID) => (await ctx.session.get({ sessionID })).parentID);
    await ctx.tool.hook('execute.before', (e) => t.beforeEdit(e.tool, e.input));
    await ctx.session.hook('experimental.step', async (e) => {
      const text = await (e.first ? t.prompt(e.sessionID) : t.step(e.sessionID));
      if (text) e.messages.push({ text, description: 'Message from your twinwork team' });
    });
    await ctx.session.hook('experimental.idle', async (e) => {
      const text = await t.stop(e.sessionID);
      if (text) await ctx.session.synthetic({ sessionID: e.sessionID, text });
    });
  },

  async server({ client, directory }) {
    const t = team(directory, async (id) => (await client.session.get({ path: { id } })).data?.parentID);
    return {
      'chat.message': async ({ sessionID }, { parts }) => {
        const part = parts.find((p) => p.type === 'text');
        const text = part && (await t.prompt(sessionID));
        if (text) part.text += \`\\n\\n\${text}\`;
      },
      'tool.execute.before': ({ tool }, { args }) => t.beforeEdit(tool, args),
      'tool.execute.after': async ({ sessionID }, result) => {
        // Taking a message marks it read, so first make sure there is somewhere to put it.
        if (typeof result?.output !== 'string') return;
        const text = await t.step(sessionID);
        if (text) result.output += \`\\n\\n\${text}\`;
      },
      event: async ({ event }) => {
        if (event.type !== 'session.idle') return;
        const id = event.properties.sessionID;
        const text = await t.stop(id);
        if (text) await client.session.promptAsync({ path: { id }, body: { parts: [{ type: 'text', text }] } });
      },
    };
  },
};
`;

function withoutServer(config) {
  const out = structuredClone(config);
  delete out.mcp?.twinwork;
  if (out.mcp && !Object.keys(out.mcp).length) delete out.mcp;
  return out;
}

function withServer(config) {
  const out = withoutServer(config);
  const { command, args } = serverCommand('opencode');
  // Version 1's format. Version 2 reads it too, but version 1 rejects version 2's.
  // The timeout covers wait_for_message, which takes longer than the default allows.
  return { ...out, mcp: { ...out.mcp, twinwork: { type: 'local', command: [command, ...args], enabled: true, timeout: 90_000 } } };
}

// opencode changes files and runs commands without asking unless told to, and
// then nobody checks who is working on what. The last rule that matches wins.
const HARMLESS = ['glob', 'grep', 'list', 'todowrite', 'execute', 'twinwork_*']; // execute only calls other tools, which ask for themselves
const BASE = [
  ['*', '*', 'ask'],
  ...HARMLESS.map((action) => [action, '*', 'allow']),
  ...[['*', 'allow'], ['*.env', 'ask'], ['*.env.*', 'ask'], ['*.env.example', 'allow']].map((r) => ['read', ...r]),
  // Subagents follow their own rules, so they would skip all of these.
  ['task', '*', 'deny'],
];

/** The user's own rules, oldest first, in either version's format. */
function rulesIn(config) {
  if (typeof config?.permission === 'string') return [['*', '*', config.permission]];
  const v1 = Object.entries(config?.permission ?? {}).flatMap(([action, r]) => (typeof r === 'string' ? [[action, '*', r]] : Object.entries(r).map((e) => [action, ...e])));
  return [...v1, ...(config?.permissions ?? []).map((r) => [r.action, r.resource, r.effect])];
}

const EDITS = ['edit', 'write', 'patch', 'apply_patch', 'multiedit'];
const SUBAGENTS = ['task', 'subagent']; // version 1's name and version 2's

/**
 * Ours, then the user's own on top. Whatever they deny stays denied. What they
 * allow is kept only where it can't touch a file someone else is working on.
 */
export function askingRules(configs, agent) {
  const theirs = [...configs, ...configs.map((c) => c.agents?.[agent] ?? c.agent?.[agent])].flatMap(rulesIn);
  const out = {};
  const put = (action, pattern, effect) => {
    const { [pattern]: _, ...rest } = out[action] ?? {};
    delete out[action]; // back in at the end, because order is what counts
    out[action] = { ...rest, [pattern]: effect };
  };
  for (const rule of BASE) put(...rule);
  for (const [action, pattern, effect] of theirs) {
    if (effect === 'deny') put(action, pattern, effect);
    else if (action === '*' || SUBAGENTS.includes(action)) continue; // BASE is at least as strict
    else if (effect === 'allow' && (EDITS.includes(action) || (pattern === '*' && action !== 'read' && !HARMLESS.includes(action)))) put(action, pattern, 'ask');
    else put(action, pattern, effect);
  }
  // Some actions, such as todowrite, only take the short form.
  return Object.fromEntries(Object.entries(out).map(([action, r]) => [action, Object.keys(r).join() === '*' ? r['*'] : r]));
}

/** Settings that make opencode, or an app built from it, ask first. They go in an agent of our own: only there do we control the order. */
export async function askFirst({ bin, root, signal }, { variable, agent, experimental }) {
  const env = { ...process.env };
  let text = '';
  let configs;
  const stop = new AbortController();
  const abort = () => stop.abort();
  const timer = setTimeout(abort, 30_000);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  try {
    await runTurn({ bin, args: ['debug', 'config'], cwd: root, env, onLine: (l) => (text += `${l}\n`), signal: stop.signal });
    const found = JSON.parse(text);
    configs = Array.isArray(found) ? found.map((s) => s.info).filter(Boolean) : [found]; // version 2 lists each file, version 1 the result
  } catch {
    throw new UserError(`Couldn't read the settings of ${path.basename(bin)}, so it wasn't started. Run \`${path.basename(bin)} debug config\` in this folder to see what is wrong.`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
  const usual = configs.map((c) => c.default_agent).filter(Boolean).at(-1) ?? agent;
  const own = JSON.parse(env[variable] || '{}');
  const twinwork = { mode: 'primary', permission: askingRules(configs, usual) };
  return { ...env, [variable]: JSON.stringify({ ...own, default_agent: 'twinwork', agent: { ...own.agent, twinwork }, experimental: { ...own.experimental, ...experimental } }) };
}

const exe = process.platform === 'win32' ? 'opencode.exe' : 'opencode';

export default {
  name: 'opencode',
  label: 'opencode',
  detail: 'Any account or key you added to opencode, or its free models',
  install: 'npm i -g @opencode/cli',
  client: /^opencode/i,
  find: () => onPath('opencode') || firstExisting(path.join(os.homedir(), '.opencode', 'bin', exe)),
  async start(ctx) {
    const { acpWorker } = await import('../acp.js');
    const env = await askFirst(ctx, {
      variable: 'OPENCODE_CONFIG_CONTENT',
      agent: 'build',
      experimental: { continue_loop_on_deny: true }, // or one blocked edit ends the whole turn
    });
    return acpWorker({ ...ctx, env, args: ['acp', ...(ctx.extra ?? [])] });
  },
  files: [
    // Not opencode.json in the project itself: people keep comments in that one, and opencode merges the two.
    jsonFile('.opencode/opencode.json', { add: withServer, remove: withoutServer }),
    { path: '.opencode/plugins/twinwork.js', add: () => PLUGIN, remove: () => null },
  ],
  // The plugin already speaks our language.
  hook: { in: (event) => event, out: (result) => ({ stdout: result }) },
};
