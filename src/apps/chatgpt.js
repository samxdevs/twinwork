import fs from 'node:fs';
import path from 'node:path';
import { firstExisting, hookCommand, inExtension, localServer, onPath, serverCommand } from '../files.js';
import { claudeHook } from '../hook.js';
import { runTurn } from '../proc.js';
import { UserError } from '../store.js';

const START = '# >>> twinwork >>> (added by `twinwork init`, removed by `twinwork remove`)';
const END = '# <<< twinwork <<<';
const EVENTS = [['SessionStart'], ['UserPromptSubmit'], ['PreToolUse', 'apply_patch|Edit|Write'], ['PostToolUse'], ['Stop']];

function block() {
  const { command, args } = serverCommand('chatgpt');
  const lines = [
    START,
    '[mcp_servers.twinwork]',
    `command = ${JSON.stringify(command)}`,
    `args = ${JSON.stringify(args)}`,
    'tool_timeout_sec = 90',
    'default_tools_approval_mode = "approve"',
  ];
  for (const [event, matcher] of EVENTS) {
    lines.push('', `[[hooks.${event}]]`);
    if (matcher) lines.push(`matcher = ${JSON.stringify(matcher)}`);
    lines.push(`[[hooks.${event}.hooks]]`, 'type = "command"', `command = ${JSON.stringify(hookCommand('chatgpt'))}`, 'timeout = 15');
  }
  return [...lines, END].join('\n');
}

function withoutBlock(toml) {
  const a = toml.indexOf(START);
  if (a < 0) return toml;
  const b = toml.indexOf(END, a);
  if (b < 0) throw new UserError('.codex/config.toml has a twinwork section with no end marker. Delete that section and try again.');
  const before = toml.slice(0, a).trimEnd();
  const after = toml.slice(b + END.length).trim();
  return [before, after].filter(Boolean).join('\n\n') + (before || after ? '\n' : '');
}

function ownPlan() {
  // `codex exec` charges this key, if it's set, instead of using the plan.
  const { CODEX_API_KEY, ...env } = process.env;
  return env;
}

function start({ root, name, bin, store, extra = [], log, activity }) {
  const { command, args: server } = localServer(name, root);
  const set = (key, value) => ['-c', `mcp_servers.twinwork.${key}=${JSON.stringify(value)}`];
  const has = (...flags) => extra.some((a) => flags.some((f) => a === f || a.startsWith(`${f}=`)));
  const env = ownPlan();
  let id = null;

  return {
    async turn(prompt, { signal } = {}) {
      const args = ['exec', '--json', '--skip-git-repo-check', '-C', root];
      if (!has('--sandbox', '-s')) args.push('--sandbox', 'workspace-write');
      // Passed here so it works before the user has marked the project as trusted.
      args.push(...set('command', command), ...set('args', server), ...set('tool_timeout_sec', 90));
      args.push(...set('default_tools_approval_mode', 'approve'), ...extra);
      args.push(...(id ? ['resume', id, '-'] : ['-']));

      let text = '';
      let problem = null;
      const onLine = (line) => {
        let e;
        try {
          e = JSON.parse(line);
        } catch {
          return; // progress text
        }
        if (e.type === 'thread.started') id = e.thread_id;
        if (e.type === 'item.completed' && e.item?.type === 'agent_message') text = e.item.text;
        if (e.type === 'item.completed' && e.item?.type === 'file_change' && e.item.status === 'completed' && Array.isArray(e.item.changes)) {
          // Trust belongs to the user. A blanket bypass would also enable unrelated project hooks.
          const files = e.item.changes.map((c) => c?.path).filter((p) => typeof p === 'string' && p);
          try {
            store.edited(name, files);
          } catch (error) {
            problem = error.message;
          }
        }
        if (e.type === 'turn.failed') problem = e.error?.message ?? 'The turn failed.';
      };
      try {
        await runTurn({ bin, args, cwd: root, env, input: prompt, onLine, log, activity, signal });
      } catch (e) {
        throw problem ? new Error(problem) : e;
      }
      if (problem) throw new Error(problem);
      return { text };
    },
    close() {},
  };
}

export default {
  name: 'chatgpt',
  label: 'ChatGPT (Codex)',
  detail: 'Your ChatGPT plan',
  install: 'npm i -g @openai/codex',
  client: /^codex/i,
  find: () =>
    process.env.TWINWORK_CODEX ||
    onPath('codex') ||
    firstExisting('/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex') ||
    inExtension('openai.chatgpt-', (d) => {
      const bin = path.join(d, 'bin');
      if (!fs.existsSync(bin)) return null;
      return firstExisting(...fs.readdirSync(bin).map((n) => path.join(bin, n, process.platform === 'win32' ? 'codex.exe' : 'codex')));
    }),
  start,
  account: {
    login: ['login'],
    status: ['login', 'status'],
    read({ out }) {
      if (/^not logged in/im.test(out)) return { in: false };
      const how = /^logged in using (.+)$/im.exec(out)?.[1];
      return how ? { in: true, plan: /chatgpt/i.test(how) ? 'ChatGPT account' : 'OpenAI API billing' } : null;
    },
    env: ownPlan,
  },
  files: [
    {
      path: '.codex/config.toml',
      add(text) {
        const rest = withoutBlock(text ?? '');
        if (/^\s*\[mcp_servers\.twinwork\]/m.test(rest)) {
          throw new UserError('.codex/config.toml already has its own [mcp_servers.twinwork] section. Remove it and try again.');
        }
        return `${rest ? `${rest.trimEnd()}\n\n` : ''}${block()}\n`;
      },
      remove: (text) => withoutBlock(text) || null,
    },
  ],
  after: 'Trust the project, then trust the twinwork hooks: Settings > Hooks in the desktop app, or /hooks in the Codex terminal.',
  hook: claudeHook,
};
