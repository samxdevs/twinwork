import { onPath } from '../files.js';
import { claudeHook } from '../hook.js';
import { settingsFile } from './gemini.js';

const EDIT_TOOLS = ['write_file', 'edit', 'notebook_edit'];

export default {
  name: 'qwen',
  label: 'Qwen Code',
  detail: 'Your Qwen plan or an API key',
  install: 'npm i -g @qwen-code/qwen-code',
  client: /^qwen-(cli|code)/i,
  find: () => onPath('qwen'),
  start: async (ctx) => (await import('../acp.js')).acpWorker({ ...ctx, args: ['--acp', ...(ctx.extra ?? [])] }),
  files: [
    settingsFile('.qwen/settings.json', 'qwen', {
      events: [['SessionStart'], ['UserPromptSubmit'], ['PreToolUse', `^(${EDIT_TOOLS.join('|')})$`], ['PostToolUse'], ['Stop']],
      timeout: 15,
    }),
  ],
  after: 'Open the project in Qwen Code and approve the twinwork server and hooks when it asks.',
  // Claude Code's format, with its own tool names.
  hook: {
    in(p) {
      const e = claudeHook.in(p);
      if (!e) return null;
      const files = EDIT_TOOLS.includes(p.tool_name) ? [p.tool_input?.file_path ?? p.tool_input?.notebook_path].filter(Boolean) : [];
      return { ...e, files };
    },
    out: claudeHook.out,
  },
};
