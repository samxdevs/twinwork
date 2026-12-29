import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { CLI, firstExisting, hookCommand, inExtension, jsonFile, localServer, onPath, serverCommand } from '../files.js';
import { claudeHook } from '../hook.js';
import { runTurn } from '../proc.js';

const EVENTS = [['SessionStart'], ['UserPromptSubmit'], ['PreToolUse', 'Edit|Write|MultiEdit|NotebookEdit'], ['PostToolUse'], ['Stop']];
const ALLOW = 'mcp__twinwork';

const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';

// Nobody is there to approve commands when we start it, so let it run them in
// its sandbox instead: tests work, the network and other folders don't.
const SANDBOX = { sandbox: { enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false } };

// Set inside a Claude Code session. A second one started from there refuses to run if it sees them.
const NESTED = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT'];

function withoutHooks(settings) {
  const out = structuredClone(settings);
  for (const [event, groups] of Object.entries(out.hooks ?? {})) {
    const kept = groups
      .map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h) => !String(h?.command ?? '').includes(CLI)) }))
      .filter((g) => g.hooks.length);
    if (kept.length) out.hooks[event] = kept;
    else delete out.hooks[event];
  }
  if (out.hooks && !Object.keys(out.hooks).length) delete out.hooks;

  if (out.permissions?.allow) {
    out.permissions.allow = out.permissions.allow.filter((r) => r !== ALLOW);
    if (!out.permissions.allow.length) delete out.permissions.allow;
    if (!Object.keys(out.permissions).length) delete out.permissions;
  }
  return out;
}

// Copilot runs these too, and refuses every edit when one fails, for example because node is missing.
function withHooks(settings) {
  const out = withoutHooks(settings);
  out.permissions = { ...out.permissions, allow: [...(out.permissions?.allow ?? []), ALLOW] };
  out.hooks = { ...out.hooks };
  for (const [event, matcher] of EVENTS) {
    const handler = { type: 'command', command: `${hookCommand('claude', '$CLAUDE_PROJECT_DIR')} || true`, timeout: 15 };
    out.hooks[event] = [...(out.hooks[event] ?? []), { ...(matcher ? { matcher } : {}), hooks: [handler] }];
  }
  return out;
}

function withoutServer(config) {
  const out = structuredClone(config);
  delete out.mcpServers?.twinwork;
  if (out.mcpServers && !Object.keys(out.mcpServers).length) delete out.mcpServers;
  return out;
}

function ownPlan() {
  const env = { ...process.env };
  for (const k of NESTED) delete env[k];
  // With a key set, -p charges it at API prices without a word, even when the user has a plan.
  // Someone who wants to pay by key can add one with `twinwork add anthropic`.
  delete env.ANTHROPIC_API_KEY;
  return env;
}

function start({ root, name, bin, extra = [], log, activity }) {
  const id = randomUUID();
  const has = (flag) => extra.some((a) => a === flag || a.startsWith(`${flag}=`));
  const env = ownPlan();
  let started = false;

  return {
    async turn(prompt, { signal } = {}) {
      const args = ['-p', '--output-format', 'stream-json', '--verbose'];
      if (!has('--permission-mode')) args.push('--permission-mode', 'acceptEdits');
      // The same hook command as in the project's settings, so Claude Code runs it once when both exist.
      if (!has('--settings')) args.push('--settings', JSON.stringify(withHooks(SANDBOX)));
      // Passed here because -p never asks "allow this project's server?".
      args.push('--mcp-config', JSON.stringify({ mcpServers: { twinwork: localServer(name, root) } }));
      args.push('--allowedTools', ALLOW, ...extra, started ? '--resume' : '--session-id', id);

      let last = null;
      const onLine = (line) => {
        let e;
        try {
          e = JSON.parse(line);
        } catch {
          return; // progress text
        }
        if (e.type === 'system' && e.subtype === 'init') started = true;
        if (e.type === 'result') last = e;
      };
      try {
        await runTurn({ bin, args, cwd: root, env, input: prompt, onLine, log, activity, signal });
      } catch (e) {
        throw last?.is_error && last.result ? new Error(last.result) : e;
      }
      if (last?.is_error) throw new Error(last.result || 'Claude Code stopped with an error.');
      return { text: last?.result ?? '' };
    },
    close() {},
  };
}

/** Copilot and Cursor also run the hooks in .claude/settings.json. They have their own, and must not pass for Claude. */
const fromAnotherApp = (payload) => 'cursor_version' in payload || 'timestamp' in payload;

export default {
  name: 'claude',
  label: 'Claude Code',
  detail: 'Your Claude plan',
  install: 'npm i -g @anthropic-ai/claude-code',
  client: /^claude-code/i,
  find: () =>
    process.env.TWINWORK_CLAUDE ||
    onPath('claude') ||
    firstExisting(path.join(os.homedir(), '.local', 'bin', exe)) ||
    inExtension('anthropic.claude-code-', (d) => path.join(d, 'resources', 'native-binary', exe)),
  start,
  account: {
    login: ['auth', 'login'],
    status: ['auth', 'status'],
    read({ out }) {
      const { loggedIn, authMethod, subscriptionType: plan } = JSON.parse(out);
      if (typeof loggedIn !== 'boolean') return null;
      return { in: loggedIn, plan: plan ? `Claude ${plan[0].toUpperCase()}${plan.slice(1)}` : authMethod === 'claude.ai' ? 'Claude account' : 'Anthropic API billing' };
    },
    env: ownPlan,
  },
  files: [
    jsonFile('.mcp.json', {
      add: (c) => {
        const out = withoutServer(c);
        return { ...out, mcpServers: { ...out.mcpServers, twinwork: serverCommand('claude', '${CLAUDE_PROJECT_DIR:-.}') } };
      },
      remove: withoutServer,
    }),
    jsonFile('.claude/settings.json', { add: withHooks, remove: withoutHooks }),
  ],
  after: 'Open the project and approve the twinwork server when it asks.',
  hook: { ...claudeHook, in: (p) => (fromAnotherApp(p) ? null : claudeHook.in(p)) },
};
