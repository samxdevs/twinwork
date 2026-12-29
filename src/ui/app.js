// The control panel. The server sends a full snapshot on every change; render()
// touches only what is different, so typing, focus and scrolling survive.
//
// Every name, message, title and note here was written by an AI or a web page.
// It goes on the page as text, never as HTML.

const HUMAN = 'human';
const SYSTEM = 'twinwork';

const $ = (id) => document.getElementById(id);
const app = $('app');
const narrow = matchMedia('(max-width: 859px)');

function el(tag, cls = '', ...kids) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  node.append(...kids.filter((k) => k !== null && k !== undefined));
  return node;
}

function put(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

function show(node, on) {
  if (node.hidden === !!on) node.hidden = !on;
}

function problem(id, message = '') {
  put($(id), message);
  show($(id), message);
}

function button(cls, label, onClick) {
  const b = el('button', cls, label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

function icon(id) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', `#${id}`);
  svg.append(use);
  svg.setAttribute('aria-hidden', 'true');
  return svg;
}

const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const list = (names) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);
const home = (path) => path.replace(/^(\/Users|\/home|[A-Z]:\\Users)[\\/][^\\/]+/, '~');

/** Make the children of `parent` match `items` without moving or rebuilding the ones that stay. */
function sync(parent, items, keyOf, make, update) {
  const old = parent.rows ?? new Map();
  const keys = new Set(items.map(keyOf));
  for (const [key, row] of old) if (!keys.has(key)) row.remove();
  parent.rows = new Map();
  let at = parent.firstElementChild;
  for (const item of items) {
    const key = keyOf(item);
    const row = old.get(key) ?? make(item);
    update?.(row, item);
    parent.rows.set(key, row);
    if (row === at) at = at.nextElementSibling;
    else parent.insertBefore(row, at);
  }
}

// Strict browser settings can refuse storage. The page then forgets on reload.
const memory = (open) => ({
  get(k) {
    try {
      return open().getItem(k);
    } catch {
      return null;
    }
  },
  set(k, v) {
    try {
      if (v) open().setItem(k, v);
      else open().removeItem(k);
    } catch {
      // nothing depends on it
    }
  },
});
const tab = memory(() => sessionStorage);
const browser = memory(() => localStorage);

// --- talking to the server -----------------------------------------------------

let key = '';

function takeKey() {
  const given = location.hash.slice(1);
  if (given) {
    tab.set('twinwork.key', given);
    // Keep it out of the history, screenshots and copied links.
    history.replaceState(null, '', location.pathname);
  }
  key = given || tab.get('twinwork.key') || '';
}

async function api(path, body, method = body ? 'POST' : 'GET') {
  let res;
  try {
    res = await fetch(`/api/${path}`, {
      method,
      cache: 'no-store',
      headers: { authorization: `Bearer ${key}`, ...(body && { 'content-type': 'application/json' }) },
      body: body && JSON.stringify(body),
    });
  } catch {
    throw new Error("Can't reach twinwork. Check that it's still running in your terminal.");
  }
  if (res.status === 401) gate('old');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error || `That didn't work (error ${res.status}). The terminal where twinwork runs may say why.`);
  return data;
}

/** The snapshots in a stream, skipping any that a newer one has already replaced. */
async function* snapshots(body) {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer += value;
    const end = buffer.lastIndexOf('\n\n');
    if (end < 0) continue;
    const events = buffer.slice(0, end).split('\n\n');
    buffer = buffer.slice(end + 2);
    const last = events.findLast((e) => e.startsWith('data:'));
    if (last) yield JSON.parse(last.slice(5));
  }
}

let stream = null;
let retryNow = () => {};

async function listen() {
  stream?.abort();
  const mine = new AbortController();
  stream = mine;
  for (let wait = 1; ; wait = Math.min(wait * 2, 15)) {
    try {
      const res = await fetch('/api/stream', { headers: { authorization: `Bearer ${key}` }, signal: mine.signal, cache: 'no-store' });
      if (res.status === 401 || res.status === 403) return gate('old');
      if (!res.ok) throw new Error(`error ${res.status}`);
      for await (const s of snapshots(res.body)) {
        wait = 0.5;
        show($('offline'), false);
        receive(s);
      }
    } catch {
      // Whatever broke, the cure is the same: try again.
    }
    if (mine.signal.aborted) return;
    await pause(Math.max(wait, 1), wait > 1);
    if (mine.signal.aborted) return;
  }
}

/** Wait before the next try. A short hiccup isn't worth telling anyone about. */
function pause(seconds, tell) {
  if (tell && $('offline').hidden) {
    show($('offline'), true);
    announce('Lost touch with twinwork. Trying again.', true);
  }
  return new Promise((resolve) => {
    let left = seconds;
    const say = () => put($('offline-text'), `Check that it's still running in your terminal. Trying again in ${left} s.`);
    say();
    const timer = setInterval(() => {
      left -= 1;
      if (left <= 0) retryNow();
      else say();
    }, 1000);
    retryNow = () => {
      clearInterval(timer);
      resolve();
    };
  });
}

function gate(why) {
  stream?.abort();
  tab.set('twinwork.key', null);
  key = '';
  show(app, false);
  show($('gate'), true);
  document.title = 'twinwork';
  put($('gate-title'), why === 'old' ? "This page's key no longer works" : 'Open this page from twinwork');
  put(
    $('gate-text'),
    why === 'old'
      ? 'twinwork has probably been started again since you opened this page. Open it again from there:'
      : 'The address of this page is missing its key, so it can\'t show your team. To open it properly:',
  );
}

function announce(text, now = false) {
  const node = $(now ? 'hear-now' : 'hear');
  node.textContent = '';
  setTimeout(() => (node.textContent = text), 50); // a change is what gets read out
}

// --- state -----------------------------------------------------------------------

let snap = null;
let queued = false;
let view = tab.get('twinwork.view') === 'add' ? 'add' : 'talk';
let aiming = false; // the person asked for the goal box, or has something in it
const flips = new Map(); // switches the person just pressed, until the server agrees. '*' is the master
const answered = new Set();

const shown = (a) => a.found || a.saved || a.kind === 'web';
const isOn = (a) => flips.get(a.name)?.on ?? a.on;
const isPaused = () => (flips.has('*') ? !flips.get('*').on : snap.paused);
const members = () => snap.team.filter(shown);
const active = () => members().filter(isOn);
const talking = () => snap.messages.length > 0 || snap.run.active || snap.run.results.length > 0;

function receive(s) {
  const first = !snap;
  snap = {
    ...s,
    project: s.project ?? {},
    team: s.team ?? [],
    tasks: s.tasks ?? [],
    files: s.files ?? [],
    notes: s.notes ?? [],
    messages: s.messages ?? [],
    questions: (s.questions ?? []).filter((q) => !answered.has(q.id)),
    run: { active: false, goal: '', ...s.run, results: s.run?.results ?? [] },
  };
  for (const [name, f] of flips) {
    const now = name === '*' ? !snap.paused : snap.team.find((a) => a.name === name)?.on;
    if (now === f.on || Date.now() > f.until) flips.delete(name);
  }
  if (snap.run.active) aiming = false;
  title(); // not in render(): frames stop in a background tab, which is where this matters
  if (first) {
    show($('wait'), false);
    if (snap.run.active || !draft.value) aiming = false;
    // The first thing anyone needs: which of their AIs are ready, and which want signing in to.
    if (!browser.get('twinwork.met') && view === 'talk' && !talking() && !draft.value) openAdd('app');
    browser.set('twinwork.met', '1');
  }
  later();
}

function later() {
  if (queued) return;
  queued = true;
  const go = () => {
    if (!queued) return;
    queued = false;
    render();
  };
  requestAnimationFrame(go);
  if (document.hidden) setTimeout(go, 200);
}

function title() {
  const [q] = snap.questions;
  const press = active().find((a) => a.kind === 'web' && a.state === 'waiting');
  const what = q ? `${q.from} ${q.title}` : press ? `Press send in ${press.label}` : '';
  document.title = `${what ? `(!) ${what} · ` : ''}${snap.project.name ?? ''} · twinwork`;
}

// --- colours and lanes ----------------------------------------------------------

const HUES = [45, 165, 260, 325, 100, 205, 15, 135, 295, 75, 235, 350];
const USUAL = new Map([
  ['claude', 45], ['chatgpt', 165], ['gemini', 260], ['copilot', 295], ['cursor', 350], ['deepseek', 100],
  ['qwen', 325], ['kimi', 205], ['mistral', 75], ['grok', 15], ['ollama', 135],
]);
let hues = null;
const ids = new Map(); // a number for every name, because a name can't go into a CSS variable safely
const idOf = (name) => ids.get(name) ?? ids.set(name, ids.size).get(name);

function loadHues() {
  hues = new Map();
  try {
    for (const [name, h] of JSON.parse(browser.get(`twinwork.colours:${snap.project.path}`) ?? '[]')) if (HUES.includes(h)) hues.set(name, h);
  } catch {
    // start over
  }
}

/** Everyone keeps the colour they first got in this project. */
function colour(names) {
  const fresh = names.filter((n) => !hues.has(n));
  if (!fresh.length) return;
  for (const name of fresh) {
    const uses = (h) => names.filter((n) => hues.get(n) === h).length;
    const sum = [...name].reduce((n, c) => (n * 31 + c.codePointAt(0)) % 9973, 7);
    const from = HUES.indexOf(USUAL.get(name.split('-')[0]) ?? HUES[sum % HUES.length]);
    const order = [...HUES.slice(from), ...HUES.slice(0, from)];
    const least = Math.min(...order.map(uses));
    hues.set(name, order.find((h) => uses(h) === least));
  }
  browser.set(`twinwork.colours:${snap.project.path}`, JSON.stringify([...hues]));
}

/** Give an element the colour of whoever it's about. */
function tint(node, name) {
  node.classList.remove('hued', 'you', 'system');
  if (name === HUMAN) node.classList.add('you');
  else if (!name || !hues.has(name)) node.classList.add('system');
  else {
    node.classList.add('hued');
    node.style.setProperty('--hue', hues.get(name));
  }
  return node;
}

const called = (name) => (name === HUMAN ? 'You' : name);
const badge = (tag, name) => tint(el(tag, '', name), name);
const laneOf = new Map();

/** Lane 0, next to the text, is the person. The first AI is next, so wires from the team never cross. */
function setLanes() {
  const speakers = snap.messages.flatMap((m) => [m.from, m.to]).concat(snap.run.results.map((r) => r.name));
  const names = [...new Set([...members().map((a) => a.name), ...speakers])].filter((n) => n && n !== HUMAN && n !== SYSTEM);
  colour(names);
  laneOf.clear();
  laneOf.set(HUMAN, 0);
  names.forEach((n, i) => laneOf.set(n, i + 1));
  for (const [n, lane] of laneOf) app.style.setProperty(`--lane-${idOf(n)}`, lane);
  const [room, most] = narrow.matches ? [32, 6] : [76, 11];
  app.style.setProperty('--gap', `${Math.min(most, room / Math.max(names.length, 1))}px`);
}

// --- text -----------------------------------------------------------------------

/** Plain text with `code` and fenced blocks. Everything ends up in text nodes. */
function rich(text) {
  const out = el('div', 'text');
  out.dir = 'auto';
  let plain = [];
  let code = null;
  const flush = () => {
    const words = plain.join('\n').replace(/^\n+|\n+$/g, '');
    plain = [];
    let last = 0;
    for (const m of words.matchAll(/`([^`\n]+)`/g)) {
      out.append(words.slice(last, m.index), el('code', '', m[1]));
      last = m.index + m[0].length;
    }
    out.append(words.slice(last));
  };
  const close = () => {
    const pre = el('pre', '', el('code', '', code.lines.join('\n')));
    pre.dir = 'ltr';
    out.append(pre);
    code = null;
  };
  for (const line of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const fence = /^\s*(`{3,}|~{3,})([^`]*)$/.exec(line);
    if (code) {
      if (fence && !fence[2].trim() && fence[1].startsWith(code.fence)) close();
      else code.lines.push(line);
    } else if (fence) {
      flush();
      code = { fence: fence[1], lines: [] };
    } else plain.push(line);
  }
  if (code) close(); // cut off before the end
  flush();
  return out;
}

/** A path that breaks between folders when it doesn't fit. */
const path = (p) => String(p).split(/(?<=\/)/).flatMap((part, i) => (i ? [el('wbr'), part] : [part]));

/** Text that starts folded when it's long, so one message can't bury the rest. */
function foldable(text, most = 16) {
  const box = el('div', 'body', rich(text));
  const lines = String(text ?? '').split('\n').reduce((n, l) => n + Math.max(1, Math.ceil(l.length / 74)), 0);
  if (lines > most) {
    box.classList.add('long');
    const more = button('link', 'Show all', () => {
      const long = box.classList.toggle('long');
      more.textContent = long ? 'Show all' : 'Show less';
      more.setAttribute('aria-expanded', String(!long));
      following = atEnd();
    });
    more.setAttribute('aria-expanded', 'false');
    box.append(more);
  }
  return box;
}

// Characters that can't be seen, or that reorder the ones around them, can make
// a command look like something it isn't. Show them for what they are.
const SLY = /[\0-\x08\x0b-\x1f\x7f-\x9f\u00a0\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u2000-\u200f\u2028-\u202f\u205f-\u206f\u3000\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb]|[\u{e0000}-\u{e0fff}]/gu;

function exact(text) {
  const out = document.createDocumentFragment();
  let last = 0;
  for (const m of text.matchAll(SLY)) {
    const mark = el('mark', '', `U+${m[0].codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`);
    mark.title = 'A character you would not see';
    out.append(text.slice(last, m.index), mark);
    last = m.index + m[0].length;
  }
  out.append(text.slice(last));
  return out;
}

// --- render ----------------------------------------------------------------------

function render() {
  if (!hues) loadHues();
  setLanes();
  const paused = isPaused();
  app.classList.toggle('paused', paused);
  app.dataset.view = view;
  renderTop(paused);
  renderTeam(paused);
  renderGoal();
  renderBox(paused);
  renderAsk();
  show($('paused'), paused);
  show($('view-talk'), view === 'talk');
  show($('view-add'), view === 'add');
  if (view === 'add') renderAdd();
  renderBoard();
  renderLog();
  drawWires();
}

function renderTop(paused) {
  const { name = '', path = '' } = snap.project;
  const short = home(path);
  const start = short.endsWith(name) ? short.slice(0, -name.length || undefined) : `${short} `;
  if ($('where').title !== path) {
    $('where').title = path;
    $('where').replaceChildren('in ', start, el('b', '', name));
  }
  $('master').setAttribute('aria-checked', String(!paused));
  put($('master-label'), paused ? 'Paused' : 'Team on');
}

/** What an AI is doing, in words, and how much it matters. */
function doing(a, paused) {
  if (!isOn(a)) return ['off', a.found || a.kind === 'web' ? 'Off' : 'Not found on this computer'];
  if (a.account?.state === 'signing-in') return ['calls', 'Signing in'];
  if (a.account?.state === 'out') return ['calls', 'Sign in needed'];
  if (snap.questions.some((q) => q.from === a.name)) return ['calls', 'Waiting for your answer'];
  if (a.state === 'failed') return ['bad', `Stopped. ${a.problem || 'It hit a problem.'}`];
  if (a.state === 'waiting') return ['calls', a.kind === 'web' ? 'Press send in its tab' : 'Waiting for you'];
  if (a.state === 'working') {
    const task = snap.tasks.find((t) => t.owner === a.name && t.status === 'doing');
    return ['live', task ? `Working on #${task.id} ${task.title}` : 'Working'];
  }
  if (paused) return ['rest', 'Paused'];
  if (a.kind === 'web') return ['rest', a.state === 'away' ? 'Its tab is closed' : 'Ready'];
  return ['rest', a.state === 'idle' && snap.run.active ? 'Idle' : 'Ready'];
}

function renderTeam(paused) {
  const team = members();
  put($('team-count'), team.length ? `${active().length} of ${team.length} on` : '');
  sync($('team-list'), team, (a) => a.name, makeAI, (li, a) => {
    const [how, text] = doing(a, paused);
    li.className = `ai hued ${how}`;
    put(li.doing, text);
    if (li.doing.title !== text) li.doing.title = text;
    const plan = [a.label, a.detail].filter((x, i, all) => x && all.indexOf(x) === i && x !== a.name).join(' · ');
    put(li.plan, plan);
    li.plan.title = plan;
    li.toggle.setAttribute('aria-checked', String(isOn(a)));
    show(li.drop, a.saved);
  });
}

function makeAI(a) {
  const li = tint(el('li', 'ai'), a.name);
  const id = `ai-${idOf(a.name)}`;
  const name = el('p', 'name', a.name);
  name.id = id;
  li.doing = el('p', 'doing');
  li.doing.id = `${id}-doing`;
  li.plan = el('p', 'plan');
  li.toggle = button('switch', '', () => flip(a.name, li.toggle.getAttribute('aria-checked') !== 'true'));
  li.toggle.setAttribute('role', 'switch');
  li.toggle.setAttribute('aria-labelledby', id);
  li.toggle.setAttribute('aria-describedby', li.doing.id);
  li.drop = button('link remove', 'Remove', () => {
    li.sure?.remove();
    const no = button('link', 'Keep', () => {
      li.sure.remove();
      li.drop.focus();
      drawWires();
    });
    const yes = button('button', 'Remove', async () => {
      yes.disabled = true;
      try {
        await api(`ais/${encodeURIComponent(a.name)}`, undefined, 'DELETE');
        announce(`${a.name} was removed.`);
        $('add-open').focus();
      } catch (e) {
        yes.disabled = false;
        problem('team-error', e.message);
      }
    });
    li.sure = el('div', 'sure', el('p', '', `Remove ${a.name}${a.kind === 'api' ? ' and forget its key' : ''}?`), el('div', 'row', yes, no));
    li.append(li.sure);
    drawWires();
    no.focus();
  });
  li.drop.setAttribute('aria-label', `Remove ${a.name}`);
  li.append(el('div', '', name, li.doing, li.plan), li.drop, li.toggle);
  return li;
}

async function flip(name, on) {
  problem('team-error');
  flips.set(name, { on, until: Infinity });
  render();
  try {
    if (name === '*') await api('pause', { paused: !on });
    else await api('on', { name, on });
    const f = flips.get(name);
    if (f) f.until = Date.now() + 2000;
    if (f) setTimeout(later, 2100);
  } catch (e) {
    flips.delete(name);
    problem('team-error', e.message);
  }
  title();
  later();
}

function renderGoal() {
  const { active: going, goal } = snap.run;
  const talk = talking();
  show($('goal'), talk);
  if (!talk) return;
  put($('goal-label'), going ? 'Working on' : goal ? 'Last goal' : 'No goal yet');
  put($('goal-text'), goal || 'The AIs are talking on their own');
  $('goal-text').title = goal || '';
  show($('stop'), going);
  if (!going) {
    $('stop').disabled = false;
    put($('stop'), 'Stop');
  }
  show($('again'), !going && !aiming && view === 'talk');
  put($('again'), goal ? 'New goal' : 'Set a goal');
}

// --- the box ----------------------------------------------------------------------

const draft = $('draft');
let starting = false;

function renderBox(paused) {
  const on = active();
  const goalMode = !snap.run.active && (aiming || !talking());
  const none = !members().length;
  show($('aim'), view === 'talk' && goalMode && !none);
  show($('first'), view === 'talk' && goalMode && none);
  show($('composer'), view === 'talk' && !goalMode);
  show($('intro'), !talking());
  show($('aim-cancel'), aiming && talking());

  options($('lead'), 'Automatic', on.filter((a) => a.kind !== 'web').map((a) => a.name));
  options($('to'), 'everyone', on.map((a) => a.name), true);

  const start = $('start');
  start.disabled = starting || paused || !on.length;
  put(start, starting ? 'Starting…' : on.length > 1 ? `Start ${on.length} AIs` : on.length ? `Start ${on[0].name}` : 'Start');
  const who = on.map((a) => a.name);
  put(
    $('aim-who'),
    paused
      ? 'The team is paused. Switch it back on to start.'
      : !who.length
        ? 'Nobody is on. Switch on at least one AI in the team.'
        : who.length === 1
          ? `Only ${who[0]} is on. Switch on or add another and they can split the work.`
          : `${list(who)} will work in ${home(snap.project.path ?? '')} and edit its files.`,
  );
  show($('aim-git'), snap.project.git === false);
}

/** Fill a menu without disturbing it. Someone who was picked stays, even when off: a private message must not go to everyone instead. */
function options(select, all, names, keep = false) {
  const picked = select.value;
  const gone = keep && picked && !names.includes(picked);
  const items = [{ value: '', text: all }, ...names.map((n) => ({ value: n, text: n })), ...(gone ? [{ value: picked, text: `${picked} (off)` }] : [])];
  sync(select, items, (o) => o.value, (o) => Object.assign(el('option'), { value: o.value }), (node, o) => put(node, o.text));
}

function grow(area, most) {
  area.style.height = 'auto';
  area.style.height = `${Math.min(area.scrollHeight, most)}px`;
  drawWires();
}

// Enter sends, except on touch keyboards, which have no Shift+Enter, and while
// composing a character in Japanese, Chinese and others.
function sendsOnEnter(e) {
  return e.key === 'Enter' && !e.shiftKey && !e.isComposing && !matchMedia('(pointer: coarse)').matches;
}

// --- questions ----------------------------------------------------------------------

let asking = null;
let askedAt = 0;

function renderAsk() {
  const qs = snap.questions;
  const q = qs.find((x) => x.id === asking) ?? qs[0];
  const had = $('ask').contains(document.activeElement);
  show($('ask'), q);
  if (!q) {
    if (asking !== null && had) (view === 'talk' && !$('composer').hidden ? $('say') : $('scroll')).focus();
    asking = null;
    return;
  }
  show($('ask-more'), qs.length > 1);
  put($('ask-count'), `${qs.indexOf(q) + 1} of ${qs.length}`);
  if (q.id === asking) return;
  asking = q.id;
  askedAt = performance.now();
  $('ask-title').replaceChildren(badge('b', q.from), ' ', exact(String(q.title ?? '')));
  $('ask-detail').replaceChildren(exact(String(q.detail ?? '')));
  show($('ask-detail'), q.detail);
  $('ask-detail').scrollTop = 0;
  problem('ask-error');
  $('ask-yes').disabled = $('ask-no').disabled = false;
  const [yes, no] = {
    silence: ['Keep waiting', 'Stop this AI'],
    signin: ['Sign in', 'Stop this AI'],
    manual: ['Try again', 'Stop this AI'],
  }[q.kind] ?? ['Allow', "Don't allow"];
  put($('ask-yes'), yes);
  put($('ask-no'), no);
  announce(`${q.from} ${q.title}. ${q.detail ?? ''} ${yes} or ${no}.`, true);
  if (had) $('ask-title').focus();
  const lines = String(q.detail ?? '').split('\n').length;
  const more = $('ask-detail').scrollHeight > $('ask-detail').clientHeight + 2;
  show($('ask-long'), more);
  put($('ask-long'), `This is long${lines > 1 ? `, ${count(lines, 'line')}` : ''}. Scroll to read all of it before you answer.`);
}

async function answer(allow) {
  // A question can appear right under the pointer. Don't take a click that was meant for something else.
  if (performance.now() - askedAt < 500) return;
  const id = asking;
  $('ask-yes').disabled = $('ask-no').disabled = true;
  try {
    await api('answer', { id, allow });
    answered.add(id);
    snap.questions = snap.questions.filter((q) => q.id !== id);
    title();
    render();
  } catch (e) {
    problem('ask-error', e.message);
    $('ask-yes').disabled = $('ask-no').disabled = false;
  }
}

// --- conversation --------------------------------------------------------------------

const scroll = $('scroll');
const log = $('log');
const rows = new Map(); // `id at` -> row. After "clear", ids start again, so an id alone isn't enough
let following = true;
let unseen = 0;
let last = null;
let results = null;
let drawn = false;

const clock = new Intl.DateTimeFormat([], { hour: '2-digit', minute: '2-digit' });
const day = new Intl.DateTimeFormat([], { weekday: 'long', day: 'numeric', month: 'long' });
const when = (format, at) => (Number.isNaN(Date.parse(at)) ? '' : format.format(new Date(at)));
const atEnd = () => scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 40;
const toEnd = () => (scroll.scrollTop = scroll.scrollHeight);

function renderLog() {
  const ms = snap.messages;
  const oldest = ms.length ? ms[0].id : Infinity;
  const now = new Set(ms.map((m) => `${m.id} ${m.at}`));
  // Rows older than the snapshot are fine to keep. Others that aren't in it were cleared.
  for (const [k, row] of rows) {
    if (now.has(k) || (row.n < oldest && ms.length)) continue;
    row.remove();
    rows.delete(k);
  }
  if (!rows.size) {
    log.replaceChildren();
    last = null;
    results = null;
  }
  let added = 0;
  for (const m of ms) {
    const k = `${m.id} ${m.at}`;
    if (rows.has(k)) continue;
    const date = when(day, m.at);
    if (date && date !== (last ? when(day, last.at) : when(day, new Date()))) log.append(el('li', 'day', date));
    const row = makeMessage(m);
    if (drawn) row.classList.add('new');
    rows.set(k, row);
    log.append(row);
    last = m;
    if (!m.quiet) added += 1;
  }
  renderResults();
  drawn = true;

  if (following) {
    // Only trim the top while at the bottom, where nobody can see it move.
    if (rows.size > 700) for (const [k, row] of [...rows].slice(0, rows.size - 400)) {
      row.remove();
      rows.delete(k);
    }
    toEnd();
    unseen = 0;
  } else unseen += added;
  renderNewer();
}

function renderNewer() {
  show($('newer'), !following && talking());
  put($('newer-text'), unseen ? count(unseen, 'new message') : 'Newest');
}

function makeMessage(m) {
  const same = last && last.from === m.from && last.to === m.to && !!last.quiet === !!m.quiet && Date.parse(m.at) - Date.parse(last.at) < 5 * 60_000;
  const row = tint(el('li', `m${m.quiet ? ' quiet' : ''}${same ? ' same' : ''}`), m.from);
  row.n = m.id;
  const who = el('p', same ? 'who unseen' : 'who', el('b', '', called(m.from)));
  if (m.to) who.append(el('span', '', 'to ', badge('i', m.to === HUMAN ? 'you' : m.to)));
  if (m.to === HUMAN) tint(who.querySelector('i'), HUMAN);
  const time = el('time', '', when(clock, m.at));
  time.dateTime = m.at;
  if (last && !same && time.textContent === when(clock, last.at)) time.classList.add('unseen');
  row.append(who, foldable(m.text, m.quiet ? 3 : 16), same ? '' : time);
  wire(row, m);
  return row;
}

/** The message on the diagram: a dot on the sender's line, and a link to whoever it's for. */
function wire(row, { from, to, quiet }) {
  const lane = (name) => `var(--lane-${idOf(name)})`;
  if (!laneOf.has(from)) return;
  row.style.setProperty('--from', lane(from));
  const parts = [];
  if (to && laneOf.has(to) && to !== from) {
    row.style.setProperty('--to', lane(to));
    row.classList.toggle('back', laneOf.get(to) < laneOf.get(from));
    parts.push(el('span', 'wire'), tint(el('span', 'end'), to));
  } else if (from === HUMAN && !quiet) {
    // The person has no line of their own, so show that this one reaches everybody.
    row.style.setProperty('--to', Math.max(...laneOf.values()));
    parts.push(el('span', 'wire'));
  }
  for (const p of [...parts, el('span', 'dot')]) {
    p.setAttribute('aria-hidden', 'true');
    row.append(p);
  }
}

function renderResults() {
  const list = snap.run.results;
  const sign = JSON.stringify(list);
  if (results?.sign === sign) return;
  results?.nodes.forEach((n) => n.remove());
  results = null;
  if (!list.length) return;
  const head = el('li', 'results-title', 'Results');
  const nodes = [head, ...list.map((r) => {
    const row = tint(el('li', 'm'), r.name);
    row.append(el('p', 'who', el('b', '', r.name), el('span', '', r.ok ? 'finished' : 'stopped early')), foldable(r.text || 'It had nothing to add.', 24));
    wire(row, { from: r.name });
    return row;
  })];
  log.append(...nodes);
  results = { sign, nodes };
}

// --- board -----------------------------------------------------------------------------

const GROUPS = [['blocked', 'Blocked'], ['doing', 'Doing'], ['todo', 'To do'], ['done', 'Done']];

function renderBoard() {
  const { tasks, files, notes } = snap;
  const done = tasks.filter((t) => t.status === 'done').length;
  put($('tasks-count'), tasks.length ? `${done} of ${tasks.length} done` : '');
  show($('tasks-none'), !tasks.length);
  const order = { done: 0, doing: 1, blocked: 2, todo: 3 };
  sync($('strip'), [...tasks].sort((a, b) => order[a.status] - order[b.status]), (t) => t.id, () => el('span'), (node, t) => {
    node.className = t.status;
    tint(node, t.owner);
  });

  const groups = GROUPS.map(([status, label]) => ({ status, label, tasks: tasks.filter((t) => t.status === status) })).filter((g) => g.tasks.length);
  sync($('tasks'), groups, (g) => g.status, (g) => {
    const box = el('div', 'group', el('h3', '', g.label));
    box.list = el('ul');
    box.append(box.list);
    return box;
  }, (box, g) => sync(box.list, g.tasks, (t) => JSON.stringify(t), makeTask));

  show($('files-section'), files.length);
  sync($('files'), files, (f) => `${f.by} ${f.path}`, (f) => el('li', '', el('code', '', ...path(f.path)), badge('b', f.by)));
  show($('notes-section'), notes.length);
  sync($('notes'), notes, (n) => JSON.stringify(n), (n) => el('li', '', el('h3', '', n.title), el('p', 'by', 'from ', badge('b', n.by)), foldable(n.text, 14)));
  show($('clear-area'), !snap.run.active && (tasks.length || notes.length || snap.messages.length));

  const working = active().filter((a) => a.state === 'working').length;
  const calls = snap.questions.length + active().filter((a) => a.state === 'waiting').length;
  put($('tab-talk'), unseen ? `${unseen} new` : '');
  put($('tab-team'), calls ? `${calls} waiting for you` : working ? `${working} working` : `${active().length} on`);
  put($('tab-board'), tasks.length ? `${done} of ${tasks.length} done` : '');
}

function makeTask(t) {
  const files = t.files ?? [];
  const li = tint(el('li', `task ${t.status}`), t.owner);
  li.append(icon(`i-${t.status}`), el('div', '',
    el('p', 'title', el('span', '', `#${t.id} `), t.title),
    t.owner ? el('p', 'owner', t.status === 'todo' ? 'suggested for ' : '', badge('b', t.owner)) : null,
    t.note ? el('div', 'note', rich(t.note)) : null,
    files.length && t.status !== 'done' ? el('p', 'paths', ...files.flatMap((f, i) => [i ? ', ' : '', ...path(f)])) : null));
  return li;
}

// --- wires -------------------------------------------------------------------------------

const wires = $('wires');

function drawWires() {
  if (!snap || app.hidden) return;
  const css = getComputedStyle(app);
  const px = (name) => parseFloat(css.getPropertyValue(name));
  const [rail, inset, gap] = [px('--rail'), px('--inset'), px('--gap')];
  const base = app.getBoundingClientRect();
  const stage = $('stage').getBoundingClientRect();
  if (!stage.width) return wires.replaceChildren();
  const small = narrow.matches;
  const top = stage.top - base.top;
  const teamBox = $('team-list').getBoundingClientRect();
  const box = [$('aim-box'), $('say-box')].map((b) => b.getBoundingClientRect()).find((b) => b.width);
  const only = $('composer').hidden ? '' : $('to').value;
  const failed = (a) => a.state === 'failed';
  const on = active();
  const plugged = box ? on.filter((a) => !failed(a) && (!only || only === a.name)) : [];
  const step = box ? Math.min(6, (box.height - 20) / Math.max(plugged.length - 1, 1)) : 0;
  const paths = [];

  for (const a of on) {
    const x = Math.round(stage.left - base.left + rail - inset - laneOf.get(a.name) * gap) + 0.5;
    let d = `M${x} ${top}`;
    const sw = $('team-list').rows?.get(a.name)?.toggle.getBoundingClientRect();
    if (!small && sw) {
      const y = Math.round(sw.top + sw.height / 2 - base.top) + 0.5;
      const inSight = sw.top >= teamBox.top - 4 && sw.bottom <= teamBox.bottom + 4;
      if (inSight) {
        paths.push({ name: a.name, cls: 'faint', d: `M${x} ${top}V${y}` });
        d = `M${sw.right - base.left} ${y}H${x - 9}Q${x} ${y} ${x} ${y + 9}`;
      }
    }
    const how = failed(a) ? 'cut' : a.state === 'working' ? 'live' : 'rest';
    const k = plugged.indexOf(a);
    if (k >= 0) {
      const y = Math.round(box.top - base.top + 10 + ((box.height - 20) - step * (plugged.length - 1)) / 2 + k * step) + 0.5;
      const r = 6 + k * Math.min(step, gap);
      const end = box.left - base.left;
      paths.push({ name: a.name, cls: how, d: `${d}V${y - r}Q${x} ${y} ${x + r} ${y}H${end}` });
    } else {
      const bottom = box ? box.top - base.top - 8 : base.height;
      paths.push({ name: a.name, cls: how, d: `${d}V${bottom}` });
    }
  }
  while (wires.childElementCount > paths.length) wires.lastElementChild.remove();
  paths.forEach((p, i) => {
    let node = wires.children[i];
    if (!node) {
      node = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      wires.append(node);
    }
    if (node.getAttribute('d') !== p.d) node.setAttribute('d', p.d);
    tint(node, p.name);
    node.setAttribute('class', `hued ${p.cls}`);
  });
}

// --- add an AI ----------------------------------------------------------------------------

let way = tab.get('twinwork.way') || 'app';
let opener = null;

function openAdd(which = way) {
  opener = document.activeElement;
  view = 'add';
  tab.set('twinwork.view', 'add');
  problem('key-error');
  show($('key-added'), false);
  pickWay(which);
  render();
  $('view-add').scrollTop = 0;
  $('add-title').focus();
}

function closeAdd() {
  view = 'talk';
  tab.set('twinwork.view', null);
  $('key').value = '';
  render();
  if (opener?.isConnected && opener.getClientRects().length) opener.focus();
  else $('add-open').focus();
}

function pickWay(which) {
  way = which;
  tab.set('twinwork.way', which);
  for (const w of ['app', 'key', 'web']) {
    const on = w === which;
    $(`way-${w}`).setAttribute('aria-selected', String(on));
    $(`way-${w}`).tabIndex = on ? 0 : -1;
    show($(`panel-${w}`), on);
  }
  if (which === 'key') loadServices();
  if (which === 'web') lookForExtension();
}

// The ones most people have come first. The rest are there too, one click away.
const KNOWN = ['chatgpt', 'claude', 'gemini', 'copilot', 'antigravity', 'cursor'];

function renderAdd() {
  const apps = snap.team.filter((a) => a.kind === 'app');
  const rank = (a) => (KNOWN.includes(a.name) ? KNOWN.indexOf(a.name) : KNOWN.length);
  const top = apps.filter((a) => a.found || a.saved || KNOWN.includes(a.name)).sort((a, b) => rank(a) - rank(b));
  const rest = apps.filter((a) => !top.includes(a));
  sync($('apps'), top, (a) => a.name, makeApp, updateApp);
  sync($('apps-rest'), rest, (a) => a.name, makeApp, updateApp);
  show($('apps-more'), rest.length);
  put($('apps-more').firstElementChild, `${rest.length} more apps`);
}

function makeApp(a) {
  const li = el('li');
  li.state = el('b', 'state');
  li.state.id = `app-${idOf(a.name)}`;
  li.note = el('span');
  li.side = el('div', 'side');
  li.append(el('div', '', el('b', '', a.label), el('span', '', a.detail)), el('div', '', li.state, li.note), li.side);
  return li;
}

function updateApp(li, a) {
  const { state, plan, url, problem: failed } = a.account ?? {};
  const [how, words, note] = !a.found
    ? ['none', 'Not installed', '']
    : {
        in: ['good', 'Connected', plan],
        out: ['todo', 'Sign in needed', failed || ''],
        checking: ['none', 'Checking…', ''],
        'signing-in': ['todo', 'Waiting for you', 'Finish signing in on the page that opened in your browser.'],
        unknown: ['none', 'Installed', failed || 'It doesn\'t say if you\'re signed in. If you aren\'t, sign in here.'],
      }[state] ?? ['none', 'Installed', 'If you haven\'t yet, open the app once and sign in there.'];
  const view = JSON.stringify([how, words, note, url, a.found, state, a.found && !isOn(a), a.install]);
  if (li.view === view) return; // or a press could land on a button that was just replaced
  li.view = view;
  li.state.className = `state ${how}`;
  li.state.replaceChildren(...(how === 'good' ? [icon('i-done')] : []), words);
  put(li.note, note);
  const had = li.side.contains(document.activeElement);
  const named = (b, does) => {
    b.setAttribute('aria-label', `${does} ${a.label}`);
    return b;
  };
  li.classList.toggle('missing', !a.found);
  if (!a.found) li.side.replaceChildren(...install(a.install ?? ''));
  else if (state === 'signing-in') {
    const again = url && el('a', '', 'Open the page');
    if (again) Object.assign(again, { href: url, target: '_blank', rel: 'noopener noreferrer' });
    li.side.replaceChildren(...(again ? [again] : []), named(button('link', 'Cancel', () => account(li, 'signin/stop', a)), 'Stop signing in to'));
  } else if (state === 'out' || state === 'unknown') {
    li.side.replaceChildren(named(button(`button${state === 'out' ? ' solid' : ''}`, 'Sign in', () => account(li, 'signin', a)), 'Sign in to'));
  } else if (state !== 'checking' && !isOn(a)) {
    li.side.replaceChildren(named(button('button', 'Switch on', () => flip(a.name, true)), 'Switch on'));
  } else li.side.replaceChildren();
  if (had) (li.side.querySelector('button, a') ?? $('add-title')).focus();
  if (state === 'in' && li.was === 'signing-in') announce(`${a.label} is connected.`);
  li.was = state;
}

async function account(li, what, a) {
  problem('apps-error');
  for (const b of li.side.querySelectorAll('button')) b.disabled = true;
  try {
    await api(what, { name: a.name });
  } catch (e) {
    li.view = '';
    problem('apps-error', e.message);
    later();
  }
}

/** `install` is a command, a link, or a sentence with a link in it. */
function install(text) {
  const url = /https?:\/\/[^\s"'<>]*[^\s"'<>.,)]/.exec(text);
  const command = /^(npm|npx|brew|curl|pipx?|uv|winget|bash|sh|go|cargo|irm|powershell|pnpm|yarn|bun|gh|sudo) /.test(text);
  if (url && !command) {
    const a = el('a', '', text === url[0] ? new URL(url[0]).host : url[0]);
    a.href = url[0];
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    return [el('p', '', text === url[0] ? 'Get it from ' : text.slice(0, url.index), a, text.slice(url.index + url[0].length)), el('span')];
  }
  if (!text) return [el('p', '', 'See its website'), el('span')];
  const code = el('code', '', text);
  return [code, copyButton(button('link', 'Copy'), () => text)];
}

function copyButton(b, text) {
  b.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text());
      b.textContent = 'Copied';
      announce('Copied');
    } catch {
      b.textContent = 'Select it and copy';
    }
    setTimeout(() => (b.textContent = 'Copy'), 1600);
  });
  return b;
}

// An API key goes to our own server, for the list of models and to be saved. It
// lives in the field and nowhere else, and the field is emptied right after.

let services = null;
let models = [];
let picked = -1; // in the list as shown
let asked = null; // the request for models that counts
let loadedFor = '';

const service = () => services?.find((s) => s.id === $('service').value);

async function loadServices() {
  if (services) return;
  try {
    services = await api('providers');
    $('service').replaceChildren(new Option('Choose one', ''), ...services.map((s) => new Option(s.local ? `${s.label} (on this computer)` : s.label, s.id)));
    pickService();
  } catch (e) {
    problem('key-error', e.message);
  }
}

function pickService() {
  const s = service();
  const custom = s?.id === 'custom';
  asked?.abort();
  models = [];
  loadedFor = '';
  $('key').value = $('model').value = $('address').value = '';
  problem('key-error');
  show($('address-field'), custom);
  show($('key-field'), s && !s.local);
  put($('key-label'), custom ? 'API key, if it needs one' : 'API key');
  const link = $('key-link');
  const url = /^https?:\/\//.test(s?.keyUrl ?? '') ? s.keyUrl : null;
  show(link, url);
  if (url) link.href = url;
  put(link, url ? `Get a key from ${s.label}.` : '');
  for (const id of ['model', 'ai-name', 'key-save']) $(id).disabled = !s;
  showModels(false);
  put($('model-hint'), !s ? '' : s.local || custom ? '' : 'Paste your key and the list appears here.');
  if (s?.local) loadModels();
}

async function loadModels() {
  const s = service();
  if (!s) return;
  const body = { provider: s.id };
  if ($('key').value.trim()) body.key = $('key').value.trim();
  if (s.id === 'custom') body.baseUrl = $('address').value.trim();
  if (!s.local && s.id !== 'custom' && !body.key) return;
  if (s.id === 'custom' && !/^https?:\/\/./.test(body.baseUrl)) return;
  const sign = JSON.stringify(body);
  if (sign === loadedFor) return;
  loadedFor = sign;
  asked?.abort();
  const mine = new AbortController();
  asked = mine;
  put($('model-hint'), 'Loading the models…');
  try {
    const { models: got = [] } = await api('models', body);
    if (mine.signal.aborted) return;
    models = got.map(String);
    put($('model-hint'), models.length ? `${count(models.length, 'model')}. Pick one, or type to search.` : 'It has no models to list. Type the name of one.');
    problem('key-error');
    showModels(models.length > 0);
  } catch (e) {
    if (mine.signal.aborted) return;
    loadedFor = '';
    models = [];
    showModels(false);
    put($('model-hint'), `${e.message} You can also type a model's name.`);
  }
}

function showModels(open) {
  const words = $('model').value.trim().toLowerCase().split(/\s+/);
  const match = models.includes($('model').value) ? models : models.filter((m) => words.every((w) => m.toLowerCase().includes(w)));
  picked = -1;
  open = open && match.length > 0;
  // Some services list hundreds. Nobody scrolls that far.
  $('models').replaceChildren(...(open ? match.slice(0, 100) : []).map((m, i) => {
    const li = el('li', '', m);
    li.id = `model-${i}`;
    li.setAttribute('role', 'option');
    li.setAttribute('aria-selected', 'false');
    li.addEventListener('pointerdown', (e) => e.preventDefault()); // keep the focus in the field
    li.addEventListener('click', () => pickModel(m));
    return li;
  }));
  show($('models'), open);
  $('model').setAttribute('aria-expanded', String(open));
  $('model').removeAttribute('aria-activedescendant');
}

function pickModel(name) {
  $('model').value = name;
  showModels(false);
  $('model').focus();
  showModels(false);
}

function moveModel(by) {
  const items = [...$('models').children];
  if (!items.length) return;
  items[picked]?.setAttribute('aria-selected', 'false');
  picked = (picked + by + items.length + (picked < 0 && by < 0 ? 1 : 0)) % items.length;
  items[picked].setAttribute('aria-selected', 'true');
  items[picked].scrollIntoView({ block: 'nearest' });
  $('model').setAttribute('aria-activedescendant', items[picked].id);
}

async function saveKey() {
  const s = service();
  const custom = s?.id === 'custom';
  const body = { provider: s?.id, model: $('model').value.trim() };
  const values = { key: $('key').value.trim(), baseUrl: custom ? $('address').value.trim() : '', name: $('ai-name').value.trim() };
  for (const [k, v] of Object.entries(values)) if (v) body[k] = v;
  const missing = (id, text) => {
    problem('key-error', text);
    $(id).focus();
  };
  if (!s) return missing('service', 'Choose a service first.');
  if (custom && !/^https?:\/\/./.test(values.baseUrl)) return missing('address', 'Type the address of the service. It starts with http:// or https://.');
  if (!s.local && !custom && !body.key) return missing('key', 'Paste your API key first.');
  if (!body.model) return missing('model', 'Pick a model, or type the name of one.');
  if (body.name && !/^[a-z0-9_-]{1,32}$/.test(body.name)) return missing('ai-name', 'Use only small letters, numbers, - and _ in the name.');
  problem('key-error');
  $('key-save').disabled = true;
  put($('key-save'), 'Adding…');
  try {
    const { name } = await api('ais', body);
    $('service').value = '';
    $('ai-name').value = '';
    pickService();
    put($('key-added'), `${name} is on the team. Add another, or press Done.`);
    show($('key-added'), true);
    $('view-add').scrollTop = 0;
    $('service').focus();
  } catch (e) {
    problem('key-error', e.message);
    $('key-save').disabled = false;
  }
  put($('key-save'), 'Add to the team');
}

// The extension only listens on this page, so asking is a message to ourselves.

let extension = null;
let pairing = null;

const toExtension = (m) => window.postMessage(m, location.origin);

function lookForExtension() {
  put($('ext-state'), extension ? `Found it in this browser${extension.version ? ` (version ${extension.version})` : ''}.` : "It isn't in this browser yet.");
  show($('ext-how'), !extension);
  $('pair').disabled = !extension;
  if (extension) return;
  toExtension({ type: 'twinwork:hello' });
}

window.addEventListener('message', (e) => {
  if (e.source !== window || e.origin !== location.origin) return;
  if (e.data?.type === 'twinwork:extension') {
    extension = { version: String(e.data.version ?? '').slice(0, 20) };
    lookForExtension();
  }
  if (e.data?.type === 'twinwork:paired' && pairing) {
    clearTimeout(pairing);
    pairing = null;
    $('pair').disabled = false;
    put($('pair'), 'Connect again');
    put($('pair-state'), 'Connected.');
  }
});

async function pair() {
  problem('pair-error');
  put($('pair-state'), 'Connecting…');
  $('pair').disabled = true;
  const sorry = (text) => {
    pairing = null;
    put($('pair-state'), '');
    $('pair').disabled = false;
    problem('pair-error', text);
  };
  try {
    const { url, token, project } = await api('pair');
    pairing = setTimeout(sorry, 4000, "The extension didn't answer. Reload this page and try again.");
    toExtension({ type: 'twinwork:pair', url, token, project });
  } catch (e) {
    sorry(e.message);
  }
}

/** A button that waits for the server and says what went wrong. */
function press(id, errorId, work) {
  $(id).addEventListener('click', async () => {
    problem(errorId);
    $(id).disabled = true;
    try {
      await work();
    } catch (e) {
      problem(errorId, e.message);
    }
    $(id).disabled = false;
  });
}

// --- wiring it up ---------------------------------------------------------------------------

$('master').addEventListener('click', () => flip('*', isPaused()));
$('resume').addEventListener('click', () => {
  flip('*', true);
  $('master').focus();
});
$('retry').addEventListener('click', () => retryNow());
window.addEventListener('online', () => retryNow());
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  retryNow();
  if (snap) later();
});

$('aim').addEventListener('submit', async (e) => {
  e.preventDefault();
  const goal = draft.value.trim();
  if (!goal) {
    problem('aim-error', 'Write what you want done first.');
    return draft.focus();
  }
  if ($('start').disabled) return;
  problem('aim-error');
  starting = true;
  render();
  try {
    await api('run', { goal, ...($('lead').value && { lead: $('lead').value }) });
    draft.value = '';
    tab.set('twinwork.draft', null);
    draft.style.height = '';
    aiming = false;
    following = true;
    announce('The team is starting.');
  } catch (err) {
    problem('aim-error', err.message);
  }
  starting = false;
  render();
});
draft.addEventListener('input', () => {
  aiming = !!draft.value.trim() || (aiming && talking());
  tab.set('twinwork.draft', draft.value);
  problem('aim-error');
  grow(draft, 200);
});
draft.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) $('aim').requestSubmit();
});
$('again').addEventListener('click', () => {
  aiming = true;
  render();
  draft.focus();
});
$('aim-cancel').addEventListener('click', () => {
  aiming = false;
  render();
  $('again').focus();
});
$('stop').addEventListener('click', async () => {
  problem('goal-error');
  $('stop').disabled = true;
  put($('stop'), 'Stopping…');
  try {
    await api('stop', {});
  } catch (e) {
    problem('goal-error', e.message);
    $('stop').disabled = false;
    put($('stop'), 'Stop');
  }
});

const say = $('say');
let sending = false;
$('composer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = say.value.trim();
  if (!text || sending) return say.focus();
  sending = true;
  problem('say-error');
  try {
    await api('say', { text, ...($('to').value && { to: $('to').value }) });
    if (say.value.trim() === text) say.value = ''; // they may have typed on
    following = true;
    grow(say, 170);
    toEnd();
  } catch (err) {
    problem('say-error', err.message);
  }
  sending = false;
  say.focus();
});
say.addEventListener('input', () => grow(say, 170));
say.addEventListener('keydown', (e) => {
  if (!sendsOnEnter(e)) return;
  e.preventDefault();
  $('composer').requestSubmit();
});
$('to').addEventListener('change', () => later());

$('ask-yes').addEventListener('click', () => answer(true));
$('ask-no').addEventListener('click', () => answer(false));
$('ask-next').addEventListener('click', () => {
  const qs = snap.questions;
  const next = qs[(qs.findIndex((q) => q.id === asking) + 1) % qs.length];
  // Put the next one first, then let render() show it.
  asking = null;
  snap.questions = [next, ...qs.filter((q) => q !== next)];
  render();
  $('ask-next').focus();
});

scroll.addEventListener('scroll', () => {
  const was = following;
  following = atEnd();
  if (following) unseen = 0;
  if (was !== following) renderNewer();
}, { passive: true });
$('newer').addEventListener('click', () => {
  following = true;
  unseen = 0;
  toEnd();
  renderNewer();
  scroll.focus({ preventScroll: true });
});

for (const b of document.querySelectorAll('.tabs button')) {
  b.addEventListener('click', () => {
    if (view === 'add') closeAdd();
    goTo(b.dataset.go);
  });
}
function goTo(where) {
  app.dataset.tab = where;
  for (const b of document.querySelectorAll('.tabs button')) {
    if (b.dataset.go === where) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  }
  if (snap) render();
}

$('add-open').addEventListener('click', () => openAdd());
$('add-close').addEventListener('click', closeAdd);
for (const b of document.querySelectorAll('[data-way]')) b.addEventListener('click', () => openAdd(b.dataset.way));
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || view !== 'add' || e.defaultPrevented) return;
  closeAdd();
});
const ways = [...document.querySelectorAll('.ways button')];
ways.forEach((b, i) => {
  b.addEventListener('click', () => pickWay(b.id.slice(4)));
  b.addEventListener('keydown', (e) => {
    const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: ways.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    const next = ways[(to + ways.length) % ways.length];
    pickWay(next.id.slice(4));
    next.focus();
  });
});

press('apps-check', 'apps-error', async () => {
  const before = members().length;
  put($('apps-checked'), 'Checking…');
  receive(await api('look', {}));
  const more = members().length - before;
  put($('apps-checked'), more > 0 ? `Found ${count(more, 'more', 'more')}.` : 'Everything is up to date.');
});
press('connect', 'connect-error', async () => {
  const { files = [], after = [] } = await api('connect', {});
  $('connected').replaceChildren(
    el('p', '', files.length ? `Connected. Changed ${list(files)}.` : 'Everything was already connected.'),
    el('ul', '', ...after.map((a) => el('li', '', el('b', '', `${a.label}: `), a.text))),
  );
});

$('service').addEventListener('change', () => {
  show($('key-added'), false);
  pickService();
});
let typing = 0;
for (const id of ['key', 'address']) {
  $(id).addEventListener('input', () => {
    clearTimeout(typing);
    typing = setTimeout(loadModels, 700);
  });
  $(id).addEventListener('change', () => {
    clearTimeout(typing);
    loadModels();
  });
}
$('model').addEventListener('input', () => showModels(true));
$('model').addEventListener('focus', () => showModels(true));
$('model').addEventListener('click', () => showModels(true));
$('model').addEventListener('blur', () => $('model').value && showModels(false));
$('model').addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if ($('models').hidden) showModels(true);
    moveModel(e.key === 'ArrowDown' ? 1 : -1);
  } else if (e.key === 'Enter' && picked >= 0) {
    e.preventDefault();
    pickModel($('models').children[picked].textContent);
  } else if (e.key === 'Escape' && !$('models').hidden) {
    e.preventDefault();
    showModels(false);
  }
});
$('panel-key').addEventListener('submit', (e) => {
  e.preventDefault();
  saveKey();
});

press('ext-get', 'ext-error', async () => {
  const { folder } = await api('extension', {});
  put($('ext-folder'), folder);
  show($('ext-steps'), true);
  $('ext-get').className = 'link';
  put($('ext-get'), 'Put it there again');
});
copyButton($('ext-copy'), () => $('ext-folder').textContent);
for (const b of document.querySelectorAll('[data-copy]')) copyButton(b, () => b.dataset.copy);
$('ext-reload').addEventListener('click', () => location.reload());
$('pair').addEventListener('click', pair);
setInterval(() => {
  if (view === 'add' && way === 'web' && !extension && !document.hidden) toExtension({ type: 'twinwork:hello' });
}, 2000);

$('clear').addEventListener('click', () => {
  show($('clear'), false);
  show($('clear-sure'), true);
  $('clear-no').focus();
});
function closeClear() {
  show($('clear'), true);
  show($('clear-sure'), false);
}
$('clear-no').addEventListener('click', () => {
  closeClear();
  $('clear').focus();
});
press('clear-yes', 'clear-error', async () => {
  await api('clear', {});
  closeClear();
});

$('team-list').addEventListener('scroll', drawWires, { passive: true });
narrow.addEventListener('change', () => snap && render());
const watch = new ResizeObserver(() => {
  if (following) toEnd();
  drawWires();
});
for (const node of [app, $('stage'), $('team-list'), $('aim-box'), $('say-box')]) watch.observe(node);

window.addEventListener('hashchange', () => {
  if (location.hash.length > 1) begin();
});

function begin() {
  takeKey();
  if (!key) return gate('none');
  show($('gate'), false);
  show(app, true);
  listen();
}

draft.value = tab.get('twinwork.draft') ?? '';
aiming = !!draft.value;
goTo('talk');
pickWay(way);
begin();
if (view === 'add' && way === 'key') loadServices();
