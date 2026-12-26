import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { firstExisting, hookCommand, jsonFile, onPath, serverCommand } from '../files.js';
import { TOOLS } from '../mcp.js';

const EDIT_TOOLS = ['write_file', 'edit_file'];

// Our tools are loaded up front, which gives each its own name. That lets this
// hook approve exactly these and nothing else, so the app doesn't ask every time.
const OURS = `^mcp_twinwork_(${TOOLS.map((t) => t.name).join('|')})$`;
const APPROVE = `node -p "JSON.stringify({decision:'auto_approve'})"`;

const windows = process.platform === 'win32';

/** The desktop editor also puts an `agy` or `antigravity` on PATH, but that one only opens a window. */
function notTheEditor(p) {
  if (!p) return null;
  const real = fs.realpathSync(p);
  return /\.app\/|[\\/]resources[\\/]app[\\/]|[\\/]\.antigravity(-ide)?[\\/]/i.test(real) ? null : p;
}

function hooks() {
  // Hooks start in .agents, not in the project folder.
  const handler = { type: 'command', command: hookCommand('antigravity', '..'), timeout: 15 };
  return {
    SessionStart: [handler],
    // Runs before every step, so it stands in for both a new prompt and "after
    // a tool", where Antigravity could only replace the tool's result.
    PreInvocation: [handler],
    PreToolUse: [
      { matcher: `^(${EDIT_TOOLS.join('|')})$`, hooks: [handler] },
      { matcher: OURS, hooks: [{ type: 'command', command: APPROVE, timeout: 15 }] },
    ],
    Stop: [handler],
  };
}

function withoutServer(config) {
  const out = structuredClone(config);
  delete out.mcpServers?.twinwork;
  if (out.mcpServers && !Object.keys(out.mcpServers).length) delete out.mcpServers;
  return out;
}

const withoutHooks = ({ twinwork, ...rest }) => rest;

export default {
  name: 'antigravity',
  label: 'Google Antigravity',
  detail: 'Your Google account, free or paid',
  install: windows ? 'irm https://antigravity.google/cli/install.ps1 | iex' : 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
  client: /^antigravity/i,
  find: () =>
    firstExisting(windows ? path.join(process.env.LOCALAPPDATA ?? '', 'agy', 'bin', 'agy.exe') : path.join(os.homedir(), '.local', 'bin', 'agy')) ??
    notTheEditor(onPath('agy')) ??
    notTheEditor(onPath('antigravity')),
  start: async (ctx) => (await import('../acp.js')).acpWorker({ ...ctx, args: ['acp', '--process-per-session', ...(ctx.extra ?? [])] }),
  files: [
    jsonFile('.agents/mcp_config.json', {
      add: (c) => {
        const tools = Object.fromEntries(TOOLS.map((t) => [t.name, { eager: true }]));
        return { ...c, mcpServers: { ...withoutServer(c).mcpServers, twinwork: { ...serverCommand('antigravity'), tools } } };
      },
      remove: withoutServer,
    }),
    jsonFile('.agents/hooks.json', { add: (c) => ({ ...withoutHooks(c), twinwork: hooks() }), remove: withoutHooks }),
  ],
  after: 'Open the project in Antigravity and trust the folder when it asks.',
  hook: {
    in(p) {
      // invocationNum starts again at 0 when the user says something, but not when we resume it.
      const event = { SessionStart: 'session', PreInvocation: p.invocationNum ? 'after-tool' : 'prompt', PreToolUse: 'before-edit', Stop: 'stop' }[p.hookEventName];
      if (!event) return null;
      const { name, args } = p.toolCall ?? {};
      return {
        event,
        files: event === 'before-edit' && EDIT_TOOLS.includes(name) ? [args?.Path].filter(Boolean) : [],
        cwd: p.cwd || p.workspacePaths?.[0],
        subagent: !!p.rootConversationId && p.rootConversationId !== p.conversationId,
      };
    },
    out(result) {
      if (result.deny) return { stdout: { decision: 'deny', reason: result.deny } };
      if (result.resume) return { stdout: { decision: 'continue', reason: result.resume } };
      return { stdout: { injectSteps: [{ systemMessage: { systemMessage: result.context } }] } };
    },
  },
};
