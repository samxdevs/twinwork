import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import claudeApp from '../src/apps/claude.js';
import copilot from '../src/apps/copilot.js';
import cursor from '../src/apps/cursor.js';
import { decide } from '../src/hook.js';
import { Store } from '../src/store.js';

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'twinwork-')));
const json = (v) => `${JSON.stringify(v, null, 2)}\n`;
const file = (app, p) => app.files.find((f) => f.path === p);

// Payloads as recorded from Copilot CLI 1.0.129.
const cop = (hook_event_name, more = {}) => ({ hook_event_name, session_id: 'd72245fd', timestamp: '2026-12-25T19:48:08.350Z', cwd: '/p', ...more });
const copPrompt = (prompt) => ({ sessionId: 'd72245fd', timestamp: 1798228088431, cwd: '/p', prompt, transformedPrompt: `<now/>\n\n${prompt}` });
// From Cursor's hooks reference and the source of its CLI 2026.12.23.
const cur = (hook_event_name, more = {}) => ({
  conversation_id: 'c1', generation_id: 'g1', model: 'auto', hook_event_name, cursor_version: '2026.12.23', workspace_roots: ['/p'], user_email: null, transcript_path: null, ...more,
});
const claude = { session_id: 'x', transcript_path: '/t.jsonl', cwd: '/p', permission_mode: 'default', hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: '/p/a.js' } };

test('settings: adding twice changes nothing more, and removing restores the original', () => {
  const originals = {
    '.mcp.json': json({ mcpServers: { other: { command: 'z' } } }),
    '.cursor/mcp.json': json({ mcpServers: { other: { command: 'z' } } }),
    '.cursor/hooks.json': json({ version: 1, hooks: { stop: [{ command: './mine.sh' }], afterFileEdit: [{ command: 'fmt' }] } }),
  };
  for (const f of [...copilot.files, ...cursor.files]) {
    for (const before of [null, originals[f.path]].filter((x) => x !== undefined)) {
      const once = f.add(before);
      assert.match(once, /twinwork/, f.path);
      assert.equal(f.add(once), once, f.path);
      assert.equal(f.remove(once), before, f.path);
    }
  }
  const hooks = JSON.parse(file(cursor, '.cursor/hooks.json').add(originals['.cursor/hooks.json'])).hooks;
  assert.equal(hooks.stop.length, 2);
  assert.equal(hooks.afterFileEdit.length, 1);
});

test('Copilot shares the entry Claude Code already has in .mcp.json', () => {
  const claudes = json({ mcpServers: { twinwork: { command: 'node', args: ['x', 'mcp', '--as', 'claude'] } } });
  assert.equal(file(copilot, '.mcp.json').add(claudes), claudes);
  assert.ok(copilot.client.test('copilot-cli'));
  assert.ok(cursor.client.test('Cursor'));
  assert.ok(!copilot.client.test('claude-code') && !cursor.client.test('claude-code'));
});

test('a Copilot hook that cannot run never blocks an edit', { skip: process.platform === 'win32' }, () => {
  const { hooks } = JSON.parse(file(copilot, '.github/hooks/twinwork.json').add(null));
  const r = spawnSync('bash', ['-c', hooks.PreToolUse[0].bash], { cwd: tmp(), input: '{}', encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});

test('the Cursor server starts whether or not ${workspaceFolder} is filled in', () => {
  const root = tmp();
  const run = path.join(root, '.twinwork', 'runtime');
  fs.mkdirSync(run, { recursive: true });
  fs.writeFileSync(path.join(run, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(path.join(run, 'cli.js'), 'console.log(process.argv.slice(2).join(" "))');
  const { args } = JSON.parse(file(cursor, '.cursor/mcp.json').add(null)).mcpServers.twinwork;
  const start = (a, cwd) => spawnSync(process.execPath, a, { cwd, encoding: 'utf8' }).stdout.trim();
  assert.equal(start(args, root), 'mcp --as cursor');
  assert.equal(start(args.map((a) => a.replace('${workspaceFolder}', root)), os.tmpdir()), 'mcp --as cursor');
});

test('Copilot: events and files come through', () => {
  const read = (p) => copilot.hook.in(p);
  assert.equal(read(cop('SessionStart', { source: 'new' })).event, 'session');
  assert.equal(read(copPrompt('do it')).event, 'prompt');
  assert.equal(read(cop('PostToolUse', { tool_name: 'Bash', tool_input: {} })).event, 'after-tool');
  assert.equal(read(cop('Stop', { stop_reason: 'end_turn', stop_hook_active: false })).event, 'stop');
  assert.equal(read(cop('SessionEnd')), null);
  assert.equal(read(cop('PostToolUse', { agent_id: 'sub' })).subagent, true);

  const files = (tool_name, tool_input) => read(cop('PreToolUse', { tool_name, tool_input })).files;
  assert.deepEqual(files('Write', { path: '/p/new.txt', file_text: 'x' }), ['/p/new.txt']);
  assert.deepEqual(files('Edit', { path: '/p/a.txt', old_str: 'a', new_str: 'b' }), ['/p/a.txt']);
  assert.deepEqual(files('Edit', '*** Begin Patch\n*** Update File: a.txt\n*** Delete File: b.txt\n*** End Patch'), ['a.txt', 'b.txt']);
  assert.deepEqual(files('Bash', { command: 'ls' }), []);
  // VS Code's older chat
  assert.deepEqual(files('create_file', { filePath: '/p/a', content: '' }), ['/p/a']);
  assert.deepEqual(files('multi_replace_string_in_file', { replacements: [{ filePath: '/p/a' }, { filePath: '/p/b' }] }), ['/p/a', '/p/b']);
});

test('Copilot: answers have the shape it reads', () => {
  const say = (result, p) => copilot.hook.out(result, p).stdout;
  assert.equal(say({ context: 'hi' }, cop('PostToolUse')).additionalContext, 'hi');
  assert.equal(say({ context: 'hi' }, copPrompt('do it')).modifiedTransformedPrompt, '<now/>\n\ndo it\n\nhi');
  const no = say({ deny: 'busy' }, cop('PreToolUse'));
  assert.deepEqual([no.permissionDecision, no.permissionDecisionReason], ['deny', 'busy']);
  assert.equal(no.hookSpecificOutput.permissionDecision, 'deny');
  const on = say({ resume: 'read this' }, cop('Stop'));
  assert.deepEqual([on.decision, on.reason], ['block', 'read this']);
});

test('Cursor: events and files come through', () => {
  const read = (p) => cursor.hook.in(p);
  assert.deepEqual(read(cur('sessionStart', { session_id: 'c1', composer_mode: 'agent' })), { event: 'session', files: [], cwd: '/p', subagent: false });
  assert.equal(read(cur('beforeSubmitPrompt', { prompt: 'do it', attachments: [] })).event, 'prompt-only');
  assert.equal(read(cur('postToolUse', { tool_name: 'Shell', tool_output: '{}', cwd: '/p' })).event, 'after-tool');
  assert.equal(read(cur('stop', { status: 'completed', loop_count: 0 })).event, 'stop');
  assert.equal(read(cur('afterFileEdit', { file_path: '/p/a' })), null);
  assert.equal(read(cur('postToolUse', { parent_tool_call_id: 't1' })).subagent, true);

  const files = (tool_name, tool_input) => read(cur('preToolUse', { tool_name, tool_input, cwd: '/p' })).files;
  assert.deepEqual(files('Write', { file_path: '/p/a.js', content: '' }), ['/p/a.js']);
  assert.deepEqual(files('Delete', { path: 'b.js' }), ['b.js']);
  assert.deepEqual(files('ApplyPatch', '*** Begin Patch\n*** Add File: c.js\n+x\n*** End Patch'), ['c.js']);
  assert.deepEqual(files('TodoWrite', { path: 'x' }), []);
});

test('Cursor: answers have the shape it reads', () => {
  const say = (result) => cursor.hook.out(result).stdout;
  assert.deepEqual(say({ context: 'hi' }), { additional_context: 'hi' });
  assert.equal(say({ context: 'x'.repeat(20_000) }).additional_context.length, 10_000);
  assert.deepEqual(say({ deny: 'busy' }), { permission: 'deny', user_message: 'busy', agent_message: 'busy' });
  assert.deepEqual(say({ resume: 'read this' }), { followup_message: 'read this' });
});

test('being woken by a teammate is not mistaken for a new prompt', () => {
  const store = new Store(tmp());
  for (const [app, promptOf] of [[copilot, copPrompt], [cursor, (prompt) => cur('beforeSubmitPrompt', { prompt })]]) {
    store.send('claude', 'look at this');
    const stop = app === copilot ? cop('Stop') : cur('stop', { status: 'completed', loop_count: 0 });
    const { resume } = decide(store, app.name, app.hook.in(stop));
    const again = app.hook.in(promptOf(resume));
    if (again) decide(store, app.name, again);
    assert.equal(store.state().wakes[app.name], 1);
  }
});

test('a prompt in Cursor uses up no messages, since it may not show them', () => {
  const store = new Store(tmp());
  store.send('claude', 'hi');
  assert.equal(decide(store, 'cursor', cursor.hook.in(cur('beforeSubmitPrompt', { prompt: 'go' }))), null);
  assert.equal(store.peek('cursor').length, 1);
});

test('neither passes for Claude when it runs Claude Code\'s hooks', () => {
  assert.equal(claudeApp.hook.in(claude).event, 'before-edit');
  assert.equal(claudeApp.hook.in({ ...cop('PreToolUse'), hook_event_name: 'PreToolUse' }), null);
  assert.equal(claudeApp.hook.in({ ...cur('preToolUse'), hook_event_name: 'PreToolUse' }), null);
});

test('Cursor is found by its name, and another program called agent is not', { skip: process.platform === 'win32' }, () => {
  const dir = tmp();
  const { PATH, HOME } = process.env;
  try {
    Object.assign(process.env, { PATH: dir, HOME: dir });
    fs.writeFileSync(path.join(dir, 'agent'), '');
    assert.equal(cursor.find(), null);
    fs.rmSync(path.join(dir, 'agent'));
    fs.mkdirSync(path.join(dir, 'cursor-agent-files'));
    fs.writeFileSync(path.join(dir, 'cursor-agent-files', 'cursor-agent'), '');
    fs.symlinkSync(path.join(dir, 'cursor-agent-files', 'cursor-agent'), path.join(dir, 'agent'));
    assert.equal(cursor.find(), path.join(dir, 'agent'));
  } finally {
    Object.assign(process.env, { PATH, HOME });
  }
});
