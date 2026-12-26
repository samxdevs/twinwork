// The only part that talks to twinwork on this computer. Browsers stop this
// script whenever it is idle, so everything that matters is in storage:
//   local    panel { url, token, project }
//   session  tab:<id> { name, path, text, sent, count }, gone when the browser closes

const POLL_S = 20; // the browser stops us when an answer takes more than 30 s to start
const OWN = chrome.runtime.getURL('');
const MANIFEST = chrome.runtime.getManifest();

// Website scripts can normally read this storage, and the way in to twinwork is
// none of their business. Firefox doesn't have this call.
chrome.storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' });

const load = async (tab) => (await chrome.storage.session.get(`tab:${tab}`))[`tab:${tab}`];
const save = (tab, chat) => chrome.storage.session.set({ [`tab:${tab}`]: chat });
const forget = (tab) => chrome.storage.session.remove(`tab:${tab}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * One request to twinwork: its answer, or { problem }.
 * 'gone': not running. 'unpaired': connect again. 'refused': it said no, usually because it doesn't know this chat.
 */
async function call(path, body, seconds = 25) {
  const { panel } = await chrome.storage.local.get('panel');
  if (!panel) return { problem: 'unpaired' };
  try {
    const res = await fetch(`${panel.url}/api/web/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${panel.token}`, ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(seconds * 1000),
    });
    const answer = await res.json();
    if (res.ok) return answer;
    if (res.status === 401 || res.status === 403) return { problem: 'unpaired' };
    return { problem: res.status < 500 ? 'refused' : 'gone', error: answer.error };
  } catch {
    return { problem: 'gone' }; // nothing there, or another program has taken its place
  }
}

async function leave(tab) {
  const chat = await load(tab);
  if (!chat) return;
  await forget(tab);
  await call('leave', { name: chat.name });
}

// --- what each of our scripts may ask for ------------------------------------------

// A tab only ever speaks for itself: its name comes from here, not from the message.
const fromChat = {
  /** A page that just loaded. Was this tab on the team before a reload? */
  async hello(tab, { path }) {
    const chat = await load(tab);
    if (!chat) return {};
    if (chat.path === path) return chat;
    await leave(tab);
    return { moved: chat.name };
  },
  async join(tab, { site, label, path }) {
    const answer = await call('join', { site, label });
    if (answer.problem) return answer;
    const { name, text } = answer;
    await save(tab, { name, path, text, sent: false, count: 0 });
    return { name, text };
  },
  async next(tab, { quick }) {
    const chat = await load(tab);
    if (!chat) return { problem: 'off' };
    if (chat.text) return { text: chat.text };
    const answer = await call(`next?name=${encodeURIComponent(chat.name)}&wait=${quick ? 0 : POLL_S}`);
    // twinwork gives each message out once, so keep it until it has been answered.
    // A request from before a reload is never cut off: it may be the one that gets the message.
    const now = await load(tab);
    if (now?.name !== chat.name) return { problem: 'off' };
    if (now.text) return { text: now.text };
    if (!answer.text) return answer;
    await save(tab, { ...now, text: answer.text, sent: false });
    return { text: answer.text };
  },
  async state(tab, { state, path, sent, count }) {
    const chat = await load(tab);
    if (!chat) return {};
    await save(tab, { ...chat, path, sent, count });
    return call('state', { name: chat.name, state });
  },
  async reply(tab, { text, blocks, count }) {
    const chat = await load(tab);
    if (!chat) return { problem: 'off' };
    if (!chat.text) return {}; // already delivered, before this script was stopped
    const answer = await call('reply', { name: chat.name, text, blocks });
    if (answer.problem !== 'gone') await save(tab, { ...chat, text: null, sent: false, count });
    return answer;
  },
  leave: (tab) => leave(tab),
  /** Browsers slow the clock of a hidden tab down to one tick a minute. Ours keeps going. */
  async pause() {
    await sleep(1000);
    return {};
  },
};

const fromPanel = {
  async pair(tab, { token, project, clicked }, sender) {
    const url = new URL(sender.url).origin;
    const { panel: old } = await chrome.storage.local.get('panel');
    // Any program on this computer can show a page here. A new one needs a click.
    if (typeof token !== 'string' || (!clicked && old?.url !== url)) return {};
    if (old && old.project !== project) {
      const open = Object.keys(await chrome.storage.session.get(null)).filter((k) => k.startsWith('tab:'));
      await Promise.all(open.map((k) => leave(Number(k.slice(4)))));
    }
    await chrome.storage.local.set({ panel: { url, token, project } });
    return { paired: !(await call('status', null, 5)).problem };
  },
};

const fromPopup = {
  async panel() {
    const { panel } = await chrome.storage.local.get('panel');
    if (!panel) return { paired: false };
    const { problem, project = panel.project, paused = false } = await call('status', null, 5);
    return { paired: problem !== 'unpaired', running: !problem, url: panel.url, project, paused };
  },
};

function actionsFor(sender) {
  if (sender.id !== chrome.runtime.id || !sender.url) return {};
  if (sender.url.startsWith(OWN)) return fromPopup;
  if (!sender.tab || sender.frameId !== 0) return {};
  const { protocol, hostname } = new URL(sender.url);
  if (protocol === 'https:') return fromChat;
  return protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(hostname) ? fromPanel : {};
}

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  const actions = actionsFor(sender);
  if (!Object.hasOwn(actions, msg?.do)) return false;
  actions[msg.do](sender.tab?.id, msg, sender).then(respond, (e) => {
    console.error(e);
    respond({ problem: 'lost' });
  });
  return true;
});

// --- tabs that go away ---------------------------------------------------------------

chrome.tabs.onRemoved.addListener(leave);

// A reload says hello again. A page that stays silent isn't the chat any more.
chrome.tabs.onUpdated.addListener(async (tab, { status }) => {
  if (status !== 'complete' || !(await load(tab))) return;
  await sleep(2000);
  chrome.tabs.sendMessage(tab, { do: 'status' }).catch(() => leave(tab));
});

// --- sites the user added --------------------------------------------------------------

const [PAIRING, CHATS] = MANIFEST.content_scripts;

async function syncSites() {
  const { origins = [] } = await chrome.permissions.getAll();
  const known = new Set([...PAIRING.matches, ...CHATS.matches, ...MANIFEST.host_permissions]);
  // The browser reports huggingface.co/chat/* as the whole host.
  for (const m of CHATS.matches) known.add(`${new URL(m.replace('*', '')).origin}/*`);
  const added = origins.filter((o) => o.startsWith('https://') && !known.has(o));
  await chrome.scripting.unregisterContentScripts();
  if (added.length) await chrome.scripting.registerContentScripts([{ id: 'added', matches: added, js: CHATS.js, runAt: 'document_idle' }]);
}

// One at a time, or two events could both try to register.
let syncing = Promise.resolve();
const sync = () => (syncing = syncing.then(syncSites).catch(console.error));

chrome.permissions.onAdded.addListener(sync);
chrome.permissions.onRemoved.addListener(sync);
chrome.runtime.onInstalled.addListener(async () => {
  sync(); // an update clears them
  // The control panel is usually open already when the extension is installed.
  for (const { id } of await chrome.tabs.query({ url: PAIRING.matches })) {
    chrome.scripting.executeScript({ target: { tabId: id }, files: PAIRING.js }).catch(() => {});
  }
});
