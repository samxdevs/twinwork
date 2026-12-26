import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { claudeHook, decide, editedFiles, MAX_WAKES } from '../src/hook.js';
import claude from '../src/apps/claude.js';
import { Store } from '../src/store.js';

// The whole way through, as the app sees it.
const hook = (s, me, payload) => {
  const event = claudeHook.in(payload);
  const result = event && decide(s, me, event);
  return result ? claudeHook.out(result, payload).stdout : null;
};
const fresh = () => new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'twinwork-')));

test('a message lands in the other agent\'s context after its next action', () => {
  const s = fresh();
  s.send('chatgpt', 'the API returns { id, name }');
  const out = hook(s, 'claude', { hook_event_name: 'PostToolUse', tool_name: 'Bash' });
  assert.equal(out.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.match(out.hookSpecificOutput.additionalContext, /returns \{ id, name \}/);
  assert.equal(hook(s, 'claude', { hook_event_name: 'PostToolUse' }), null);
});

test('subagents do not swallow messages', () => {
  const s = fresh();
  s.send('chatgpt', 'hi');
  assert.equal(hook(s, 'claude', { hook_event_name: 'PostToolUse', agent_id: 'sub' }), null);
  assert.equal(s.peek('claude').length, 1);
});

test('editing a file the other agent is editing is blocked, in both apps\' formats', () => {
  const s = fresh();
  const edit = { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(s.root, 'src/a.js') }, cwd: s.root };
  const patch = { hook_event_name: 'PreToolUse', tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Update File: src/a.js\n@@\n-x\n+y\n*** End Patch' }, cwd: s.root };
  assert.equal(hook(s, 'claude', edit), null);
  const out = hook(s, 'chatgpt', patch);
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /claude is working on src\/a\.js/);
  hook(s, 'claude', { hook_event_name: 'Stop' });
  assert.equal(hook(s, 'chatgpt', patch), null);
});

test('every file in a patch is found, including moves', () => {
  const command = '*** Begin Patch\n*** Add File: a b.js\n+x\n*** Update File: c.js\n*** Move to: d.js\n*** Delete File: e.js\n*** End Patch';
  assert.deepEqual(editedFiles('apply_patch', { command }), ['a b.js', 'c.js', 'd.js', 'e.js']);
});

test('a waiting message keeps the turn going, routine updates do not', () => {
  const s = fresh();
  s.addTasks('chatgpt', [{ title: 'x' }]);
  assert.equal(hook(s, 'claude', { hook_event_name: 'Stop' }), null);
  s.send('chatgpt', 'can you check auth.js?');
  const out = hook(s, 'claude', { hook_event_name: 'Stop' });
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /check auth\.js/);
});

test('two chatty agents cannot keep each other awake forever', () => {
  const s = fresh();
  const stop = () => {
    s.send('chatgpt', 'thanks!');
    return hook(s, 'claude', { hook_event_name: 'Stop' });
  };
  for (let i = 0; i < MAX_WAKES; i++) assert.equal(stop().decision, 'block');
  assert.equal(stop(), null);
  hook(s, 'claude', { hook_event_name: 'UserPromptSubmit' });
  assert.equal(stop().decision, 'block');
});

test('switched off means silent, and nothing is lost', () => {
  const s = fresh();
  s.send('chatgpt', 'hello');
  const after = { hook_event_name: 'PostToolUse', tool_name: 'Bash' };
  s.setOn('claude', false);
  assert.equal(hook(s, 'claude', after), null);
  s.setOn('claude', true);
  s.setPaused(true);
  assert.equal(hook(s, 'claude', after), null);
  s.setPaused(false);
  assert.match(hook(s, 'claude', after).hookSpecificOutput.additionalContext, /hello/);
});

test('an event we do not know is ignored', () => {
  assert.equal(hook(fresh(), 'claude', { hook_event_name: 'Notification' }), null);
});

test('other apps running Claude\'s hooks do not pass for Claude', () => {
  const payload = { hook_event_name: 'PostToolUse', tool_name: 'Bash' };
  assert.equal(claude.hook.in(payload).event, 'after-tool');
  assert.equal(claude.hook.in({ ...payload, timestamp: 1 }), null);
  assert.equal(claude.hook.in({ ...payload, cursor_version: '3.0' }), null);
});

test('a prompt that can\'t carry messages leaves them waiting', () => {
  const s = fresh();
  s.send('claude', 'hi');
  assert.equal(decide(s, 'cursor', { event: 'prompt-only' }), null);
  assert.equal(s.peek('cursor').length, 1);
});
