// Cursor, renamed Grok Build in November 2026. Its programs, files and hooks
// still go by the old name. xAI's separate `grok` program is not this one.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CLI, firstExisting, hookCommand, jsonFile, onPath, serverCommand } from '../files.js';
import { editedFiles } from '../hook.js';

const EVENTS = [
  ['sessionStart'],
  ['beforeSubmitPrompt'],
  ['preToolUse', { matcher: 'Write|Delete|StrReplace|ApplyPatch|EditNotebook' }],
  ['postToolUse'],
  // Cursor stops after 5 rounds by default; twinwork keeps its own count.
  ['stop', { loop_limit: null }],
];

// The desktop app fills in ${workspaceFolder}; the terminal program (2026.12.23)
// passes it on as is, but starts servers in the project. This copes with both.
const LAUNCH =
  "const p=require('path').resolve(process.argv[1].startsWith('$')?'.':process.argv[1],'" + CLI + "');process.argv[1]=p;import(require('url').pathToFileURL(p))";
const server = () => ({ command: 'node', args: ['-e', LAUNCH, '${workspaceFolder}', ...serverCommand('cursor').args.slice(1)] });

// A context longer than this is dropped whole.
const MAX_CONTEXT = 10_000;

const MEANS = {
  sessionStart: 'session',
  // Not every version shows the AI what we'd add here, so this must not use up any messages.
  beforeSubmitPrompt: 'prompt-only',
  preToolUse: 'before-edit',
  postToolUse: 'after-tool',
  stop: 'stop',
};

function files(tool, input) {
  if (!/^(Write|Delete|(Multi)?StrReplace|ApplyPatch|EditNotebook)$/.test(tool) || !input) return [];
  const patch = typeof input === 'string' ? input : (input.patch ?? input.input);
  if (patch) return editedFiles('apply_patch', patch);
  return [input.file_path ?? input.path ?? input.target_file ?? input.target_notebook].filter(Boolean);
}

function withoutHooks(settings) {
  const out = structuredClone(settings);
  for (const [event, list] of Object.entries(out.hooks ?? {})) {
    out.hooks[event] = list.filter((h) => !String(h?.command ?? '').includes(CLI));
    if (!out.hooks[event].length) delete out.hooks[event];
  }
  if (out.hooks && !Object.keys(out.hooks).length) {
    delete out.hooks;
    if (Object.keys(out).join() === 'version') delete out.version; // nothing left worth a file
  }
  return out;
}

function withHooks(settings) {
  const out = withoutHooks(settings);
  const hooks = { ...out.hooks };
  for (const [event, extra] of EVENTS) {
    hooks[event] = [...(hooks[event] ?? []), { command: hookCommand('cursor'), timeout: 15, ...extra }];
  }
  return { version: 1, ...out, hooks };
}

function withoutServer(config) {
  const out = structuredClone(config);
  delete out.mcpServers?.twinwork;
  if (out.mcpServers && !Object.keys(out.mcpServers).length) delete out.mcpServers;
  return out;
}

/** Other programs are called `agent` too, and Cursor can point its names at Grok's. Its own live in a cursor-agent folder. */
const ifCursors = (p) => (p && /cursor-agent/.test(fs.realpathSync(p)) ? p : null);

export default {
  name: 'cursor',
  label: 'Cursor (Grok Build)',
  detail: 'Your Cursor account',
  install: 'curl https://cursor.com/install -fsS | bash',
  client: /^cursor/i,
  find: () =>
    ifCursors(onPath('cursor-agent')) ??
    ifCursors(onPath('agent')) ??
    firstExisting(
      path.join(os.homedir(), '.local', 'bin', 'cursor-agent'),
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'cursor-agent', 'cursor-agent.cmd'),
    ),
  inEditor: () => !!firstExisting('/Applications/Cursor.app', path.join(os.homedir(), 'Applications', 'Cursor.app'), '/usr/share/cursor',
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'cursor')),
  account: {
    login: ['login'],
    status: ['status', '--format', 'json'],
    read({ out }) {
      const { isAuthenticated } = JSON.parse(out);
      return typeof isAuthenticated === 'boolean' ? { in: isAuthenticated, plan: 'Cursor account' } : null;
    },
  },
  start: async (ctx) => (await import('../acp.js')).acpWorker({ ...ctx, args: [...(ctx.extra ?? []), 'acp'] }),
  files: [
    jsonFile('.cursor/mcp.json', {
      add: (c) => {
        const out = withoutServer(c);
        return { ...out, mcpServers: { ...out.mcpServers, twinwork: server() } };
      },
      remove: withoutServer,
    }),
    jsonFile('.cursor/hooks.json', { add: withHooks, remove: withoutHooks }),
  ],
  after: 'Open the project, trust it, and turn on the twinwork server under Customize.',
  hook: {
    in(p) {
      const event = MEANS[p.hook_event_name];
      // Being told to carry on comes back as a prompt. It isn't the person, so it doesn't count as one.
      if (event === 'prompt-only' && p.prompt?.startsWith('[twinwork]')) return null;
      return event ? { event, files: files(p.tool_name, p.tool_input), cwd: p.cwd || p.workspace_roots?.[0], subagent: !!(p.agent_id ?? p.parent_tool_call_id) } : null;
    },
    out(result) {
      if (result.resume) return { stdout: { followup_message: result.resume } };
      if (result.deny) return { stdout: { permission: 'deny', user_message: result.deny, agent_message: result.deny } };
      return { stdout: { additional_context: result.context.slice(0, MAX_CONTEXT) } };
    },
  },
};
