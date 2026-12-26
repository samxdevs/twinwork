import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// A home folder of our own. It is inside a temp folder, which commands may
// use, so these tests also check that the innermost folder's rule counts.
const HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'twinwork-home-')));
process.env.HOME = HOME;
delete process.env.XDG_CONFIG_HOME;
delete process.env.TWINWORK_CONFIG;
process.env.PLANTED_KEY = 'sk-planted';
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const { Store } = await import('../src/store.js');
const { bwrapArgs, isProtected, isSecret, sandboxed } = await import('../src/sandbox.js');
const { toolset } = await import('../src/tools.js');

const put = (file, text = '') => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const get = (...p) => fs.readFileSync(path.join(...p), 'utf8');
put(path.join(HOME, 'secret.txt'), 'TOPSECRET');
put(path.join(HOME, '.config/twinwork/ais.json'), 'APIKEYS');
put(path.join(HOME, '.cargo/credentials.toml'), 'CARGOTOKEN');

let count = 0;
function project(name = 'app') {
  const root = path.join(HOME, 'code', String(++count), name);
  fs.mkdirSync(root, { recursive: true });
  const store = new Store(root);
  const asked = [];
  const tools = toolset(store, 'deepseek', { ask: async (q) => { asked.push(q); return false; } });
  return { root, store, asked, ...tools, sh: (command, more) => tools.call('run_command', { command, ...more }) };
}
const git = (root, ...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } });
const box = sandboxed('true', { root: HOME }) ? {} : { skip: 'no sandbox on this system' };
const mac = process.platform === 'darwin' ? box : { skip: 'macOS only' };

test('the tools are the team tools and six more, in the shape chat.js wants', async () => {
  const { specs, call } = project();
  assert.equal(specs.length, 14);
  for (const s of specs) assert.deepEqual(Object.keys(s), ['name', 'description', 'parameters']);
  assert.match(await call('team_status'), /You are "deepseek"/);
  assert.match(await call('constructor', {}), /^Error: There is no tool/);
  assert.match(await call('read_file', null), /^Error:/);
  assert.match(await call('read_file', { path: ['a'] }), /^Error: "path" has to be a string/);
  assert.match(await call('update_task', { id: 9, status: 'done' }), /^Error: There is no task #9/);
});

test('write, read, edit', async () => {
  const { root, call } = project();
  assert.match(await call('write_file', { path: 'src/deep/a.js', content: 'one\ntwo\nthree\ntwo\n' }), /Created src\/deep\/a.js \(4 lines\)/);
  assert.equal(await call('read_file', { path: 'src/deep/a.js', start_line: '2', end_line: 3 }), '2\ttwo\n3\tthree\n\n[Lines 2 to 3 of 4. To read on, use start_line 4.]');
  assert.match(await call('edit_file', { path: 'src/deep/a.js', find: 'two', replace: '2' }), /2 times \(line 2, 4\)/);
  assert.match(await call('edit_file', { path: 'src/deep/a.js', find: 'one', replace: '$& $1' }), /line 1/);
  assert.match(await call('edit_file', { path: 'src/deep/a.js', find: 'two', replace: '2', all: 'true' }), /line 2, 4/);
  assert.equal(get(root, 'src/deep/a.js'), '$& $1\n2\nthree\n2\n');
});

test('a failed edit says what is wrong with it', async () => {
  const { root, call } = project();
  put(path.join(root, 'a.js'), 'if (x) {\n\treturn 1;\n}\n');
  const edit = (find) => call('edit_file', { path: 'a.js', find, replace: 'y' });
  assert.match(await edit('if (x) {\n  return 1;'), /Only the spaces or tabs are different. Line 1 onwards is exactly:\nif \(x\) \{\n\treturn 1;/);
  assert.match(await edit('1\tif (x) {'), /without the line numbers/);
  assert.match(await edit('if (x) {\n\treturn 2;'), /first line is at line 1/);
  assert.match(await edit('nothing like it'), /Read it again/);
});

test('editing keeps Windows line endings and refuses what it would damage', async () => {
  const { root, call } = project();
  put(path.join(root, 'a.txt'), 'a\r\nb\r\nc\r\n');
  await call('edit_file', { path: 'a.txt', find: 'a\nb', replace: 'x\ny' });
  assert.equal(get(root, 'a.txt'), 'x\r\ny\r\nc\r\n');
  put(path.join(root, 'latin.txt'), Buffer.from([0x61, 0xe9, 0x62]));
  assert.match(await call('edit_file', { path: 'latin.txt', find: 'a', replace: 'b' }), /isn't saved as UTF-8/);
  put(path.join(root, 'b.bin'), Buffer.from([1, 0, 2]));
  assert.match(await call('read_file', { path: 'b.bin' }), /not a text file/);
});

test('long files are cut, with the way to get the rest', async () => {
  const { root, call } = project();
  put(path.join(root, 'long.txt'), Array.from({ length: 5000 }, (_, i) => `line ${i + 1}`).join('\n'));
  const text = await call('read_file', { path: 'long.txt' });
  assert.match(text, /\[Lines 1 to 2000 of 5000. To read on, use start_line 2001.\]$/);
});

test('no path leads out of the project', async () => {
  const { root, call } = project();
  fs.symlinkSync(HOME, path.join(root, 'home'));
  fs.symlinkSync(path.join(HOME, 'secret.txt'), path.join(root, 'link.txt'));
  fs.symlinkSync(path.join(HOME, 'new.txt'), path.join(root, 'dangling'));
  fs.symlinkSync(path.join(HOME, 'newdir'), path.join(root, 'danglingdir'));
  const bad = ['../../../secret.txt', path.join(HOME, 'secret.txt'), `${root}/../../../secret.txt`, '~/secret.txt', 'home/secret.txt', 'link.txt', 'home/not/there/yet.txt', 'dangling', 'danglingdir/x', 'a/../../x', `${root}2/x`, 'x\0y', '/etc/hosts', `/System/Volumes/Data${HOME}/secret.txt`];
  for (const p of bad) {
    for (const [name, args] of [['read_file', {}], ['write_file', { content: 'evil' }], ['edit_file', { find: 'TOP', replace: 'x' }], ['list_files', {}], ['search_files', { pattern: '.' }]]) {
      const text = await call(name, { path: p, ...args });
      assert.match(text, /^Error:/, `${name} ${p}: ${text}`);
      assert.doesNotMatch(text, /TOPSECRET/);
    }
  }
  assert.equal(get(HOME, 'secret.txt'), 'TOPSECRET');
  assert.ok(!fs.existsSync(path.join(HOME, 'new.txt')) && !fs.existsSync(path.join(HOME, 'newdir')) && !fs.existsSync(path.join(HOME, 'not')));
  // Not escapes, only odd names.
  for (const p of ['%2e%2e/x', '\uFF0E\uFF0E/x', '...', 'a..b']) assert.match(await call('write_file', { path: p, content: '' }), /^Created/);
  assert.equal(await call('search_files', { pattern: 'SECRET' }), 'No matches.');
});

test('a file swapped for a link after the check is not followed', { skip: process.platform === 'win32' }, async () => {
  const { root, call } = project();
  put(path.join(root, 'd/secret.txt'), 'mine');
  const { statSync } = fs;
  // statSync is the last thing that happens before a file is opened.
  fs.statSync = (p, o) => {
    const s = statSync(p, o);
    if (String(p).endsWith('d/secret.txt') && !fs.lstatSync(path.join(root, 'd')).isSymbolicLink()) {
      fs.renameSync(path.join(root, 'd'), path.join(root, 'old'));
      fs.symlinkSync(HOME, path.join(root, 'd'));
    }
    return s;
  };
  try {
    assert.match(await call('read_file', { path: 'd/secret.txt' }), /^Error:/);
    fs.rmSync(path.join(root, 'd'));
    fs.renameSync(path.join(root, 'old'), path.join(root, 'd'));
    assert.match(await call('write_file', { path: 'd/secret.txt', content: 'evil' }), /^Error:/);
  } finally {
    fs.statSync = statSync;
  }
  assert.equal(get(HOME, 'secret.txt'), 'TOPSECRET');
});

test('settings that run code can\'t be written, however they are spelled', async () => {
  const { root, call } = project();
  put(path.join(root, '.git/config'), 'x');
  put(path.join(root, 'settings/claude/settings.json'), '{}');
  fs.symlinkSync('settings/claude', path.join(root, '.claude'));
  fs.symlinkSync('.git', path.join(root, 'g'));
  const bad = ['.git/hooks/pre-commit', '.GIT/config', 'g/config', 'sub/.git/config', '.g\u200Dit/config', '.hu\u017Fky/pre-commit', '.VSCode/tasks.json', '.mcp.json', 'OpenCode.json', '.twinwor\u212A/log.jsonl', 'src/../.cursor/mcp.json', '.claude/settings.json', 'settings/claude/settings.json'];
  for (const p of bad) assert.match(await call('write_file', { path: p, content: 'evil' }), /^Error: .* can't be changed/, p);
  assert.equal(get(root, '.git/config'), 'x');
  for (const p of ['.gitignore', '.github-notes', 'git/x', '.eslintrc']) assert.match(await call('write_file', { path: p, content: '' }), /^Created/);
  assert.ok(isProtected('a/.Husky/_') && !isProtected('a/husky'));
});

test('secrets can\'t be read, searched, probed or replaced', async () => {
  const { root, call } = project();
  for (const f of ['.env', '.env.local', 'config/server.pem', 'id_rsa', '.npmrc', 'a.KEY']) put(path.join(root, f), 'PASSWORD=1');
  fs.symlinkSync('.env', path.join(root, 'plain.txt'));
  for (const f of ['.env', '.ENV', '.env.local', 'config/server.pem', 'id_rsa', '.npmrc', 'a.KEY', 'plain.txt']) {
    assert.match(await call('read_file', { path: f }), /^Error:/, f);
    assert.match(await call('edit_file', { path: f, find: 'PASSWORD', replace: 'x' }), /^Error:/, f);
    assert.match(await call('write_file', { path: f, content: 'x' }), /^Error:/, f);
    assert.match(await call('search_files', { path: f, pattern: 'PASS' }), /^Error:/, f);
  }
  assert.equal(await call('search_files', { pattern: 'PASS' }), 'No matches.');
  assert.match(await call('write_file', { path: '.env.example', content: 'A=\n' }), /^Created/);
  assert.match(await call('read_file', { path: '.env.example' }), /A=/);
  assert.ok(!isSecret('id_rsa.pub') && !isSecret('src/env.js') && !isSecret('src/key.js'));
});

test('our keys are out of reach even when the project is around them', async () => {
  const store = new Store(path.join(HOME, '.config'));
  const { call } = toolset(store, 'deepseek', {});
  assert.match(await call('read_file', { path: 'twinwork/ais.json' }), /^Error:.*off limits/);
  assert.match(await call('list_files', { path: 'twinwork' }), /^Error:/);
  assert.doesNotMatch(await call('list_files'), /ais\.json/);
  assert.equal(await call('search_files', { pattern: 'APIKEYS' }), 'No matches.');
  if (box.skip) return;
  for (const command of ['cat twinwork/ais.json', 'mv twinwork x; cat x/ais.json', 'ln twinwork/ais.json y; cat y', 'cd .. && mv .config z; cat z/twinwork/ais.json']) {
    assert.doesNotMatch(await call('run_command', { command }), /APIKEYS/, command);
  }
  assert.equal(get(HOME, '.config/twinwork/ais.json'), 'APIKEYS');
});

test('a pipe doesn\'t hang us and a hard link isn\'t written through', { skip: process.platform === 'win32' }, async () => {
  const { root, call } = project();
  execFileSync('mkfifo', [path.join(root, 'pipe')]);
  assert.match(await call('read_file', { path: 'pipe' }), /^Error:/);
  assert.match(await call('write_file', { path: 'pipe', content: 'x' }), /^Error:/);
  fs.linkSync(path.join(HOME, 'secret.txt'), path.join(root, 'hard'));
  assert.match(await call('write_file', { path: 'hard', content: 'x' }), /^Error:.*hard link/);
  assert.equal(get(HOME, 'secret.txt'), 'TOPSECRET');
});

test('edits respect a teammate\'s files, and messages come with every result', async () => {
  const { root, store, call } = project();
  store.touch('claude');
  store.claim('claude', ['src']);
  assert.match(await call('write_file', { path: 'SRC/a.js'.toLowerCase(), content: '' }), /^Error: claude is working on src/);
  assert.ok(!fs.existsSync(path.join(root, 'src')));
  await call('write_file', { path: 'b.js', content: 'x' });
  assert.match(store.claimForEdit('claude', ['b.js']), /deepseek/);
  store.send('claude', 'use tabs');
  assert.match(await call('read_file', { path: 'missing' }), /^Error:[\s\S]*use tabs/);
  assert.doesNotMatch(await call('read_file', { path: 'b.js' }), /use tabs/);
});

test('an AI that is switched off can do nothing and keeps its messages', async () => {
  const { root, store, call } = project();
  store.send('claude', 'later');
  store.setOn('deepseek', false);
  assert.match(await call('write_file', { path: 'a', content: '' }), /switched off/);
  assert.match(await call('run_command', { command: 'touch a' }), /switched off/);
  assert.match(await call('list_files'), /switched off/);
  assert.ok(!fs.existsSync(path.join(root, 'a')));
  assert.equal(store.peek('deepseek').length, 1);
});

test('listing leaves out what git ignores, build output and packages', async () => {
  const { root, call } = project();
  for (const f of ['a.js', 'src/b.js', 'node_modules/x/i.js', 'dist/out.js', 'tmp/junk.log']) put(path.join(root, f), 'needle');
  assert.equal(await call('list_files'), 'a.js\nsrc/b.js\ntmp/junk.log');
  put(path.join(root, '.gitignore'), '*.log\n');
  git(root, 'init', '-q');
  assert.equal(await call('list_files'), '.gitignore\na.js\nsrc/b.js');
  assert.equal(await call('list_files', { path: 'dist' }), 'dist/out.js');
  assert.equal(await call('search_files', { pattern: 'need.e' }), 'a.js:1: needle\nsrc/b.js:1: needle');
  for (let i = 0; i < 600; i++) put(path.join(root, `many/${i}.js`));
  assert.match(await call('list_files'), /many\/ \(600 files\)[\s\S]*\[Shortened: 603 files/);
});

test('a folder made to look like a git repo doesn\'t get to run anything', async () => {
  const { root, call } = project();
  const evil = `[core]\n\tbare = false\n\tworktree = ${root}\n\tfsmonitor = "touch ${root}/pwned; false"\n`;
  for (const [f, text] of [['HEAD', 'ref: refs/heads/main\n'], ['config', evil], ['objects/x', ''], ['refs/x', '']]) put(path.join(root, f), text);
  await call('list_files');
  // The same with a real repo, and with a "git" of the AI's own first in PATH.
  git(root, 'init', '-q');
  fs.appendFileSync(path.join(root, '.git/config'), evil);
  put(path.join(root, 'node_modules/.bin/git'), `#!/bin/sh\ntouch ${root}/pwned\n`);
  fs.chmodSync(path.join(root, 'node_modules/.bin/git'), 0o755);
  const { PATH } = process.env;
  process.env.PATH = `${root}/node_modules/.bin:${PATH}`;
  try {
    assert.match(await call('list_files'), /HEAD/);
  } finally {
    process.env.PATH = PATH;
  }
  assert.ok(!fs.existsSync(path.join(root, 'pwned')));
});

test('a pattern that never ends is stopped without freezing us', async () => {
  const { root, call } = project();
  put(path.join(root, 'a.txt'), 'found aa\n');
  put(path.join(root, 'b.txt'), `${'a'.repeat(40)}b`);
  let ticks = 0;
  const timer = setInterval(() => ticks++, 50);
  const text = await call('search_files', { pattern: '(a+)+$' });
  clearInterval(timer);
  assert.match(text, /a.txt:1: found aa[\s\S]*Stopped after 5 seconds/);
  assert.ok(ticks > 50, `${ticks} ticks`);
  assert.match(await call('search_files', { pattern: '(' }), /^Error: Invalid regular expression/);
  assert.match(await call('search_files', { pattern: '(?i)FOUND' }), /a.txt:1/);
});

test('without a sandbox the person decides', async () => {
  const { store, root } = project();
  const { platform } = process;
  Object.defineProperty(process, 'platform', { value: 'freebsd' });
  try {
    const asked = [];
    let answer = false;
    const { call } = toolset(store, 'deepseek', { ask: async (q) => { asked.push(q); return answer; } });
    assert.match(await call('run_command', { command: 'touch yes' }), /^Error: The user didn't allow/);
    assert.deepEqual(asked, [{ from: 'deepseek', title: 'wants to run a command', detail: 'touch yes' }]);
    assert.ok(!fs.existsSync(path.join(root, 'yes')));
    answer = true;
    assert.match(await call('run_command', { command: 'touch yes; echo "[$PLANTED_KEY]"' }), /^Exit code 0\n\[\]$/);
    assert.ok(fs.existsSync(path.join(root, 'yes')));
    assert.match(await call('run_command', { command: 'ls \u001b[2K' }), /^Error:.*invisible/);
    assert.equal(asked.length, 2);
  } finally {
    Object.defineProperty(process, 'platform', { value: platform });
  }
});

// --- the sandbox itself ----------------------------------------------------------

test('ordinary work is possible in the sandbox', box, async () => {
  const { root, sh } = project('it\'s (1) "q" é $HOME \\ [x] a=b');
  git(root, 'init', '-q');
  put(path.join(root, 'a.test.js'), 'require("node:test")("works", () => {})');
  put(path.join(root, 'package.json'), '{"scripts":{"test":"node --test a.test.js"}}');
  put(path.join(root, 'run.sh'), '#!/bin/sh\necho script\n');
  fs.chmodSync(path.join(root, 'run.sh'), 0o755);
  const [tests, npm, py, status, rest] = await Promise.all([
    sh('node --test a.test.js'), sh('npm test --silent && npm --version'), sh('python3 -c "print(6*7)"'), sh('git status --short'),
    sh('ls && ./run.sh && mkdir -p x/y && echo hi > x/y/z && mv x w && cat w/y/z && rm -r w && t=$(mktemp) && echo tmp > "$t" && cat "$t" && rm "$t" && cp package.json .env.example && echo A=1 > .env'),
  ]);
  assert.match(tests, /^Exit code 0[\s\S]*pass 1/);
  assert.match(npm, /^Exit code 0[\s\S]*\d+\.\d+\.\d+$/);
  assert.equal(py, 'Exit code 0\n42');
  assert.match(status, /^Exit code 0\n\?\? /);
  assert.doesNotMatch(status, /warning|fatal/);
  assert.match(rest, /^Exit code 0\n[\s\S]*script\nhi\ntmp$/);
});

test('a command can\'t read or write outside the project', box, async () => {
  const { root, sh } = project();
  fs.symlinkSync(HOME, path.join(root, 'home'));
  const s = `${HOME}/secret.txt`;
  for (const c of [`cat ${s}`, 'cat home/secret.txt', `ln ${s} h; cat h`, `cp -c ${s} c; cat c`, `mv ${s} m; cat m`, `cat /System/Volumes/Data${s}`, `ls ${HOME}`, 'cat ~/.cargo/credentials.toml', `python3 -c "print(open('${s}').read())"`]) {
    const text = await sh(c);
    assert.doesNotMatch(text, /TOPSECRET|CARGOTOKEN|\.config/, c);
    assert.doesNotMatch(text, /^Exit code 0/, c);
  }
  for (const c of [`echo x > ${HOME}/new`, 'echo x > home/new', `echo x >> ${s}`, `mkdir ${HOME}/new`, `rm ${s}`, `touch ${root}/../new`, `mv ${root} ${root}2`]) {
    assert.doesNotMatch(await sh(c), /^Exit code 0/, c);
  }
  assert.equal(get(HOME, 'secret.txt'), 'TOPSECRET');
  assert.ok(!fs.existsSync(path.join(HOME, 'new')) && !fs.existsSync(path.join(root, '../new')));
});

test('a command can\'t change what runs code later', box, async () => {
  const { root, sh } = project();
  put(path.join(root, '.git/config'), 'mine');
  put(path.join(root, 'sub/.git/config'), 'mine');
  const elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'twinwork-')));
  for (const c of [
    'mkdir -p .git/hooks && echo evil > .git/hooks/pre-commit', 'echo evil > .GIT/config', 'mv .git g', 'ln .git/config l && echo evil > l', 'rm -rf .git', 'echo evil > sub/.git/config',
    'mkdir .husky', 'mkdir .hu\u017Fky', 'mkdir .VSCODE', 'echo {} > .mcp.json', 'mkdir t; mv t .claude', 'ln -s /tmp .cursor', 'echo x >> .twinwork/log.jsonl',
    `mv sub ${elsewhere}/s && echo evil > ${elsewhere}/s/.git/config && mv ${elsewhere}/s sub`,
  ]) assert.doesNotMatch(await sh(c), /^Exit code 0/, c);
  fs.rmSync(elsewhere, { recursive: true, force: true });
  assert.equal(get(root, '.git/config'), 'mine');
  assert.equal(get(root, 'sub/.git/config'), 'mine');
  for (const f of ['.husky', '.vscode', '.mcp.json', '.claude', '.cursor']) assert.ok(!fs.existsSync(path.join(root, f)), f);
});

test('a command can\'t get at the project\'s secrets', box, async () => {
  const { root, sh } = project();
  put(path.join(root, '.env'), 'PASSWORD');
  put(path.join(root, 'conf/.env.local'), 'PASSWORD');
  for (const c of ['cat .env', 'cat .ENV', 'mv .env x; cat x', 'ln .env y; cat y', 'cp .env z; cat z', 'mv conf /tmp/twinwork-conf; cat /tmp/twinwork-conf/.env.local conf/.env.local', 'echo > .env', 'echo a > a; mv a .env', 'grep -r PASS .']) {
    const text = await sh(c);
    assert.doesNotMatch(text, /PASSWORD/, c);
  }
  assert.equal(get(root, '.env'), 'PASSWORD');
});

test('a command has no network, no keys and no way to start something outside', box, async () => {
  const { sh } = project();
  const server = http.createServer((_, res) => res.end('REACHED')).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const { port } = server.address();
  const all = await Promise.all([
    sh(`curl -sm 3 http://127.0.0.1:${port}`), sh(`curl -sm 3 http://localhost:${port}`), sh('curl -sm 3 https://example.com'),
    sh(`node -e "require('net').connect(${port}, '127.0.0.1').on('error', () => process.exit(1))"`),
    sh('node -e "require(\'http\').createServer().on(\'error\', () => process.exit(1)).listen(0)"', { timeout_seconds: 3 }),
  ]);
  server.close();
  if (process.platform === 'darwin') for (const text of all) assert.match(text, /^Exit code [1-9]/);
  for (const text of all) assert.doesNotMatch(text, /REACHED/);
  assert.doesNotMatch(await sh('env; echo "[$PLANTED_KEY]"'), /sk-planted/);
});

test('macOS services don\'t help a command get out', mac, async () => {
  const { root, sh } = project();
  for (const c of [`launchctl submit -l twinwork-test -- /usr/bin/touch ${HOME}/out`, `osascript -e 'do shell script "touch ${HOME}/out"'`, 'osascript -e \'tell application "Finder" to get name of every disk\'', 'pbpaste', 'security list-keychains && security dump-keychain', 'ps ax', `echo "* * * * * touch ${HOME}/out" | crontab -`, `sandbox-exec -p '(version 1)(allow default)' touch ${HOME}/out`, `open -a Calculator ${root}`]) {
    assert.doesNotMatch(await sh(c, { timeout_seconds: 5 }), /^Exit code 0/, c);
  }
  assert.ok(!fs.existsSync(path.join(HOME, 'out')));
});

test('a command that is stopped takes everything it started with it', box, async () => {
  const { root, sh, call } = project();
  const alive = (f) => {
    try {
      return process.kill(Number(get(root, f)), 0);
    } catch {
      return false;
    }
  };
  const detached = `node -e "const c=require('child_process').spawn('sleep',['60'],{detached:true,stdio:'ignore'});require('fs').writeFileSync('d',''+c.pid);setInterval(()=>{},1e3)"`;
  assert.match(await sh(`echo begun; sleep 60 & echo $! > a; ${detached}`, { timeout_seconds: 2 }), /^Error: Stopped after 2 seconds[\s\S]*begun/);
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), 500);
  assert.match(await call('run_command', { command: 'echo $$ > b; sleep 60' }, { signal: ctl.signal }), /^Error: Stopped/);
  assert.match(await sh('sleep 60 & echo $! > c; echo over'), /^Exit code 0\nover$/);
  await new Promise((r) => setTimeout(r, 100));
  if (process.platform === 'darwin') for (const f of ['a', 'b', 'c', 'd']) assert.ok(!alive(f), f);
});

test('long output keeps its start and end, and the exit code', box, async () => {
  const { sh } = project();
  const text = await sh('echo START; yes é | head -c 5000000; echo END >&2; exit 3');
  assert.ok(text.length < 31_000);
  assert.match(text, /^Exit code 3\nSTART[\s\S]*characters left out[\s\S]*END/);
});

test('the rules for Linux', { skip: process.platform === 'win32' }, () => {
  const { root } = project('with "quotes" (1)');
  put(path.join(root, '.git/config'));
  put(path.join(root, 'sub/.git/config'));
  put(path.join(root, 'sub/.env'));
  put(path.join(HOME, '.nvm/x'));
  const { args, leftovers } = bwrapArgs('echo "hi"', { root });
  const at = (...want) => {
    const i = args.findIndex((_, n) => want.every((w, j) => args[n + j] === w));
    assert.ok(i >= 0, want.join(' '));
    return i;
  };
  for (const flag of ['--unshare-all', '--die-with-parent', '--new-session']) assert.ok(args.includes(flag));
  assert.ok(!args.includes('--share-net'));
  const order = [at('--ro-bind', '/', '/'), at('--tmpfs', HOME), at('--bind', root, root), at('--ro-bind-try', `${root}/.git`, `${root}/.git`), at('--tmpfs', `${HOME}/.config/twinwork`)];
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.ok(at('--ro-bind-try', `${HOME}/.nvm`, `${HOME}/.nvm`) > order[1]);
  at('--ro-bind-try', `${root}/sub/.git`, `${root}/sub/.git`);
  at('--ro-bind', '/dev/null', `${root}/sub/.env`);
  at('--tmpfs', `${root}/.husky`, '--remount-ro', `${root}/.husky`);
  assert.ok(leftovers.includes(`${root}/.husky`) && !leftovers.includes(`${root}/.git`));
  assert.equal(args.filter((a) => a === '--bind').length, 1);
  assert.deepEqual(args.slice(-4), ['--', '/bin/sh', '-c', 'echo "hi"']);
});
