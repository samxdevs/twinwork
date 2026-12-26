// Everyone who could be on the team for this project.
import { allApps } from './apps/index.js';
import { savedAIs } from './config.js';
import { onPath } from './files.js';
import { provider } from './providers.js';
import { signedIn, signIn } from './signin.js';

const words = (command) => command.match(/"[^"]*"|\S+/g).map((w) => w.replace(/^"|"$/g, ''));

export async function roster(store) {
  const member = (m) => ({ saved: false, install: null, ...m, on: m.found && store.isSwitchedOn(m.name) });

  const apps = (await allApps()).map((app) => {
    const bin = app.find();
    return member({
      name: app.name,
      label: app.label,
      kind: 'app',
      detail: app.detail,
      install: app.install,
      found: !!bin,
      account: bin && app.account ? { check: () => signedIn(app.account, bin), signIn: () => signIn(app.account, bin) } : null,
      start: (ctx) => app.start({ ...ctx, bin }),
    });
  });

  const added = savedAIs().map((ai) => {
    if (ai.kind === 'app') {
      const [program, ...args] = words(ai.command);
      const bin = program.includes('/') || program.includes('\\') ? program : onPath(program);
      const start = async (ctx) => (await import('./acp.js')).acpWorker({ ...ctx, bin, args: [...args, ...(ctx.extra ?? [])] });
      return member({ name: ai.name, label: ai.name, kind: 'app', detail: ai.command, found: !!bin, saved: true, start });
    }
    const start = async (ctx) => (await import('./api.js')).apiWorker({ ...ctx, ai });
    return member({ name: ai.name, label: provider(ai.provider)?.label ?? ai.provider, kind: 'api', detail: ai.model, found: true, saved: true, start });
  });

  return [...apps, ...added];
}
