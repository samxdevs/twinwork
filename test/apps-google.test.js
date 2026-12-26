import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import antigravity from '../src/apps/antigravity.js';
import gemini from '../src/apps/gemini.js';
import qwen from '../src/apps/qwen.js';
import { decide, MAX_WAKES } from '../src/hook.js';
import { Store } from '../src/store.js';

const apps = [gemini, antigravity, qwen];
const fresh = () => new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'twinwork-')));
const file = (app, end) => app.files.find((f) => f.path.endsWith(end));
const json = (x) => `${JSON.stringify(x, null, 2)}\n`;

/** What the app would get back, going through the real decision in between. */
function round(app, store, payload) {
  const event = app.hook.in(payload);
  const result = event && decide(store, app.name, event);
  return result ? app.hook.out(result, payload).stdout : null;
}

test('connecting twice changes nothing more, and disconnecting an untouched project leaves no file', () => {
  for (const app of apps) {
    for (const f of app.files) {
      const once = f.add(null);
      assert.equal(f.add(once), once, f.path);
      assert.equal(f.remove(once), null, f.path);
      assert.ok(!once.includes(process.cwd()) && !once.includes(os.homedir()), `${f.path} can be committed`);
    }
  }
});

test('other settings, servers and hooks come through unharmed', () => {
  const settings = json({
    theme: 'dark',
    mcpServers: { db: { command: 'db-server', env: { URL: '$DB' } } },
    hooks: {
      BeforeTool: [{ matcher: 'run_shell_command', sequential: true, hooks: [{ type: 'command', command: './check.sh' }] }],
      PreToolUse: [{ matcher: '^edit$', hooks: [{ type: 'command', command: './lint.sh' }] }],
    },
  });
  const before = {
    '.gemini/settings.json': settings,
    '.qwen/settings.json': settings,
    '.agents/mcp_config.json': json({ mcpServers: { db: { command: 'db-server' } } }),
    '.agents/hooks.json': json({ lint: { PostToolUse: [{ matcher: 'edit_file', hooks: [{ command: './lint.sh' }] }] } }),
  };
  for (const f of apps.flatMap((a) => a.files)) {
    const text = before[f.path];
    const added = f.add(text);
    assert.match(added, /db-server|lint\.sh/);
    assert.match(added, /twinwork/);
    assert.equal(f.remove(added), text, f.path);
    assert.equal(f.remove(text), text, f.path);
  }
});

test('only our own server is trusted', () => {
  for (const app of [gemini, qwen]) {
    const { mcpServers } = JSON.parse(app.files[0].add(json({ mcpServers: { db: { command: 'x' } } })));
    assert.equal(mcpServers.twinwork.trust, true);
    assert.equal(mcpServers.db.trust, undefined);
  }
  const [, approve] = JSON.parse(file(antigravity, 'hooks.json').add(null)).twinwork.PreToolUse;
  const matches = (name) => new RegExp(approve.matcher).test(name);
  assert.ok(matches('mcp_twinwork_send_message'));
  for (const name of ['mcp_db_send_message', 'mcp_twinwork_send_message_x', 'run_command', 'call_mcp_tool']) assert.ok(!matches(name), name);
  const { stdout } = spawnSync(approve.hooks[0].command, { shell: true, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(stdout), { decision: 'auto_approve' });
});

test('each app reads the timeout in its own unit', () => {
  const timeout = (app, event) => JSON.parse(app.files[0].add(null)).hooks[event][0].hooks[0].timeout;
  assert.equal(timeout(gemini, 'BeforeTool'), 15_000);
  assert.equal(timeout(qwen, 'PreToolUse'), 15);
});

test('the hook commands find twinwork from the folder each app starts them in', () => {
  const command = (app) => JSON.stringify(app.files.map((f) => f.add(null)));
  assert.match(command(gemini), /node [\\"]+\.twinwork\/runtime\/cli\.js[\\"]+ hook --as gemini/);
  assert.match(command(qwen), /node [\\"]+\.twinwork\/runtime\/cli\.js[\\"]+ hook --as qwen/);
  assert.match(command(antigravity), /node [\\"]+\.\.\/\.twinwork\/runtime\/cli\.js[\\"]+ hook --as antigravity/);
});

// --- hooks: payloads as the real programs send them ----------------------------

const at = (root) => ({ session_id: 's', transcript_path: '/t.jsonl', cwd: root, timestamp: '2026-12-25T19:49:10.381Z' });
const agy = (root) => ({ conversationId: 'c', rootConversationId: 'c', workspacePaths: [root], cwd: root, transcriptPath: '/t.jsonl', modelName: 'm' });

const PAYLOADS = {
  gemini: (root) => ({
    session: { ...at(root), hook_event_name: 'SessionStart', source: 'startup' },
    prompt: { ...at(root), hook_event_name: 'BeforeAgent', prompt: 'write a file' },
    edit: { ...at(root), hook_event_name: 'BeforeTool', tool_name: 'replace', tool_input: { file_path: path.join(root, 'a.txt'), instruction: 'i', old_string: 'x', new_string: 'y' } },
    read: { ...at(root), hook_event_name: 'BeforeTool', tool_name: 'read_file', tool_input: { file_path: 'a.txt' } },
    after: { ...at(root), hook_event_name: 'AfterTool', tool_name: 'write_file', tool_input: { file_path: 'a.txt', content: 'hi' }, tool_response: { llmContent: 'ok' } },
    stop: { ...at(root), hook_event_name: 'AfterAgent', prompt: 'write a file', prompt_response: 'Done.', stop_hook_active: false },
    other: { ...at(root), hook_event_name: 'BeforeModel' },
  }),
  qwen: (root) => ({
    session: { ...at(root), hook_event_name: 'SessionStart', permission_mode: 'default', source: 'startup', model: 'm' },
    prompt: { ...at(root), hook_event_name: 'UserPromptSubmit', prompt: 'write a file', submitted_prompt: 'write a file' },
    edit: { ...at(root), hook_event_name: 'PreToolUse', tool_name: 'edit', tool_input: { file_path: path.join(root, 'a.txt'), old_string: 'x', new_string: 'y' }, tool_use_id: 'u' },
    read: { ...at(root), hook_event_name: 'PreToolUse', tool_name: 'read_file', tool_input: { file_path: 'a.txt' } },
    after: { ...at(root), hook_event_name: 'PostToolUse', tool_name: 'write_file', tool_input: { file_path: 'a.txt', content: 'hi' }, tool_response: {} },
    stop: { ...at(root), hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: 'Done.' },
    other: { ...at(root), hook_event_name: 'Notification' },
  }),
  antigravity: (root) => ({
    session: { ...agy(root), hookEventName: 'SessionStart' },
    prompt: { ...agy(root), hookEventName: 'PreInvocation', invocationNum: 0, initialNumSteps: 1 },
    edit: { ...agy(root), hookEventName: 'PreToolUse', stepIdx: 4, toolCall: { id: 't', name: 'edit_file', args: { Path: path.join(root, 'a.txt'), Target: 'x', Replacement: 'y' } } },
    read: { ...agy(root), hookEventName: 'PreToolUse', stepIdx: 4, toolCall: { id: 't', name: 'read_file', args: { Path: 'a.txt' } } },
    after: { ...agy(root), hookEventName: 'PreInvocation', invocationNum: 1, initialNumSteps: 5 },
    stop: { ...agy(root), hookEventName: 'Stop', executionNum: 0, terminationReason: 'NO_TOOL_CALL', fullyIdle: true, continuationActive: false },
    other: { ...agy(root), hookEventName: 'PostInvocation' },
  }),
};

const context = (app, out) => (app === antigravity ? out.injectSteps[0].systemMessage.systemMessage : out.hookSpecificOutput.additionalContext);
const denial = (app, out) => (app === qwen ? [out.hookSpecificOutput.permissionDecision, out.hookSpecificOutput.permissionDecisionReason] : [out.decision, out.reason]);
const KEEP_GOING = { gemini: 'deny', qwen: 'block', antigravity: 'continue' };

for (const app of apps) {
  test(`${app.name}: messages arrive at the start, with a prompt and after a step`, () => {
    const s = fresh();
    const p = PAYLOADS[app.name](s.root);
    assert.match(context(app, round(app, s, p.session)), /Other AIs may be working/);
    for (const key of ['prompt', 'after']) {
      assert.equal(round(app, s, p[key]), null);
      s.send('claude', `the API returns ${key}`);
      const out = round(app, s, p[key]);
      assert.match(context(app, out), new RegExp(`returns ${key}`));
      if (app !== antigravity) assert.equal(out.hookSpecificOutput.hookEventName, p[key].hook_event_name);
    }
    assert.equal(app.hook.in(p.other), null);
  });

  test(`${app.name}: a file someone else is editing is off limits until they're done`, () => {
    const s = fresh();
    const p = PAYLOADS[app.name](s.root);
    s.claim('claude', ['a.txt']);
    const [decision, reason] = denial(app, round(app, s, p.edit));
    assert.equal(decision, 'deny');
    assert.match(reason, /claude is working on a\.txt/);
    assert.equal(round(app, s, p.read), null);
    s.release('claude');
    assert.equal(round(app, s, p.edit), null);
    assert.equal(s.state().claims[0].by, app.name);
    round(app, s, p.stop);
    assert.equal(s.state().claims.length, 0);
  });

  test(`${app.name}: a late message keeps it going, but not forever`, () => {
    const s = fresh();
    const p = PAYLOADS[app.name](s.root);
    for (let i = 0; i < MAX_WAKES; i++) {
      s.send('claude', 'one more thing');
      const out = round(app, s, p.stop);
      assert.equal(out.decision, KEEP_GOING[app.name]);
      assert.match(out.reason, /one more thing/);
      // What the app reports when it picks that up must not look like a new prompt from the user.
      if (app === gemini) round(app, s, { ...p.prompt, prompt: out.reason });
      if (app === antigravity) round(app, s, { ...p.after, invocationNum: i + 2 });
    }
    s.send('claude', 'one more thing');
    assert.equal(round(app, s, p.stop), null);
    round(app, s, p.prompt);
    s.send('claude', 'one more thing');
    assert.ok(round(app, s, p.stop));
  });
}

test('subagents are recognised where the app says so', () => {
  const root = '/p';
  assert.equal(antigravity.hook.in({ ...PAYLOADS.antigravity(root).after, conversationId: 'child' }).subagent, true);
  assert.equal(antigravity.hook.in(PAYLOADS.antigravity(root).after).subagent, false);
  assert.equal(qwen.hook.in({ ...PAYLOADS.qwen(root).after, agent_id: 'a' }).subagent, true);
  assert.equal(qwen.hook.in(PAYLOADS.qwen(root).after).subagent, false);
});

test('other ways of naming the file and the folder', () => {
  const notebook = { ...PAYLOADS.qwen('/p').edit, tool_name: 'notebook_edit', tool_input: { notebook_path: '/p/n.ipynb' } };
  assert.deepEqual(qwen.hook.in(notebook).files, ['/p/n.ipynb']);
  assert.equal(antigravity.hook.in({ ...PAYLOADS.antigravity('/p').edit, cwd: '' }).cwd, '/p');
});

test('each app is recognised by the name it gives, and not by another\'s', () => {
  const sent = { gemini: 'gemini-cli-mcp-client', qwen: 'qwen-cli-mcp-client-twinwork', antigravity: 'antigravity-client' };
  for (const app of apps) {
    for (const [name, client] of Object.entries(sent)) assert.equal(app.client.test(client), name === app.name, `${app.name} / ${client}`);
  }
});

test('the Antigravity editor is not mistaken for the program that can run on its own', { skip: process.platform === 'win32' }, (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'twinwork-')));
  const put = (...p) => {
    const f = path.join(home, ...p);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, '');
    return f;
  };
  const old = { HOME: process.env.HOME, PATH: process.env.PATH };
  t.after(() => Object.assign(process.env, old));
  process.env.HOME = home;
  process.env.PATH = path.join(home, 'bin');

  const editor = put('Antigravity IDE.app', 'Contents', 'Resources', 'app', 'bin', 'antigravity-ide');
  fs.mkdirSync(path.join(home, 'bin'));
  fs.symlinkSync(editor, path.join(home, 'bin', 'agy'));
  assert.equal(antigravity.find(), null);
  const cli = put('.local', 'bin', 'agy');
  assert.equal(antigravity.find(), cli);
});
