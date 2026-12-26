// Runs on a chat page. When switched on it puts the team's messages in the
// message box and reads the answers to those messages, and nothing else.
// The person always presses send: sites restrict tools that do it for them.
(() => {
  if (globalThis.twinworkContent) return;

  const TICK = 250;
  const STEADY = 1500; // an answer that stops changing for this long is finished
  const QUIET = 1500; // leave the message box alone this long after a key press
  const RETRY = 3000;
  const PATIENCE = 20_000;
  const PRESS = 3000; // how long a press on send may take to have an effect

  const { twinworkDom: dom } = globalThis;
  const site = globalThis.twinworkSiteFor(location.hostname);

  // --- is it still our message? -----------------------------------------------

  // Only letters and digits: rich message boxes turn "- item" and "**bold**" into formatting.
  const words = (text) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const same = (a, b) => words(a).join(' ') === words(b).join(' ');

  /** Small fixes are fine. After bigger changes it's the person's own message, and so is the answer. */
  function stillOurs(ours, now) {
    const a = words(ours);
    const b = words(now);
    const left = new Map();
    for (const w of a) left.set(w, (left.get(w) ?? 0) + 1);
    let shared = 0;
    for (const w of b) {
      if (!left.get(w)) continue;
      left.set(w, left.get(w) - 1);
      shared++;
    }
    return a.length + b.length > 0 && (2 * shared) / (a.length + b.length) >= 0.8;
  }

  globalThis.twinworkContent = { stillOurs };

  // --- the pill -----------------------------------------------------------------

  const STYLE = `
    :host { all: initial; position: fixed; right: 16px; bottom: 16px; z-index: 2147483647; }
    div {
      display: flex; align-items: center; gap: 8px; max-width: min(340px, calc(100vw - 32px)); box-sizing: border-box;
      padding: 6px 6px 6px 12px; border: 1px solid #0003; border-radius: 18px;
      background: #fff; color: #1d1f23; box-shadow: 0 2px 10px #0003;
      font: 13px/1.35 system-ui, sans-serif;
    }
    i { flex: none; width: 8px; height: 8px; border-radius: 50%; background: #8a8f98; }
    div[data-state=waiting] i { background: #e06a34; }
    div[data-state=working] i { background: #1f9d7a; }
    b { font-weight: 600; white-space: nowrap; }
    button {
      flex: none; min-width: 32px; min-height: 26px; padding: 0 10px; border: 0; border-radius: 13px;
      background: #0000000f; color: inherit; font: inherit; cursor: pointer;
    }
    button:hover { background: #0000001f; }
    button:focus-visible { outline: 2px solid #1f7ae0; outline-offset: 1px; }
    @media (prefers-color-scheme: dark) {
      div { background: #24262b; color: #eceef1; border-color: #fff3; }
      button { background: #ffffff1a; }
      button:hover { background: #ffffff2e; }
    }`;

  const el = (tag, props = {}) => Object.assign(document.createElement(tag), props);
  let pill = null;

  function makePill() {
    document.querySelector('twinwork-pill')?.remove(); // left by an older copy of this script
    const host = el('twinwork-pill');
    const root = host.attachShadow({ mode: 'closed' });
    const box = el('div');
    const name = el('b');
    const text = el('span');
    text.setAttribute('role', 'status'); // read out politely when it changes
    const button = el('button', { type: 'button' });
    button.addEventListener('click', () => (run ? run.stop() : hidePill()));
    box.append(el('i'), name, text, button);
    root.append(el('style', { textContent: STYLE }), box);
    // Many chat sites move to the message box at any key press.
    for (const type of ['keydown', 'keypress', 'keyup']) host.addEventListener(type, (e) => e.stopPropagation());
    document.documentElement.append(host);
    return { host, box, name, text, button };
  }

  function hidePill() {
    pill?.host.remove();
    pill = null;
  }

  /** Stay off the message box, above all its send button. */
  function placePill() {
    if (!pill) return;
    if (!pill.host.isConnected) document.documentElement.append(pill.host);
    const box = site.composer()?.getBoundingClientRect();
    const own = pill.box.getBoundingClientRect();
    const covers = box && box.right + 72 > innerWidth - 16 - own.width && box.bottom + 72 > innerHeight - 16 - own.height;
    pill.host.style.bottom = covers ? `${Math.max(16, Math.min(innerHeight - box.top + 28, innerHeight - own.height - 16))}px` : '16px';
  }

  const view = { on: false, name: '', text: '', state: '' };

  function show(change) {
    if (pill && Object.entries(change).every(([k, v]) => view[k] === v)) return;
    Object.assign(view, change);
    pill ??= makePill();
    pill.box.dataset.state = view.state;
    pill.name.textContent = view.name;
    pill.text.textContent = view.text;
    pill.button.textContent = view.on ? 'Off' : 'Close';
    pill.button.setAttribute('aria-label', view.on ? `Take ${view.name || 'this chat'} off the team` : 'Close');
    placePill();
  }

  // --- being on the team ----------------------------------------------------------

  /** Ends everything. The message, if any, is what the person should know. */
  class Off extends Error {}
  const ANOTHER_CHAT = 'Off the team: you opened another chat.';
  const CANT_TYPE = 'Off the team: couldn’t type into this page. Reload it and try again.';

  let run = null;

  async function ask(msg) {
    try {
      return (await chrome.runtime.sendMessage(msg)) ?? {};
    } catch {
      if (!chrome.runtime?.id) throw new Off(''); // the extension was updated or removed
      return { problem: 'lost' }; // its background script was stopped halfway
    }
  }

  const unlessOff = (promise) => Promise.race([promise, run.stopped]);
  const pause = (ms) => (document.hidden ? ask({ do: 'pause' }) : new Promise((r) => setTimeout(r, ms)));

  async function tick(ms = TICK) {
    await unlessOff(pause(ms));
    watch();
    await unlessOff(null); // watch() may have found a reason to stop
  }

  const boxText = () => {
    const box = site.composer();
    return box ? dom.getText(box).trim() : '';
  };

  /** Tell the person, and the team, how things stand. */
  function say(text, state) {
    show({ text, state });
    const note = JSON.stringify([state, run.path, run.sent]);
    if (note === run.note) return;
    run.note = note;
    const msg = { do: 'state', state, path: run.path, sent: run.sent, count: run.sent ? run.before : site.replies().length };
    run.told = run.told.then(() => ask(msg)).catch(() => {});
  }

  const offline = () => show({ text: 'twinwork isn’t running. This carries on when it’s back.', state: '' });

  function check({ problem, error }) {
    if (problem === 'off') throw new Off('Off the team: twinwork is connected to another project now.');
    if (problem === 'unpaired') throw new Off('Off the team: open the control panel and press Connect.');
    if (problem === 'refused' && error) throw new Off(error);
  }

  // --- looking at the page ----------------------------------------------------------

  /** A challenge the person can see. Many sites keep an invisible one loaded all the time. */
  function botCheck() {
    const found = document.querySelectorAll(
      'iframe[src*="challenges.cloudflare.com"], iframe[src*="recaptcha"][src*="bframe"], iframe[src*="hcaptcha.com"], iframe[src*="arkoselabs.com"], iframe[src*="funcaptcha.com"], #challenge-form, .cf-turnstile, .g-recaptcha:not([data-size=invisible])',
    );
    return [...found].some((e) => {
      const r = e.getBoundingClientRect();
      const inView = r.width > 100 && r.height > 40 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
      return inView && e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    });
  }

  function watch() {
    placePill();
    if (location.pathname !== run.path) {
      // A new chat gets its address once its first message is sent. If the person
      // clicked something in between, this may be another chat instead.
      if (!run.fresh || !run.going || run.strayed) return run.stop(ANOTHER_CHAT);
      Object.assign(run, { path: location.pathname, fresh: false });
      if (view.state) say(view.text, view.state);
    }
    if (botCheck()) run.stop('Off the team: this site is checking that you’re human. Do that first, then switch on again.');
  }

  /** While our text is in the box: what it says, and which answers were there before it. */
  function look() {
    if (!run.typing || Date.now() - run.pressed < PRESS) return;
    const now = boxText();
    if (!now) return;
    const list = site.replies();
    Object.assign(run, { drawn: true, last: now, before: list.length, known: new WeakSet(list), fresh: !list.length });
  }

  /** The answer to our message, which can be more than one element. */
  function answer() {
    const list = site.replies();
    // Long chats drop messages from the page and draw them again, so counting is the last resort.
    let from = list.indexOf(run.from);
    if (from < 0 && run.opening) from = list.findLastIndex((e) => e.textContent.startsWith(run.opening));
    const known = list.findLastIndex((e) => run.known.has(e));
    if (from < 0 && known >= 0) from = known + 1;
    const mine = from >= 0 ? list.slice(from) : list.length > run.before ? list.slice(-1) : [];
    return { mine: mine.slice(0, run.cut), all: mine.length, lost: known < 0 };
  }

  function onUser(e) {
    if (!e.isTrusted || e.target === pill?.host) return;
    const box = site.composer();
    const inBox = !!box?.contains(e.target);
    const now = Date.now();
    look();
    if (inBox && e.type !== 'click' && e.type !== 'pointerdown') run.quiet = Math.max(run.quiet, now + QUIET);
    const enter = e.type === 'keydown' && e.key === 'Enter' && !e.shiftKey && !e.isComposing;
    const sends = e.type === 'keydown' ? enter && inBox : e.type !== 'input' && site.sendButton()?.contains(e.target);
    if (sends) {
      run.quiet = Math.max(run.quiet, now + QUIET);
      if (run.typing) Object.assign(run, { pressed: now, going: true, strayed: false });
      // Their own message while our answer is being written: what comes after this isn't ours.
      else if (run.sent && boxText()) run.cut = Math.max(1, answer().mine.length);
    } else if ((e.type === 'click' || enter) && !inBox && now - run.pressed > 1000) {
      run.strayed = true;
    }
  }
  const EVENTS = ['keydown', 'input', 'pointerdown', 'click'];

  // --- the loop ----------------------------------------------------------------------

  async function join() {
    for (;;) {
      show({ text: 'Joining the team', state: '' });
      const r = await unlessOff(ask({ do: 'join', site: site.name, label: site.label, path: run.path }));
      check(r);
      if (!r.problem) {
        run.note = '';
        show({ name: r.name });
        return r.text;
      }
      offline();
      await tick(RETRY);
    }
  }

  async function nextText() {
    let quick = false; // a short first try shows at once that twinwork is back
    for (;;) {
      if (!quick) say('Waiting for the team', 'idle');
      await unlessOff(run.told);
      const r = await unlessOff(ask({ do: 'next', quick }));
      if (r.problem === 'refused') return join(); // it was restarted and doesn't know us
      check(r);
      if (r.text) return r.text;
      quick = r.problem === 'gone';
      if (quick) offline();
      if (r.problem) await tick(quick ? RETRY : TICK);
    }
  }

  /** Put the text in the message box, once nobody else needs it. */
  async function type(text) {
    let tries = 0;
    Object.assign(run, { going: false, sent: false });
    for (;; await tick()) {
      const box = site.composer();
      if (!box) {
        say('Can’t find the message box on this page.', 'waiting');
        continue;
      }
      const now = boxText();
      if (now && stillOurs(text, now)) break; // the site kept it as a draft across a reload
      if (site.busy()) say(`${site.label} is answering you. The team won’t see this.`, 'waiting');
      else if (now || Date.now() < run.quiet) say('Waiting until the message box is free', 'waiting');
      else if (dom.setText(box, text)) break;
      else if (++tries > 8) throw new Off(CANT_TYPE);
    }
    Object.assign(run, { typing: text, pressed: 0, strayed: false, last: text, drawn: false, known: new WeakSet(), before: site.replies().length });
    look();
  }

  /** Wait until it has been sent. False if it was removed, or replaced by something else. */
  async function sent(text) {
    let gone = 0;
    for (;; await tick()) {
      look();
      if (boxText()) {
        gone = 0;
        say('Press send to continue', 'waiting');
        continue;
      }
      gone ||= Date.now();
      if (!stillOurs(text, run.last)) return false;
      if (site.busy() || answer().all) {
        if (!run.going) Object.assign(run, { going: true, strayed: false });
        return true;
      }
      const pressed = gone - run.pressed < PRESS;
      // Some boxes show new text a moment later, so an empty one means nothing yet.
      if (!pressed && Date.now() - gone > 2000) return false;
      // Don't offer it again: the site may be refusing because of a limit.
      if (Date.now() - gone > PATIENCE) say('No answer yet. Check the page.', 'waiting');
    }
  }

  async function deliver(text) {
    for (let failed = 0; ; ) {
      await type(text);
      const ok = await sent(text);
      run.typing = null;
      if (ok) return;
      if (!run.drawn && ++failed === 3) throw new Off(CANT_TYPE);
      run.quiet = Math.max(run.quiet, Date.now() + 5000); // they took it out for a reason
    }
  }

  async function listen() {
    let seen = '';
    let since = Date.now();
    run.sent = true;
    for (;; await tick()) {
      const { mine, all, lost } = answer();
      if (run.from && !run.from.isConnected && lost && (run.cut || (run.fresh && run.strayed))) throw new Off(ANOTHER_CHAT);
      if (mine.length) {
        const [first] = mine;
        const start = first.textContent.slice(0, 80);
        Object.assign(run, { from: first, opening: start.length === 80 ? start : '' });
      }
      const text = mine.map((e) => e.textContent).join('\n');
      if (text !== seen) {
        seen = text;
        since = Date.now();
      }
      const steady = Date.now() - since;
      const busy = site.busy() && all <= mine.length;
      if (mine.length && !busy && steady >= STEADY) {
        const parts = mine.map((e) => dom.read(e));
        const read = { text: parts.map((p) => p.text).join('\n\n').trim(), blocks: parts.flatMap((p) => p.blocks) };
        if (read.text || read.blocks.length || steady > PATIENCE) return read;
      }
      if (!busy && steady > PATIENCE) say('No answer yet. Check the page.', 'waiting');
      else say(`${site.label} is answering`, 'working');
    }
  }

  async function report(read) {
    await unlessOff(run.told);
    for (;;) {
      const r = await unlessOff(ask({ do: 'reply', ...read, count: site.replies().length }));
      if (r.problem === 'off') check(r);
      if (r.problem !== 'gone' && r.problem !== 'lost') break;
      if (r.problem === 'gone') offline();
      await tick(r.problem === 'gone' ? RETRY : TICK);
    }
    Object.assign(run, { sent: false, from: null, opening: '', cut: undefined });
  }

  /** After a reload, older messages take a moment to come back, or only some do. Until then we'd mistake one for an answer. */
  async function settle(count) {
    const until = Date.now() + PATIENCE;
    let seen = 0;
    let since = Date.now();
    for (; Date.now() < until; await tick()) {
      const now = site.replies().length;
      if (now !== seen) since = Date.now();
      seen = now;
      if (site.composer() && (now >= count || (now && Date.now() - since > RETRY))) return;
    }
  }

  async function work(kept) {
    let text;
    if (kept) {
      text = kept.text;
      show({ text: 'Back on the team' });
      await settle(kept.count);
      if (text && kept.sent) {
        Object.assign(run, { before: kept.count, going: true, fresh: kept.count === 0 });
        await report(await listen());
        text = null;
      }
    } else {
      text = await join();
    }
    for (;;) {
      text ||= await nextText();
      await deliver(text);
      await report(await listen());
      text = null;
    }
  }

  /** Never leave our text behind, unless the person made it theirs. */
  function tidy() {
    const box = run?.typing && site.composer();
    if (box && same(run.typing, dom.getText(box))) dom.setText(box, '');
  }

  async function start(kept) {
    if (run) return;
    run = {
      path: location.pathname, note: '', told: Promise.resolve(), quiet: 0, typing: null, last: '', before: 0,
      drawn: false, known: new WeakSet(), from: null, opening: '', cut: undefined, pressed: 0, going: false, strayed: false, fresh: false, sent: !!kept?.sent,
    };
    run.stopped = new Promise((_, no) => (run.stop = (why = '') => no(new Off(why))));
    run.stopped.catch(() => {});
    show({ on: true, name: kept?.name ?? '', text: '', state: '' });
    for (const type of EVENTS) window.addEventListener(type, onUser, true);
    window.addEventListener('pagehide', tidy);
    const watching = setInterval(watch, TICK * 2);

    let why = '';
    try {
      await work(kept);
    } catch (e) {
      if (!(e instanceof Off)) console.error('twinwork', e);
      why = e instanceof Off ? e.message : 'Off the team: something went wrong on this page. Reload it and try again.';
    }
    clearInterval(watching);
    for (const type of EVENTS) window.removeEventListener(type, onUser, true);
    window.removeEventListener('pagehide', tidy);
    try {
      if (run.typing && !run.drawn) await new Promise((r) => setTimeout(r, 500)); // it may still be on its way into the box
      tidy();
    } finally {
      run = null;
      if (why) show({ on: false, text: why, state: '' });
      else {
        Object.assign(view, { on: false, text: '', state: '' });
        hidePill();
      }
      ask({ do: 'leave' }).catch(() => {});
    }
  }

  // --- the popup's switch, and reloads ------------------------------------------------

  chrome.runtime.onMessage.addListener((msg, _, respond) => {
    if (msg.do === 'on') start();
    if (msg.do === 'off') run?.stop();
    respond({ ...view });
  });

  ask({ do: 'hello', path: location.pathname })
    .then((kept) => {
      if (kept.name) start(kept);
      if (kept.moved) show({ on: false, name: kept.moved, text: ANOTHER_CHAT, state: '' });
    })
    .catch(() => {});
})();
