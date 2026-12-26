// GitHub Copilot: the terminal program, and Copilot in VS Code, which runs the
// same engine and reads the same project files.
import os from 'node:os';
import path from 'node:path';
import { firstExisting, hookCommand, inExtension, jsonFile, onPath, serverCommand } from '../files.js';
import { editedFiles } from '../hook.js';

// Copilot refuses an edit when a hook fails for any reason. A missing node or
// .twinwork folder must not lock everyone out of editing, so failures are
// swallowed; our own "no" is an answer on stdout, not an exit code.
const COMMAND = {
  type: 'command',
  bash: `${hookCommand('copilot')} || true`,
  powershell: `${hookCommand('copilot')}; exit 0`,
  timeoutSec: 15,
};

// The capitalised names make Copilot say which event it is. userPromptTransformed
// has no such form, but it is the only prompt event whose answer is used.
const HOOKS = {
  SessionStart: [COMMAND],
  userPromptTransformed: [COMMAND],
  PreToolUse: [{ ...COMMAND, matcher: 'Edit|Write' }],
  PostToolUse: [COMMAND],
  Stop: [COMMAND],
};

const EVENTS = { SessionStart: 'session', PreToolUse: 'before-edit', PostToolUse: 'after-tool', Stop: 'stop' };

// Copilot's own names (as reported under Claude's), then those of VS Code's older "Local" chat.
const EDITS = new Set([
  'Edit', 'Write',
  'create_file', 'replace_string_in_file', 'multi_replace_string_in_file', 'insert_edit_into_file', 'edit_notebook_file', 'apply_patch',
]);

function files(tool, input) {
  if (!EDITS.has(tool) || !input) return [];
  const patch = typeof input === 'string' ? input : (input.patch ?? input.input);
  if (patch) return editedFiles('apply_patch', patch);
  return [input.path, input.filePath, ...(input.replacements ?? []).map((r) => r?.filePath)].filter(Boolean);
}

function withoutServer(config) {
  const out = structuredClone(config);
  delete out.mcpServers?.twinwork;
  if (out.mcpServers && !Object.keys(out.mcpServers).length) delete out.mcpServers;
  return out;
}

const VS_CODE_STUB = 'github.copilot-chat'; // a script VS Code puts on PATH that only offers to install Copilot

export default {
  name: 'copilot',
  label: 'GitHub Copilot',
  detail: 'Your GitHub account',
  install: 'npm i -g @github/copilot',
  client: /copilot/i,
  find() {
    const p = onPath('copilot');
    if (p && !p.includes(VS_CODE_STUB)) return p;
    return firstExisting(path.join(os.homedir(), '.local', 'bin', 'copilot'), '/opt/homebrew/bin/copilot', '/usr/local/bin/copilot');
  },
  // Copilot in VS Code works without the terminal program.
  inEditor: () => !!inExtension('github.copilot-', (dir) => path.join(dir, 'package.json')),
  account: { login: ['login'] }, // it has no command that says whether you are signed in
  start: async (ctx) => (await import('../acp.js')).acpWorker({ ...ctx, args: ['--acp', ...(ctx.extra ?? [])] }),
  files: [
    jsonFile('.mcp.json', {
      // Claude Code reads this file too. One entry serves both: the server goes by who connects.
      add: (c) => (c.mcpServers?.twinwork ? c : { ...c, mcpServers: { ...c.mcpServers, twinwork: serverCommand('copilot') } }),
      remove: withoutServer,
    }),
    // This file is ours alone.
    { path: '.github/hooks/twinwork.json', add: () => `${JSON.stringify({ version: 1, hooks: HOOKS }, null, 2)}\n`, remove: () => null },
  ],
  after: 'Open the project and trust the folder when Copilot asks.',
  hook: {
    in(p) {
      let event = EVENTS[p.hook_event_name];
      // Being told to carry on comes back as a prompt. It isn't the person, so it doesn't count as one.
      if (p.transformedPrompt !== undefined) event = p.prompt?.startsWith('[twinwork]') ? 'after-tool' : 'prompt';
      return event ? { event, files: files(p.tool_name, p.tool_input), cwd: p.cwd, subagent: !!(p.agent_id ?? p.agentId) } : null;
    },
    out(result, p) {
      if (p.transformedPrompt !== undefined) return { stdout: { modifiedTransformedPrompt: `${p.transformedPrompt}\n\n${result.context}` } };
      let say = { additionalContext: result.context };
      if (result.deny) say = { permissionDecision: 'deny', permissionDecisionReason: result.deny };
      if (result.resume) say = { decision: 'block', reason: result.resume };
      // Copilot reads the top level, VS Code's older chat the nested part.
      return { stdout: { ...say, hookSpecificOutput: { hookEventName: p.hook_event_name, ...say } } };
    },
  },
};
