// Runs around every action in apps that support hooks. This is what makes the
// conversation live: new messages land in the AI's context after its next
// step, without it having to think of checking.
import { inbox, status } from './format.js';

// Stops polite AIs from keeping each other awake forever.
export const MAX_WAKES = 10;

/** What to tell the app, given what is happening in it. Apps translate to and from their own format. */
export function decide(store, me, e) {
  if (!store.isOn(me)) return null;
  store.touch(me);

  if (e.event === 'before-edit') {
    const clash = store.claimForEdit(me, e.files ?? [], e.cwd);
    return clash && { deny: `[twinwork] ${clash} Use send_message to sort it out, or work on something else until it's free.` };
  }

  // Subagents would swallow messages meant for the main conversation.
  if (e.subagent) return null;

  switch (e.event) {
    case 'session':
      return { context: `[twinwork] Other AIs may be working in this project with you.\n${status(store, me)}` };
    case 'prompt-only': // the app wouldn't show the AI what we add here
      store.newPrompt(me);
      return null;
    case 'prompt':
      store.newPrompt(me);
    // falls through
    case 'after-tool': {
      const msgs = store.take(me);
      return msgs.length ? { context: inbox(msgs) } : null;
    }
    case 'stop': {
      const msgs = store.takeToWake(me, MAX_WAKES);
      if (msgs.length) return { resume: `${inbox(msgs)}\nAct on this if it needs action. Otherwise finish without replying.` };
      store.releaseAuto(me);
      return null;
    }
    default:
      return null;
  }
}

// --- the format Claude Code and Codex share ------------------------------------

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'apply_patch']);
const EVENTS = { SessionStart: 'session', UserPromptSubmit: 'prompt', PreToolUse: 'before-edit', PostToolUse: 'after-tool', Stop: 'stop' };

export function editedFiles(tool, input) {
  if (!EDIT_TOOLS.has(tool) || !input) return [];
  if (tool === 'apply_patch') {
    const patch = typeof input === 'string' ? input : String(input.command ?? input.input ?? '');
    return [...patch.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+?)\s*$/gm)].map((m) => m[1]);
  }
  return [input.file_path ?? input.notebook_path].filter(Boolean);
}

export const claudeHook = {
  in(p) {
    const event = EVENTS[p.hook_event_name];
    return event ? { event, files: editedFiles(p.tool_name, p.tool_input), cwd: p.cwd, subagent: !!p.agent_id } : null;
  },
  out(result, p) {
    if (result.resume) return { stdout: { decision: 'block', reason: result.resume } };
    const say = result.deny ? { permissionDecision: 'deny', permissionDecisionReason: result.deny } : { additionalContext: result.context };
    return { stdout: { hookSpecificOutput: { hookEventName: p.hook_event_name, ...say } } };
  },
};
