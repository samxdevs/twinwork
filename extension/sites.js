// What each chat website's page looks like. Pages change often, so everything
// has fallbacks, best first: names the site gives its own parts (test ids, data
// attributes), then structure, then class names. Button labels are in the
// user's language, so they only ever help, and are never the only way.
(() => {
  const list = (x) => (Array.isArray(x) ? x : [x]);
  const visible = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const every = (selector, root = document) => {
    // A browser that doesn't know a selector shouldn't lose the other ones.
    try { return [...root.querySelectorAll(selector)]; } catch { return []; }
  };
  const first = (selectors, ok = visible) => {
    for (const selector of list(selectors)) {
      const el = every(selector).find(ok);
      if (el) return el;
    }
    return null;
  };
  const outermost = (els) => els.filter((el) => !els.some((other) => other !== el && other.contains(el)));

  const pressable = (el) => visible(el) && !el.disabled && !el.closest('[aria-disabled="true"], [inert]')
    && ![...el.classList].some((c) => /^(is-)?disabled$|^[^:]*--disabled$/.test(c));

  const STOP = /\b(stop|cancel|arr[êe]ter|detener|parar|interromp|interrompi|stopp|anhalten|abbrechen|stoppen|zatrzymaj|durdur|hentikan|dừng|остановить|зупинити)|停止|中止|중지|중단|หยุด|रोकें|إيقاف|עצור/i;
  const SEND = /\b(send|submit|envoyer|enviar|invia|senden|absenden|verzenden|wyślij|gönder|kirim|gửi|отправить|надіслати)|发送|傳送|送信|보내기|전송|제출|ส่ง|भेजें|إرسال|שלח/i;
  const labels = (el) => ['aria-label', 'title', 'data-testid', 'data-test-id', 'id', 'name'].map((a) => el.getAttribute(a) ?? '').join(' ');
  // A round button with only a square in it means stop everywhere.
  const square = (el) => {
    const shapes = every('svg rect, svg path, svg circle, svg line, svg polyline', el);
    return shapes.length === 1 && shapes[0].tagName.toLowerCase() === 'rect';
  };
  const stops = (el) => STOP.test(labels(el)) || /(^|[\s_-])stop([\s_-]|$)/.test(el.getAttribute('class') ?? '') || square(el);
  const OTHER = /dictat|voice|record|speech|audio|read aloud|朗读|语音|음성|音声/i;

  // The part of the page around the message box that holds its buttons.
  function around(composer) {
    const form = composer.closest('form');
    if (form) return form;
    let el = composer;
    for (let i = 0; i < 8 && el.parentElement && el.parentElement !== document.body; i++) {
      el = el.parentElement;
      if (every('button, [role="button"]', el).filter(visible).length > 1) break;
    }
    return el;
  }
  const stopNear = (composer) => composer && every('button, [role="button"]', around(composer))
    .find((el) => pressable(el) && stops(el) && !OTHER.test(labels(el)));

  // Between the end of thinking and the first word of the answer, pages
  // sometimes show no sign of life for a moment. Only a longer silence counts.
  const QUIET_MS = 1500;

  function site({ id, label, hosts, composer, send, stop, replies, path, keep }) {
    let lastSign = -Infinity;
    let lastLength = null;
    const here = () => !path || path.test(location.pathname + location.search);
    // One button is often both: send, and stop while the AI writes.
    const isStop = (el) => stops(el) || list(stop).some((selector) => every(selector).some((x) => x.contains(el) || el.contains(x)));
    const canSend = (el) => pressable(el) && !isStop(el);
    const self = {
      id,
      name: `${id}-web`,
      label,
      hosts,
      composer: () => (here() ? first(composer) : null),
      sendButton() {
        const box = self.composer();
        if (!box) return null;
        return first(send, canSend)
          ?? every('button[type="submit"]', around(box)).find((el) => canSend(el) && !OTHER.test(labels(el)))
          ?? every('button, [role="button"]', around(box)).find((el) => canSend(el) && SEND.test(labels(el))) ?? null;
      },
      replies() {
        if (!here()) return [];
        for (const selector of list(replies)) {
          const found = outermost(every(selector)).filter((el) => !keep || keep(el));
          if (found.length) return found;
        }
        return [];
      },
      busy() {
        const now = Date.now();
        // Growing text is a sign too, for when the stop button isn't recognised.
        const all = self.replies();
        const length = `${all.length}:${all.at(-1)?.textContent.length ?? 0}`;
        const grew = lastLength !== null && length !== lastLength;
        lastLength = length;
        if (grew || first(stop, pressable) || stopNear(self.composer())) lastSign = now;
        return now - lastSign < QUIET_MS;
      },
    };
    return self;
  }

  const sites = [
    {
      id: 'chatgpt', label: 'ChatGPT', hosts: ['chatgpt.com', 'chat.openai.com'],
      composer: ['form[data-chatgpt-composer] [contenteditable="true"]', '[data-composer-markdown][contenteditable="true"]', '#prompt-textarea', 'form .ProseMirror[contenteditable="true"]'],
      send: ['form[data-chatgpt-composer] button[type="submit"]', '#composer-submit-button', '[data-testid="send-button"]'],
      stop: ['[data-testid="stop-button"]', 'form[data-chatgpt-composer] button:has(path[d^="M4.5 5.75C4.5 5.05964"])'],
      replies: ['[data-message-author-role="assistant"]', '[data-content-search-unit-key$=":assistant"]', '[data-markdown-text-style="assistant-message"]'],
    },
    {
      id: 'claude', label: 'Claude', hosts: ['claude.ai'],
      composer: ['[data-testid="chat-input"][contenteditable="true"]', '.ProseMirror[contenteditable="true"]', '[contenteditable="true"][role="textbox"]'],
      send: ['[data-testid="chat-input-send"]', '[data-testid="send-button"]', 'button[aria-label="Send message" i]'],
      stop: ['[data-testid="chat-input-stop"]', '[data-testid="assistant-message"][data-is-streaming="true"]', '[data-is-streaming="true"]'],
      replies: ['[data-testid="assistant-message"]', '[data-is-streaming]', '.font-claude-response'],
    },
    {
      id: 'gemini', label: 'Gemini', hosts: ['gemini.google.com'],
      composer: ['rich-textarea .ql-editor[contenteditable="true"]', '[data-test-id="prompt-input"][contenteditable="true"]', '.ql-editor[contenteditable="true"]'],
      send: ['button[data-test-id="send-button"]', '.send-button:not(.stop) button', 'button.send-button:not(.stop)', '[data-test-id="send-button-container"] button'],
      stop: ['button[data-test-id="stop-button"]', '.send-button.stop', 'button:has(mat-icon[fonticon="stop"])', '[data-turn-status="pending"], [data-turn-status="streaming"]'],
      replies: ['model-response', 'section[data-test-id="model-response"]'],
    },
    {
      id: 'aistudio', label: 'Google AI Studio', hosts: ['aistudio.google.com'],
      composer: ['textarea[formcontrolname="promptText"]', 'ms-prompt-box textarea', 'textarea.cdk-textarea-autosize'],
      send: ['ms-run-button button'],
      stop: ['ms-stop-button', 'ms-run-button button:has([fonticon="stop"])', 'ms-run-button .mat-progress-spinner, ms-run-button mat-spinner'],
      replies: ['.chat-turn-container.model', '[data-turn-role="Model"]', '.model-prompt-container'],
      // Its thinking is a message of its own.
      keep: (el) => !el.querySelector('ms-thought-chunk') || every('ms-text-chunk', el).some((t) => !t.closest('ms-thought-chunk')),
    },
    {
      id: 'grok', label: 'Grok', hosts: ['grok.com'],
      composer: ['form[data-composer] [contenteditable="true"]', 'form [contenteditable="true"]', 'form[data-composer] textarea:not([aria-hidden="true"])', 'form textarea:not([aria-hidden="true"])'],
      send: ['[data-composer-action="send"]', '[data-testid="chat-submit"]'],
      stop: ['[data-testid="composer-stop"]', '[data-composer-action="stop"]'],
      replies: ['[data-testid="assistant-message"]', '[id^="response-"]:has(.response-content-markdown):not(:has([data-testid="user-message"]))'],
    },
    {
      id: 'perplexity', label: 'Perplexity', hosts: ['www.perplexity.ai', 'perplexity.ai'],
      composer: ['#ask-input', '[data-lexical-editor="true"][contenteditable="true"]', '[contenteditable="true"][role="textbox"]'],
      send: ['[data-testid="submit-button"]', 'button[aria-label="Submit"]'],
      stop: ['[data-testid*="stop"]'],
      replies: ['[data-workflow-final-text]', '[id^="markdown-content-"]'],
    },
    {
      id: 'deepseek', label: 'DeepSeek', hosts: ['chat.deepseek.com'],
      composer: ['textarea[name="search"]', '#chat-input', 'textarea.ds-scroll-area', 'textarea[placeholder*="DeepSeek" i]'],
      send: ['[role="button"].ds-button--primary.ds-button--circle:not(:has(path[d^="M2 4.88"]))', 'button.ds-button--primary.ds-button--circle:not(:has(path[d^="M2 4.88"]))'],
      stop: ['.ds-button:has(path[d^="M2 4.88"])'],
      replies: ['.ds-message:has(.ds-assistant-message-main-content, .ds-markdown, .ds-think-content)', '.ds-markdown'],
    },
    {
      id: 'copilot', label: 'Microsoft Copilot', hosts: ['copilot.microsoft.com', 'copilot.com', 'www.copilot.com', 'm365.cloud.microsoft'],
      composer: ['#m365-chat-editor-target-element', '#userInput', '[data-testid="composer-input"]'],
      send: ['[data-testid="submit-button"]', 'button[type="submit"]'],
      stop: ['[data-testid="stop-button"]', 'button:has(svg rect[rx="2.5"])'],
      replies: ['[data-testid="copilot-message-div"]', '[data-content="ai-message"]', '[data-testid="ai-message"]'],
    },
    {
      id: 'mistral', label: 'Mistral', hosts: ['chat.mistral.ai'],
      composer: ['.rich-text-editor[contenteditable="true"]', 'form .ProseMirror[contenteditable="true"]', '[data-chat-input-bar] [contenteditable="true"]', 'form textarea'],
      send: ['form:has([contenteditable="true"]) button[type="submit"]', '[data-chat-input-bar] button[type="submit"]'],
      stop: ['form button:has(rect[rx="2"])'],
      replies: ['[data-message-author-role="assistant"]'],
    },
    {
      id: 'kimi', label: 'Kimi', hosts: ['www.kimi.com', 'kimi.com', 'www.kimi.ai', 'kimi.ai'],
      composer: ['.chat-input-editor[contenteditable="true"]', '[data-testid="chat-editor"] [contenteditable="true"]'],
      send: ['.send-button-container:not(.stop):not(.disabled)'],
      stop: ['.send-button-container.stop', '.send-button-container:has(svg[name="stop"])'],
      replies: ['.chat-content-item-assistant', '.segment-assistant'],
    },
    {
      id: 'qwen', label: 'Qwen', hosts: ['chat.qwen.ai'],
      composer: ['textarea.message-input-textarea', '#message-input-container textarea', '#dropzone-container textarea'],
      send: ['button.send-button', '.send-button'],
      stop: ['button.stop-button', '[class*="stop-button"]'],
      replies: ['.qwen-chat-message-assistant', '[id^="chat-response-message-"]'],
    },
    {
      id: 'zai', label: 'Z.ai', hosts: ['chat.z.ai'],
      composer: ['#chat-input', '#chat-container form textarea'],
      send: ['#send-message-button'],
      stop: ['form button:has(span.rounded-xs)', '#chat-container button:has(> span.rounded-xs)'],
      replies: ['[id^="message-"]:has(.chat-assistant)', '.chat-assistant', '#messages-container [id^="message-"]:not(.user-message):not(:has(.chat-user))'],
    },
    {
      id: 'meta', label: 'Meta AI', hosts: ['www.meta.ai', 'meta.ai'],
      // A <textarea> with the same test id stands in while the page loads. It doesn't send.
      composer: ['[data-testid="composer-input"][contenteditable="true"]', '[data-lexical-editor="true"][contenteditable="true"]'],
      send: ['[data-testid="composer-send-button"]'],
      stop: ['[data-testid="composer-stop-button"]', '[data-testid="assistant-message"][data-streaming-state="STREAMING"], [data-testid="assistant-message"][data-streaming-state="INIT"]'],
      replies: ['[data-testid="assistant-message"]', '[data-message-role="assistant"]'],
    },
    {
      id: 'poe', label: 'Poe', hosts: ['poe.com'],
      composer: ['[class*="GrowingTextArea"] textarea', 'textarea[class*="GrowingTextArea"]', '[class*="ChatMessageInput"] textarea', 'footer textarea'],
      send: ['[data-button-send="true"]', 'button[class*="ChatMessageSendButton"]'],
      stop: ['button[class*="ChatStopMessageButton"]', 'button[class*="StopMessage"]'],
      replies: ['[class*="ChatMessage_chatMessage"]', '[class*="ChatMessage_messageRow"]'],
      keep: (el) => !el.matches('[class*="rightSide"], [class*="humanMessage"]') && !el.querySelector('[class*="rightSide"], [class*="humanMessage"]') && !el.closest('[class*="rightSide"]'),
    },
    {
      id: 'huggingface', label: 'HuggingChat', hosts: ['huggingface.co'], path: /^\/chat(\/|\?|$)/,
      composer: ['form textarea[enterkeyhint]', 'form textarea[role="combobox"]', 'form textarea'],
      send: ['form button[type="submit"][name="submit"]'],
      stop: ['.stop-generating-btn'],
      replies: ['[data-message-role="assistant"]'],
    },
    {
      id: 'duck', label: 'Duck.ai', hosts: ['duck.ai', 'duckduckgo.com'],
      composer: ['textarea[name="user-prompt"]', '[data-testid="duckai-chat-input"] textarea'],
      send: ['[data-testid="duckai-chat-input"] button[type="submit"]'],
      stop: [],
      replies: ['[data-activeresponse="true"] > :nth-child(2)', 'section [id*="-assistant-message-"]'],
    },
  ].map(site);

  // --- any other chat page -------------------------------------------------

  const squash = (text) => text.replace(/\s+/g, '');

  function guess(host) {
    const sent = []; // the start of each text seen in the message box
    const composer = () => {
      let best = null;
      let score = 0;
      for (const el of every('textarea, [contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"][contenteditable]')) {
        if (!visible(el) || el.disabled || el.readOnly || el.closest('nav, aside, header, [aria-hidden="true"]') || el.parentElement?.closest('[contenteditable="true"]')) continue;
        const box = el.getBoundingClientRect();
        if (box.width < 120) continue;
        // Wide and low on the page: a search field is at the top, a comment box in the middle.
        const low = Math.min(1, Math.max(0.05, box.bottom / (innerHeight || 1)));
        const points = box.width * Math.min(300, Math.max(20, box.height)) ** 0.5 * low ** 2;
        if (points > score) [best, score] = [el, points];
      }
      if (best) {
        const text = squash(best.value ?? best.textContent).slice(0, 60);
        if (text.length > 1 && !sent.includes(text)) sent.push(text);
      }
      return best;
    };
    const KNOWN = ['[data-message-author-role="assistant"]', '[data-message-role="assistant"]', '[data-role="assistant"]', '[data-author="assistant"]', '[data-testid="assistant-message"]', '[data-testid="bot-message"]', '.assistant-message', '.message.assistant', '.chat-assistant'];

    // With nothing named, an answer is what comes after a message of ours.
    function following(box) {
      const found = [];
      const ours = (el) => { const text = squash(el.textContent); return sent.some((s) => text.includes(s)); };
      for (const s of sent) {
        const holders = every('body *').filter((el) => !box?.contains(el) && !el.contains(box) && !el.closest('nav, aside, script, style, form, title')
          && squash(el.textContent).includes(s) && ![...el.children].some((c) => squash(c.textContent).includes(s)));
        for (const holder of holders) {
          for (let el = holder, i = 0; i < 12 && el && el !== document.body && !el.contains(box); el = el.parentElement, i++) {
            const after = [];
            for (let next = el.nextElementSibling; next && !next.contains(box) && !ours(next); next = next.nextElementSibling) {
              if (next.matches('script, style, form, footer, button') || !visible(next)) continue;
              const copy = next.cloneNode(true);
              for (const x of every('button, [role="button"], svg', copy)) x.remove();
              if (copy.textContent.trim()) after.push(next);
            }
            if (after.length) { found.push(...after); break; }
          }
        }
      }
      return [...new Set(found)].sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
    }

    const name = host.replace(/^www\./, '').toLowerCase();
    const id = name.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'chat';
    const base = site({ id, label: name, hosts: [host], composer: [], send: [], stop: ['[data-testid*="stop"]', 'button[class*="stop" i]'], replies: [] });
    return Object.assign(base, {
      composer,
      sendButton() {
        const box = composer();
        if (!box) return null;
        for (let el = box.parentElement, i = 0; i < 8 && el && el !== document.body; el = el.parentElement, i++) {
          const buttons = every('button, [role="button"], input[type="submit"]', el).filter((b) => pressable(b) && !stops(b) && !OTHER.test(labels(b)));
          const send = buttons.find((b) => SEND.test(labels(b))) ?? buttons.find((b) => b.getAttribute('type') === 'submit');
          if (send) return send;
        }
        return null;
      },
      replies() {
        for (const selector of KNOWN) {
          const found = outermost(every(selector));
          if (found.length) return found;
        }
        return following(composer());
      },
    });
  }

  const guesses = new Map(); // a guess remembers what was sent
  globalThis.twinworkSites = sites;
  globalThis.twinworkSiteFor = (host) => {
    const name = String(host).toLowerCase().replace(/:\d+$/, '');
    const known = sites.find((s) => s.hosts.includes(name));
    if (known) return known;
    if (!guesses.has(name)) guesses.set(name, guess(name));
    return guesses.get(name);
  };
})();
