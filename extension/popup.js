const $ = (id) => document.getElementById(id);
const CHATS = chrome.runtime.getManifest().content_scripts[1];
const PANEL = 'http://127.0.0.1:4747';

let tab = null;
let page = null;
let panel = {};

const tell = (msg) => chrome.tabs.sendMessage(tab.id, msg).catch(() => null);

function only(id) {
  for (const s of document.querySelectorAll('section')) s.hidden = s.id !== id;
}

function notice(text) {
  if ($('notice').textContent !== text) $('notice').textContent = text;
  $('notice').hidden = !text;
}

async function showPanel() {
  panel = (await chrome.runtime.sendMessage({ do: 'panel' }).catch(() => null)) ?? {};
  $('project').textContent = panel.project ?? '';
  if (panel.paired && !panel.running) notice('twinwork isn’t running. Run npx twinwork in your project folder.');
  else notice(panel.paused ? 'The whole team is off in the control panel.' : '');
}

async function showChat() {
  const now = await tell({ do: 'status' });
  $('on').checked = !!now?.on;
  const text = now?.on ? [now.name, now.text].filter(Boolean).join(': ') : now?.text || 'Off in this tab.';
  if ($('doing').textContent !== text) $('doing').textContent = text;
}

/** Listed sites, and the ones the user added. */
async function isChat() {
  if (CHATS.matches.some((m) => page.href.startsWith(m.slice(0, -1)))) return true;
  const listed = CHATS.matches.some((m) => m.startsWith(`${page.origin}/`)); // the rest of huggingface.co
  return !listed && chrome.permissions.contains({ origins: [`${page.origin}/*`] });
}

async function openChat() {
  await showChat();
  only('chat');
  setInterval(showChat, 500);
  setInterval(showPanel, 3000);
}

async function start() {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  page = tab?.url ? new URL(tab.url) : null;
  await showPanel();
  if (!panel.paired) return only('connect');
  if (page?.protocol !== 'https:') return only('elsewhere');
  if (await isChat()) return openChat();
  $('host').textContent = page.hostname;
  only('allow');
}

$('on').addEventListener('change', async () => {
  const on = $('on').checked;
  // Tabs that were open before the extension was installed don't have the script yet.
  if (on && !(await tell({ do: 'status' }))) {
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: CHATS.js });
    } catch {
      $('on').checked = false;
      return notice('This page can’t be used. Reload it and try again.');
    }
  }
  await tell({ do: on ? 'on' : 'off' });
  showChat();
});

$('use').addEventListener('click', async () => {
  // Some browsers close this popup when they ask, so background.js does the rest.
  if (await chrome.permissions.request({ origins: [`${page.origin}/*`] })) openChat();
});

$('panel').addEventListener('click', async (e) => {
  e.preventDefault();
  const url = panel.url ?? PANEL;
  const tabs = await chrome.tabs.query({ url: ['http://127.0.0.1/*', 'http://localhost/*'] });
  const open = tabs.find((t) => new URL(t.url).origin === url);
  if (open) {
    await chrome.tabs.update(open.id, { active: true });
    await chrome.windows.update(open.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: `${url}/` });
  }
  window.close();
});

start();
