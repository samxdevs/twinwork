// How to put text in a chat page's message box, and how to read an answer.
// This runs beside the page's own code but can't reach its objects, so
// everything goes through the page's elements and standard browser events. No
// paste event and no clipboard: the clipboard is the user's, and several sites
// turn a long paste into an attached file.
(() => {
  const NBSP = /\u00a0/g;
  const INVISIBLE = /[\u200b\ufeff]/g;
  const all = (el, selector) => [...el.querySelectorAll(selector)];

  // --- the message box -----------------------------------------------------

  const isField = (el) => el.tagName === 'TEXTAREA' || el.tagName === 'INPUT';
  const BLOCK = /^(block|flex|grid|list-item|table|table-row|flow-root)$/;
  const isBlock = (el) => BLOCK.test(getComputedStyle(el).display);

  function getText(composer) {
    if (isField(composer)) return composer.value;
    let out = '';
    let fresh = true; // at the start of a line that is already open
    const line = () => { if (!fresh) { out += '\n'; fresh = true; } };
    let closed = false;
    const walk = (parent) => {
      for (const node of parent.childNodes) {
        if (node.nodeType === 3) {
          const text = node.data.replace(INVISIBLE, '');
          if (!text) continue;
          if (closed) line();
          out += text;
          fresh = closed = false;
        } else if (node.nodeType !== 1 || node.hasAttribute('data-slate-placeholder')) {
          continue;
        } else if (node.tagName === 'BR') {
          // The last <br> in a block only holds the line open.
          if (node.nextSibling) {
            out += '\n';
            fresh = closed = false;
          }
        } else if (isBlock(node)) {
          line();
          walk(node);
          fresh = false;
          closed = true;
        } else walk(node);
      }
    };
    walk(composer);
    return out.replace(NBSP, ' ');
  }

  // Editors add or drop a line break at the very end; nothing else may differ.
  const comparable = (text) => text.replace(/\r\n?/g, '\n').replace(NBSP, ' ').replace(INVISIBLE, '').replace(/\n+$/, '');
  const holds = (composer, text) => comparable(getText(composer)) === comparable(text);

  function selectAll(el) {
    el.focus({ preventScroll: true });
    const range = document.createRange();
    range.selectNodeContents(el);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    // Editors read the selection when told it changed, and the browser only
    // tells them later.
    document.dispatchEvent(new Event('selectionchange'));
  }

  const typed = (el) => el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));

  // The event a spelling suggestion causes. Lexical and Slate take its text in
  // one go, line breaks included, and don't treat it as a paste.
  function replaceEvent(el, text) {
    const dataTransfer = new DataTransfer();
    dataTransfer.setData('text/plain', text);
    return !el.dispatchEvent(new InputEvent('beforeinput', {
      bubbles: true, cancelable: true, composed: true,
      ...(text ? { inputType: 'insertReplacementText', dataTransfer } : { inputType: 'deleteContentBackward' }),
    }));
  }

  // ProseMirror and Quill watch their own elements and take in what changed.
  function writeElements(el, text, tag = 'p') {
    const lines = text.split('\n');
    // Some editors style a single line that ends like Markdown, as if it had
    // just been typed, and drop the asterisks. A second line prevents that.
    if (tag === 'p' && lines.length === 1 && /[^\p{L}\p{N}\s.?!]$/u.test(text)) lines.push('');
    el.replaceChildren(...lines.map((line) => {
      const row = document.createElement(tag);
      row.append(line || document.createElement('br'));
      return row;
    }));
    typed(el);
  }
  // A plain editable box with no editor behind it, or one we don't know. Pages
  // read these with innerText, where a <p> would count as two line breaks.
  const writeRows = (el, text) => writeElements(el, text, 'div');

  const command = (el, text) => (text
    ? document.execCommand('insertText', false, text)
    : document.execCommand('delete'));

  // True if the box takes the text. Lexical and Slate draw it a moment later, so
  // for them this means the editor accepted it; `holds` can tell once it's drawn.
  function setText(composer, text) {
    text = String(text).replace(/\r\n?/g, '\n');
    if (!composer?.isConnected) return false;
    if (isField(composer)) {
      if (composer.disabled || composer.readOnly) return false;
      composer.focus({ preventScroll: true });
      // React replaces `value` on the element and ignores changes made through it.
      const type = composer.tagName === 'INPUT' ? HTMLInputElement : HTMLTextAreaElement;
      Object.getOwnPropertyDescriptor(type.prototype, 'value').set.call(composer, text);
      typed(composer);
      composer.dispatchEvent(new Event('change', { bubbles: true }));
      return holds(composer, text);
    }
    // Rewriting the same text could look like nothing but a new line, which
    // ProseMirror takes for the Enter key, and Enter sends.
    if (holds(composer, text)) return true;

    if (composer.matches('[data-lexical-editor], [data-slate-editor]')) {
      selectAll(composer);
      // Only one try: with nothing drawn yet, a second would add the text twice.
      return replaceEvent(composer, text) || command(composer, text);
    }
    const ways = composer.matches('.ProseMirror, .tiptap, .ql-editor') ? [writeElements, command] : [command, writeRows];
    for (const way of ways) {
      selectAll(composer);
      way(composer, text);
      if (holds(composer, text)) return true;
    }
    // Half a message is worse than none.
    selectAll(composer);
    ways.includes(writeElements) ? writeElements(composer, '') : command(composer, '');
    return false;
  }

  // --- answers -------------------------------------------------------------

  // Where the answer proper is, on sites that keep the thinking, sources and
  // buttons in the same message.
  const ANSWER = [
    '[data-message-part-type="answer"]', // Mistral
    '.ds-assistant-message-main-content', // DeepSeek
    '.response-message-content.phase-answer', // Qwen
    '[data-perf-reply-text]', // Claude
    '[data-markdown-text-style="assistant-message"]', // ChatGPT
    'message-content', // Gemini
    '.chat-markdown', // Z.ai
    '[data-markdown-row]', // Grok
    '[data-testid="markdown-reply"]', // Copilot
    '[data-renderer="lm"]', // Perplexity
    '.toolcall-rollup__tail', // Kimi
  ];

  const THINKING = [
    '.ds-think-content', '.thinking-chain-container', '.thinking-block', '.thinking-container', '.toolcall-container', '.toolcall-flow',
    '[data-message-part-type="reasoning"]', 'ms-thought-chunk', 'ms-agent-activity-steps', 'model-thoughts', 'details[type="reasoning"]',
    '[class*="qwen-chat-thinking"]', '[data-testid="thinking-status"]', '[data-testid^="subagent-cot"]', '[data-cds="TurnStatus"]',
    '[data-exclude-from-copy]', '[data-testid*="reasoning"]', '[data-testid*="thinking"]',
  ];
  const EXTRAS = [
    'button', '[role="button"]', '[role="toolbar"]', '[role="menu"]', 'svg', 'style', 'script', 'noscript', 'template', 'textarea', 'input', 'select',
    '.sr-only', '.cdk-visually-hidden', '.visually-hidden',
    '[data-markdown-copy="exclude"]', '[data-message-actions]', 'message-actions', '.response-footer', '.response-message-footer',
    // Where a statement came from
    '[data-pplx-citation]', '.citation-nbsp', '[data-testid*="citation"]', 'source-footnote', 'sources-carousel-inline', 'sources-list',
    '.citation-marker', '[data-testid="sources-pill"]', '[data-testid="source-search-pill"]', '.pua-ref-renderer', '.okc-cards-container', '.ds-markdown-cite',
    // What to ask next
    '[data-testid*="suggest"]', '[data-testid*="follow-up"]', '[class*="suggested-question"]', '[class*="follow-up"]', '[class*="followup"]',
    '[class*="FollowupPrompt"]',
  ];
  const SKIP = [...THINKING, ...EXTRAS].join(',');

  // Every line has its own element in these, with nothing between the lines.
  const LINE = '.view-line, .cm-line, .line, [data-line-index], [data-line]';
  const NUMBERS = '.cm-gutters, .margin, .linenumber, .line-number, .line-numbers, .line-numbers-rows, .lineno, .linenos, .hljs-ln-numbers, .react-syntax-highlighter-line-number, [data-line-number]';
  const CODE = [
    '[data-client-defined-widget="code_block"]', '[data-code-block="true"]', 'code-block', 'ms-code-block', '.md-code-block', '[data-markdown-code]',
    'div[data-testid="code-block"]', '[data-server-code-block]', '.segment-code', '[id^="code-block-host-"]', '[data-streamdown="code-block"]',
    'pre', '.cm-editor', '.monaco-editor',
  ].join(',');

  const outermost = (els) => els.filter((el) => !els.some((other) => other !== el && other.contains(el)));

  function lineText(el) {
    // An empty line has a filler: a <br>, a space that can't break, or "\n".
    const text = rawCode(el).replace(/\n$/, '');
    return /^\u00a0$/.test(text) ? '' : text;
  }

  function rawCode(root) {
    let out = '';
    const walk = (parent) => {
      const children = [...parent.children];
      const between = [...parent.childNodes].filter((n) => n.nodeType === 3).map((n) => n.data).join('');
      const perLine = children.length > 0 && !between.trim() && !between.replace(/\n/g, '')
        && children.every((c) => c.tagName !== 'BR' && (c.matches(LINE) || isBlock(c)) && !c.matches('pre, code') && !c.querySelector('pre, code'));
      if (perLine && (children.length > 1 || children[0].matches(LINE))) {
        out += children.map(lineText).join('\n');
        return;
      }
      for (const node of parent.childNodes) {
        if (node.nodeType === 3) out += node.data;
        else if (node.nodeType !== 1) continue;
        else if (node.tagName === 'BR') out += '\n';
        else {
          if (out && !out.endsWith('\n') && isBlock(node)) out += '\n';
          walk(node);
        }
      }
    };
    walk(root);
    return out;
  }

  const isNumbers = (el) => /^[\s\d]*$/.test(el.textContent);

  // Editors only draw the lines on screen, and some pages fold long code away.
  function incomplete(block) {
    if (block.querySelector('[data-chatgpt-copy-code]') || block.matches('[data-chatgpt-copy-code]')) return false;
    if (block.querySelector('.cm-gap') || block.matches('[data-server-code-block]') && block.querySelector('button[aria-expanded="false"]')) return true;
    const view = block.querySelector('.view-lines');
    const height = parseFloat(view?.style.height);
    const line = parseFloat(view?.style.lineHeight);
    if (!height || !line) return false;
    // Monaco may leave up to a screenful of empty space after the last line.
    const drawn = view.querySelectorAll('.view-line').length * line;
    return height - drawn > (view.closest('.monaco-editor')?.clientHeight ?? 0);
  }

  // The exact code in a block, and its language if the page names it.
  function readCode(block) {
    const language = languageOf(block);
    const kept = block.matches('[data-chatgpt-copy-code]') ? block : block.querySelector('[data-chatgpt-copy-code]');
    if (kept) return { language, code: trimEnd(kept.getAttribute('data-chatgpt-copy-code')) };

    const monaco = all(block, '.view-lines .view-line');
    if (monaco.length) {
      // Monaco places its lines by position and reuses their elements in any order.
      const top = (el) => parseFloat(el.style.top) || 0;
      const lines = monaco.map((el, i) => ({ el, i })).sort((a, b) => top(a.el) - top(b.el) || a.i - b.i);
      return { language, code: trimEnd(lines.map(({ el }) => lineText(el)).join('\n').replace(NBSP, ' ')) };
    }
    const mirror = block.querySelector('.cm-content');
    const numbered = all(block, '[data-line-index]');
    if (!mirror && numbered.length) return { language, code: trimEnd(numbered.map(lineText).join('\n')) };

    const pre = block.matches('pre') ? block : block.querySelector('pre');
    let root = mirror ?? pre ?? block;
    if (!mirror) {
      const codes = all(root, 'code').filter((c) => !isNumbers(c) || !c.textContent.includes('\n'));
      if (codes.length === 1) root = codes[0];
    }
    const copy = root.cloneNode(true);
    // Measured in the page: what counts as a line depends on its styles.
    const holder = document.createElement('div');
    holder.style.cssText = 'position:fixed;left:-99999px;top:0;width:9999px;visibility:hidden;contain:strict';
    holder.setAttribute('aria-hidden', 'true');
    let code;
    if (all(root, `${NUMBERS}, button, [role="button"], figcaption, td, .cm-widgetBuffer, style`).length || root.matches('pre')) {
      root.parentElement.append(holder);
      holder.append(copy);
      for (const el of all(copy, NUMBERS)) if (el.matches('.cm-gutters, .margin') || isNumbers(el)) el.remove();
      for (const el of all(copy, 'td, code, span')) {
        // A column that counts 1, 2, 3 and isn't marked as line numbers.
        if (/^\s*1\s*\n\s*2\s*(\n\s*\d+\s*)*$/.test(el.textContent) && el.nextElementSibling) el.remove();
      }
      for (const el of all(copy, 'button, [role="button"], figcaption, style, .cm-widgetBuffer')) el.remove();
      if (root.matches('pre')) {
        // A header without a <code> beside it to tell them apart.
        const first = copy.firstElementChild;
        if (language && first && first.nextSibling && first.textContent.trim().toLowerCase() === language) first.remove();
      }
      code = rawCode(copy);
      holder.remove();
    } else code = rawCode(root);
    return { language, code: trimEnd(code.replace(INVISIBLE, '')) };
  }

  // Pages end a block with a line break that isn't part of the code.
  const trimEnd = (code) => code.replace(/\n$/, '');

  const LANGUAGE = /^[a-z][a-z0-9+#._-]{0,19}$/;
  function languageOf(block) {
    const named = [block, ...all(block, '[class*="language-"], [data-language], [data-mode-id]')]
      .map((el) => el.getAttribute('data-language') || el.getAttribute('data-mode-id') || /(?:^|\s)language-([^\s]+)/.exec(el.getAttribute('class') ?? '')?.[1])
      .find(Boolean);
    if (named) return LANGUAGE.test(named.toLowerCase()) ? named.toLowerCase() : '';
    for (const el of all(block, 'span, div, figcaption, p')) {
      if (el.closest('pre code, .cm-content, .view-lines, button, [role="button"]') || el.querySelector('pre, code')) continue;
      const word = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.data).join('').trim().toLowerCase();
      if (word) return LANGUAGE.test(word) ? word : '';
    }
    return '';
  }

  // A plain <pre> whose wrapper also holds its language and a copy button.
  function widen(block, root) {
    let best = block;
    for (let el = block.parentElement; el && el !== root && root.contains(el); el = el.parentElement) {
      if (all(el, 'pre').length > 1 || el.querySelector('p, li, h1, h2, h3, h4, table, blockquote')) break;
      const copy = el.cloneNode(true);
      for (const x of all(copy, `pre, .cm-editor, .monaco-editor, ${EXTRAS.join(',')}`)) x.remove();
      const label = copy.textContent.trim();
      if (label && !LANGUAGE.test(label.toLowerCase())) break;
      if (el.querySelector('button, [role="button"]')) best = el;
    }
    return best;
  }

  const PARAGRAPH = /^(P|H[1-6]|PRE|UL|OL|TABLE|BLOCKQUOTE|HR|DL|FIGURE)$/;

  function read(reply) {
    const blocks = [];
    let partial = false; // some code could not be read, and was left out
    let out = '';
    let glue = false; // right after a list marker, where a new line isn't wanted
    const lines = (n) => {
      if (!out || glue) return;
      out = out.replace(/[ \t]+$/, '');
      const have = /\n*$/.exec(out)[0].length;
      if (have < n) out += '\n'.repeat(n - have);
    };
    const add = (text) => { if (text) { out += text; glue = false; } };

    const walk = (parent, root, depth) => {
      for (const node of parent.childNodes) {
        if (node.nodeType === 3) {
          const space = getComputedStyle(parent).whiteSpace;
          let text = node.data.replace(INVISIBLE, '');
          if (/^(pre|pre-wrap|break-spaces)$/.test(space)) { add(text); continue; }
          text = space === 'pre-line' ? text.replace(/[ \t]+/g, ' ') : text.replace(/[ \t\r\n]+/g, ' ');
          if (/(^|\s)$/.test(out)) text = text.replace(/^ /, '');
          add(text);
          continue;
        }
        if (node.nodeType !== 1) continue;
        const code = codeAt.get(node);
        if (code) {
          lines(2);
          if (code.partial) {
            // Half a file saved over a whole one is worse than no answer.
            partial = true;
            add('[A code block here is too long to read from the page.]');
            lines(2);
            continue;
          }
          blocks.push(code.code);
          // Longer than any fence inside, so the end can't be mistaken.
          const fence = '`'.repeat(Math.max(3, ...(code.code.match(/`{3,}/g) ?? []).map((f) => f.length + 1)));
          add(`${fence}${code.language}\n${code.code}\n${fence}`);
          lines(2);
          continue;
        }
        if (node.matches(SKIP)) continue;
        const style = getComputedStyle(node);
        if (style.display === 'none' || style.visibility === 'hidden') continue;
        const tag = node.tagName;
        if (tag === 'BR') { out = out.replace(/ +$/, ''); add('\n'); continue; }
        if (node.matches('.katex, ms-katex, .math-inline, .math-block')) {
          // Drawn maths repeats itself for screen readers; the source is exact.
          const tex = node.querySelector('annotation[encoding="application/x-tex"]')?.textContent ?? node.getAttribute('data-math');
          if (tex) { add(tex.trim()); continue; }
        }
        if (tag === 'TD' || tag === 'TH') {
          if (node.previousElementSibling) add(' | ');
          walk(node, root, depth);
          continue;
        }
        const nested = /^[UO]L$/.test(tag) && depth > 0;
        const gap = PARAGRAPH.test(tag) && !nested && !(tag === 'P' && depth > 0) ? 2 : isBlock(node) ? 1 : 0;
        if (gap) lines(gap);
        if (tag === 'LI') {
          const list = node.parentElement;
          const number = list.tagName === 'OL' ? (list.start || 1) + [...list.children].filter((c) => c.tagName === 'LI').indexOf(node) : 0;
          add(`${'  '.repeat(Math.max(0, depth - 1))}${number ? `${number}.` : '-'} `);
          glue = true;
        }
        walk(node, root, /^[UO]L$/.test(tag) ? depth + 1 : depth);
        if (gap) lines(gap);
      }
    };

    const wanted = (el) => { const skip = el.closest(SKIP); return !skip || skip === reply || !reply.contains(skip); };
    let parts = outermost(all(reply, ANSWER.join(','))).filter(wanted);
    if (!parts.length) parts = [reply];
    const codeAt = new Map();
    for (const part of parts) {
      for (const el of outermost(all(part, CODE))) {
        if (!wanted(el) || el.matches('div, section') && !el.querySelector('pre, code, .cm-editor, .monaco-editor, [data-line-index], [data-chatgpt-copy-code]')) continue;
        const whole = widen(el, part);
        codeAt.set(whole, { ...readCode(whole), partial: incomplete(whole) });
      }
    }
    for (const part of parts) {
      lines(2);
      walk(part, part, 0);
    }
    return partial ? { text: out.trim(), blocks, partial } : { text: out.trim(), blocks };
  }

  globalThis.twinworkDom = { setText, getText, holds, read };
})();
