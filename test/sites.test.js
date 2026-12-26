import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import '../extension/sites.js';
import '../extension/dom.js';

const { twinworkSites: sites, twinworkSiteFor: siteFor, twinworkDom: dom } = globalThis;
const fixtures = new URL('./fixtures/sites/', import.meta.url);

test('every site has what the extension calls', () => {
  assert.equal(sites.length, 16);
  for (const s of sites) {
    assert.match(s.name, /^[a-z0-9_-]{1,28}$/); // room for "-2" when there are several
    assert.ok(s.label && s.hosts.length, s.id);
    for (const f of ['composer', 'sendButton', 'busy', 'replies']) assert.equal(typeof s[f], 'function', `${s.id}.${f}`);
  }
  for (const f of ['setText', 'getText', 'read']) assert.equal(typeof dom[f], 'function');
});

test('names, ids and hosts are never shared', () => {
  for (const all of [sites.map((s) => s.id), sites.map((s) => s.name), sites.flatMap((s) => s.hosts)]) {
    assert.deepEqual(all.filter((x, i) => all.indexOf(x) !== i), []);
  }
});

test('a host finds its site', () => {
  const expected = {
    'chatgpt.com': 'chatgpt-web', 'claude.ai': 'claude-web', 'gemini.google.com': 'gemini-web', 'aistudio.google.com': 'aistudio-web',
    'grok.com': 'grok-web', 'perplexity.ai': 'perplexity-web', 'www.perplexity.ai': 'perplexity-web', 'chat.deepseek.com': 'deepseek-web',
    'copilot.microsoft.com': 'copilot-web', 'chat.mistral.ai': 'mistral-web', 'kimi.com': 'kimi-web', 'www.kimi.com': 'kimi-web',
    'chat.qwen.ai': 'qwen-web', 'chat.z.ai': 'zai-web', 'meta.ai': 'meta-web', 'www.meta.ai': 'meta-web', 'poe.com': 'poe-web',
    'huggingface.co': 'huggingface-web', 'duck.ai': 'duck-web', 'duckduckgo.com': 'duck-web',
  };
  for (const [host, name] of Object.entries(expected)) assert.equal(siteFor(host).name, name);
  assert.equal(siteFor('Claude.AI').name, 'claude-web');
});

test('an unknown host gets a guess, never a listed site', () => {
  for (const host of ['chat.example.com', 'notclaude.ai', 'claude.ai.example.com', 'localhost:3000', 'a-very-long-host-name-for-a-chat.example.co.uk']) {
    const guess = siteFor(host);
    assert.ok(!sites.includes(guess), host);
    assert.match(guess.name, /^[a-z0-9_-]{1,28}$/);
    assert.equal(siteFor(host), guess, 'it has to remember what was sent');
    for (const f of ['composer', 'sendButton', 'busy', 'replies']) assert.equal(typeof guess[f], 'function');
  }
});

// The rest needs a real browser. Playwright isn't a dependency: point
// TWINWORK_PLAYWRIGHT at an installed copy's index.mjs to run it.
const playwright = await import(process.env.TWINWORK_PLAYWRIGHT ?? 'playwright').catch(() => null);
const browser = await playwright?.chromium.launch().catch(() => null);
const skip = browser ? false : 'no Playwright browser';
test.after(() => browser?.close());

async function open(html, host = 'chat.example.com', path = '/chat/1') {
  const page = await browser.newPage();
  await page.route('**/*', (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: html }));
  await page.goto(`https://${host}${path}`);
  for (const f of ['sites.js', 'dom.js']) await page.addScriptTag({ content: fs.readFileSync(new URL(`../extension/${f}`, import.meta.url), 'utf8') });
  return page;
}

const CODE = 'def add(a, b):\n    if a < 1:\n\n        return "x  y"\n    return a + b';
const TEXT = (language) => `Here is one way:\n\n- first\n- second\n\n\`\`\`${language}\n${CODE}\n\`\`\`\n\nDone.`;
const MESSAGE = 'please add\n\n```js\nif (a  < b) {\n    x("<p>&amp;")\n}\n```\n**now**';

for (const id of [...sites.map((s) => s.id), 'unknown']) {
  test(`${id}: finds the parts of the page and reads the answer`, { skip }, async () => {
    const host = sites.find((s) => s.id === id)?.hosts[0] ?? 'chat.example.com';
    const page = await open(fs.readFileSync(new URL(`${id}.html`, fixtures), 'utf8'), host);
    const got = await page.evaluate(async (message) => {
      const site = twinworkSiteFor(location.hostname);
      const composer = site.composer();
      // Nothing listens on these pages, so a rich editor's own events do nothing.
      const field = composer.tagName === 'TEXTAREA' || composer.matches('.ProseMirror, .ql-editor');
      if (id() === 'unknown') { twinworkDom.setText(composer, 'please add'); site.composer(); }
      const typed = !field || (twinworkDom.setText(composer, message) && twinworkDom.getText(composer) === message);
      const send = site.sendButton();
      const idle = site.busy();
      const holder = document.getElementById('send');
      const before = holder.innerHTML;
      const inside = holder.contains(send);
      holder.innerHTML = document.getElementById('stop').innerHTML;
      const writing = site.busy();
      const sendWhileWriting = site.sendButton();
      holder.innerHTML = before;
      const straightAfter = site.busy();
      await new Promise((r) => setTimeout(r, 1600));
      return {
        typed, inside, idle, writing, sendWhileWriting: !!sendWhileWriting, straightAfter, later: site.busy(),
        replies: site.replies().map((r) => twinworkDom.read(r)),
      };
      function id() { return location.hostname === 'chat.example.com' ? 'unknown' : ''; }
    }, MESSAGE);
    await page.close();
    assert.deepEqual(got, {
      typed: true, inside: true, idle: false, writing: true, sendWhileWriting: false, straightAfter: true, later: false,
      replies: [{ text: TEXT('python'), blocks: [CODE] }],
    });
  });
}

test('code survives however the page draws it', { skip }, async () => {
  const lines = CODE.replace(/</g, '&lt;').split('\n');
  const ways = {
    plain: `<pre>${lines.join('\n')}</pre>`,
    numberColumn: `<pre><code style="float:left"><span>1\n</span><span>2\n</span><span>3\n</span><span>4\n</span><span>5\n</span></code><code>${lines.join('\n')}</code></pre>`,
    numberSpans: `<pre><code>${lines.map((l, i) => `<span class="linenumber">${i + 1}</span>${l}\n`).join('')}</code></pre>`,
    table: `<pre><code><table><tbody>${lines.map((l, i) => `<tr><td class="hljs-ln-numbers" data-line-number="${i + 1}"></td><td>${l || '\n'}</td></tr>`).join('')}</tbody></table></code></pre>`,
    codeMirror: `<pre><div class="cm-editor"><div class="cm-scroller"><div class="cm-gutters">1\n2</div><div class="cm-content" style="white-space:pre">${lines.map((l) => `<div class="cm-line">${l || '<br>'}</div>`).join('')}</div></div></div></pre>`,
    breaks: `<pre><code>${lines.join('<br>')}</code></pre>`,
    button: `<pre><button>Copy</button><code>${lines.join('\n')}\n</code></pre>`,
    lineSpans: `<pre><code>${lines.map((l) => `<span class="line" data-line="1">${l}</span>`).join('\n')}</code></pre>`,
  };
  const page = await open('<body></body>');
  for (const [name, html] of Object.entries(ways)) {
    const read = await page.evaluate((h) => { document.body.innerHTML = `<div id="r"><p>Look:</p>${h}</div>`; return twinworkDom.read(document.getElementById('r')); }, html);
    assert.deepEqual(read.blocks, [CODE], name);
    assert.match(read.text, /^Look:\n\n```/, name);
  }
  const odd = await page.evaluate(() => {
    document.body.innerHTML = '<div id="r"><p>a<br>b <code>c</code></p><ol><li>x<ul><li>y</li></ul></li><li>z</li></ol><table><tr><th>k</th><th>v</th></tr><tr><td>1</td><td>2</td></tr></table><div>Run this:<pre>\n\t@twinwork x\n\n</pre></div><pre><code>two</code></pre><p hidden>no</p></div>';
    return twinworkDom.read(document.getElementById('r'));
  });
  assert.deepEqual(odd.blocks, ['\t@twinwork x\n', 'two']);
  assert.equal(odd.text, 'a\nb c\n\n1. x\n  - y\n2. z\n\nk | v\n1 | 2\n\nRun this:\n\n```\n\t@twinwork x\n\n```\n\n```\ntwo\n```');
  await page.close();
});

test('code that is only partly on the page is never passed on as whole', { skip }, async () => {
  const page = await open('<div id="r"><p>Look:</p><pre><div class="cm-editor"><div class="cm-content"><div class="cm-line">a</div><div class="cm-gap" style="height:900px"></div></div></div></pre></div>');
  assert.deepEqual(await page.evaluate(() => twinworkDom.read(document.getElementById('r'))),
    { text: 'Look:\n\n[A code block here is too long to read from the page.]', blocks: [], partial: true });
  await page.close();
});

test('typing fails cleanly, and never pastes', { skip }, async () => {
  const page = await open('<textarea maxlength="5"></textarea><textarea id="ro" readonly></textarea><div id="e" class="ProseMirror" contenteditable="true"></div><div id="p" contenteditable="true"></div>');
  const got = await page.evaluate(() => {
    let pastes = 0;
    document.addEventListener('paste', () => pastes++, true);
    const $ = (s) => document.querySelector(s);
    // A site that throws long text out again, as one that attaches it would.
    $('#e').addEventListener('input', () => { if ($('#e').textContent.length > 99) $('#e').replaceChildren(); });
    const long = 'line of text\n'.repeat(1200);
    const t0 = performance.now();
    return {
      readonly: twinworkDom.setText($('#ro'), 'x'),
      attached: twinworkDom.setText($('#e'), long),
      left: twinworkDom.getText($('#e')).trim(),
      long: twinworkDom.setText($('#p'), long) && twinworkDom.holds($('#p'), long),
      fast: performance.now() - t0 < 2000,
      gone: twinworkDom.setText(document.createElement('textarea'), 'x'),
      pastes,
    };
  });
  await page.close();
  assert.deepEqual(got, { readonly: false, attached: false, left: '', long: true, fast: true, gone: false, pastes: 0 });
});
