import { CLI, hookCommand, jsonFile, onPath, serverCommand } from '../files.js';

const EVENTS = { SessionStart: 'session', BeforeAgent: 'prompt', BeforeTool: 'before-edit', AfterTool: 'after-tool', AfterAgent: 'stop' };
const EDIT_TOOLS = ['write_file', 'replace'];

// Gemini CLI feeds the reason we give for not stopping back in as a new
// prompt. Starting it with this is how we tell it from one the user typed.
const RESUMED = '[twinwork] Before you finish:\n';

const ours = (h) => String(h?.command ?? '').includes(CLI);
const drop = (obj, key) => {
  if (obj[key] && !Object.keys(obj[key]).length) delete obj[key];
};

/** Our server and hooks in the settings file that Gemini CLI and Qwen Code, which grew out of it, share. */
export function settingsFile(file, name, { events, timeout }) {
  function remove(settings) {
    const out = structuredClone(settings);
    if (out.mcpServers) {
      delete out.mcpServers.twinwork;
      drop(out, 'mcpServers');
    }
    for (const [event, groups] of Object.entries(out.hooks ?? {})) {
      if (!Array.isArray(groups)) continue; // a switch, not a list of hooks
      const kept = groups.map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h) => !ours(h)) })).filter((g) => g.hooks.length);
      if (kept.length) out.hooks[event] = kept;
      else delete out.hooks[event];
    }
    drop(out, 'hooks');
    return out;
  }

  function add(settings) {
    const out = remove(settings);
    // trust: don't ask before each of our own tools. It covers this server only.
    out.mcpServers = { ...out.mcpServers, twinwork: { ...serverCommand(name), trust: true } };
    out.hooks = { ...out.hooks };
    for (const [event, matcher] of events) {
      // A relative path, because hooks start in the project folder and Gemini
      // CLI pastes its folder variable in already quoted, which breaks inside our quotes.
      const handler = { name: 'twinwork', type: 'command', command: hookCommand(name), timeout };
      out.hooks[event] = [...(out.hooks[event] ?? []), { ...(matcher ? { matcher } : {}), hooks: [handler] }];
    }
    return out;
  }
  return jsonFile(file, { add, remove });
}

export default {
  name: 'gemini',
  label: 'Gemini CLI',
  // Google moved personal accounts, free and paid, to Antigravity on 18 June 2026.
  detail: 'A Gemini API key or a company Google account. For a personal Google account, use Antigravity.',
  install: 'npm i -g @google/gemini-cli',
  client: /^gemini-cli/i,
  find: () => onPath('gemini'),
  async start(ctx) {
    const { acpWorker } = await import('../acp.js');
    // In a folder it hasn't been told to trust, Gemini CLI drops our tools
    // without a word. The user chose this folder, so trust it for this session.
    // It can't create a file through us: it doesn't understand the answer that there is none yet.
    return acpWorker({ ...ctx, ownFiles: true, args: ['--acp', ...(ctx.extra ?? [])], env: { ...(ctx.env ?? process.env), GEMINI_CLI_TRUST_WORKSPACE: 'true' } });
  },
  files: [
    settingsFile('.gemini/settings.json', 'gemini', {
      events: Object.keys(EVENTS).map((e) => [e, e === 'BeforeTool' && `^(${EDIT_TOOLS.join('|')})$`]),
      timeout: 15_000, // milliseconds here, unlike everyone else
    }),
  ],
  after: 'Open the project in Gemini CLI and trust the folder when it asks.',
  hook: {
    in(p) {
      let event = EVENTS[p.hook_event_name];
      if (!event) return null;
      // Not a new prompt, so it must not reset the limit on how often others can wake this AI.
      if (event === 'prompt' && String(p.prompt ?? '').startsWith(RESUMED)) event = 'after-tool';
      const files = event === 'before-edit' && EDIT_TOOLS.includes(p.tool_name) ? [p.tool_input?.file_path].filter(Boolean) : [];
      // Gemini CLI doesn't say when a subagent is the one acting.
      return { event, files, cwd: p.cwd, subagent: false };
    },
    out(result, p) {
      if (result.deny) return { stdout: { decision: 'deny', reason: result.deny } };
      if (result.resume) return { stdout: { decision: 'deny', reason: RESUMED + result.resume } };
      return { stdout: { hookSpecificOutput: { hookEventName: p.hook_event_name, additionalContext: result.context } } };
    },
  },
};
