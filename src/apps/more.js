// Apps that speak ACP from their own program, so a row is all they need.
// Commands come from the ACP registry: https://agentclientprotocol.com/registry
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { firstExisting, onPath } from '../files.js';
import { askFirst } from './opencode.js';

const inHome = (...p) => path.join(os.homedir(), ...p);

// Some of these change files without asking unless told otherwise. We have to
// be asked, or nobody checks whether someone else is working on the file.
const gooseEnv = () => {
  // "chat" mode is stricter than ours: it uses no tools at all.
  const config = inHome('.config', 'goose', 'config.yaml');
  const chat = process.env.GOOSE_MODE === 'chat' || (fs.existsSync(config) && /^GOOSE_MODE:\s*['"]?chat\b/m.test(fs.readFileSync(config, 'utf8')));
  return { ...process.env, GOOSE_MODE: chat ? 'chat' : 'approve' };
};
const auggieAsks = ['edit', 'write', 'bash'].flatMap((tool) => ['--permission', `${tool}:ask-user`]);

// shared: other software uses the same program name.
const APPS = [
  { name: 'grok', label: 'Grok Build', detail: 'Your SuperGrok or X Premium+ account', install: 'npm i -g @xai-official/grok', bin: 'grok', dir: '.grok/bin', args: ['agent', 'stdio'], shared: true },
  { name: 'kimi', label: 'Kimi Code', detail: 'Your Kimi account', install: 'npm i -g @moonshot-ai/kimi-code', bin: 'kimi', args: ['acp'] },
  { name: 'mistral', label: 'Mistral Vibe', detail: 'Your Mistral account', install: 'uv tool install --python 3.14 mistral-vibe', bin: 'vibe-acp', args: [] },
  { name: 'droid', label: 'Factory Droid', detail: 'Your Factory account', install: 'npm i -g droid', bin: 'droid', args: ['exec', '--output-format=acp'] },
  { name: 'kiro', label: 'Kiro', detail: 'Your Kiro account', install: 'https://kiro.dev/docs/cli', bin: 'kiro-cli', args: ['acp'] },
  { name: 'junie', label: 'Junie', detail: 'Your JetBrains account', install: 'npm i -g @jetbrains/junie', bin: 'junie', args: ['--acp=true'] },
  { name: 'devin', label: 'Devin', detail: 'Your Devin account', install: 'https://docs.devin.ai/cli', bin: 'devin', args: ['acp'] },
  { name: 'muse', label: 'Muse Code', detail: 'Your Meta account', install: 'https://dev.meta.ai/docs/muse-code', bin: 'muse', args: ['acp'], env: () => ({ ...process.env, MUSE_EXPERIMENTAL_ACP: 'on' }), shared: true },
  { name: 'cline', label: 'Cline', detail: 'Your Cline account, ChatGPT plan or API key', install: 'npm i -g cline', bin: 'cline', args: ['--acp', '--auto-approve', 'false'] },
  { name: 'kilo', label: 'Kilo Code', detail: 'Your Kilo account', install: 'npm i -g @kilocode/cli', bin: 'kilo', args: ['acp'], env: (ctx) => askFirst(ctx, { variable: 'KILO_CONFIG_CONTENT', agent: 'code' }), shared: true },
  { name: 'auggie', label: 'Auggie', detail: 'Your Augment account', install: 'npm i -g @augmentcode/auggie', bin: 'auggie', args: ['--acp', ...auggieAsks] },
  { name: 'qoder', label: 'Qoder', detail: 'Your Qoder account', install: 'npm i -g @qoder-ai/qodercli', bin: 'qodercli', args: ['--acp'] },
  { name: 'codebuddy', label: 'CodeBuddy', detail: 'Your CodeBuddy account', install: 'npm i -g @tencent-ai/codebuddy-code', bin: 'codebuddy', args: ['--acp'] },
  { name: 'minimax', label: 'MiniMax Code', detail: 'Your MiniMax account', install: 'npm i -g @minimax-ai/code', bin: 'mcode', dir: '.minimax-code/bin', args: ['acp'] },
  { name: 'goose', label: 'goose', detail: 'The account or key you set up in goose', install: 'https://goose-docs.ai/docs/quickstart', bin: 'goose', args: ['acp'], env: gooseEnv, shared: true },
  { name: 'poolside', label: 'Poolside', detail: 'Your Poolside account', install: 'https://github.com/poolsideai/pool', bin: 'pool', args: ['acp'], shared: true },
  { name: 'bob', label: 'IBM Bob', detail: 'Your IBM account', install: 'npm i -g @ibm/bob', bin: 'bob', args: ['acp'], shared: true },
];

const checked = new Map();

/** goose is also a database tool, kilo an editor, bob a Neovim installer. Only the AI's help mentions ACP. */
function speaksAcp(bin, args) {
  if (/\.cmd$/i.test(bin)) return true; // made by npm, and Node can't run it without a shell
  if (!checked.has(bin)) {
    const env = { ...process.env, MUSE_EXPERIMENTAL_ACP: 'on' };
    const { stdout, stderr, error } = spawnSync(bin, [...args, '--help'], { env, cwd: os.tmpdir(), stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 5000 });
    if (error) return false; // too slow, perhaps because it's the first start: look again next time
    checked.set(bin, /\bACP\b|Agent Client Protocol|agent over stdio/i.test(`${stdout}${stderr}`));
  }
  return checked.get(bin);
}

export default APPS.map(({ name, label, detail, install, bin, dir, args, env = () => process.env, shared }) => ({
  name,
  label,
  detail,
  install,
  find() {
    const exe = process.platform === 'win32' ? `${bin}.exe` : bin;
    const found = onPath(bin) ?? firstExisting(dir && inHome(dir, exe), inHome('.local', 'bin', exe));
    return found && (!shared || speaksAcp(found, args)) ? found : null;
  },
  async start(ctx) {
    const { acpWorker } = await import('../acp.js');
    return acpWorker({ ...ctx, env: await env(ctx), args: [...args, ...(ctx.extra ?? [])] });
  },
}));
