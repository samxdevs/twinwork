// One request to an AI service: our messages out, its answer back. Nearly
// every service speaks one of three formats, so there are three translators and
// the rest is shared. Answers are always streamed: a slow model can take
// minutes, and a connection that stays silent that long gets cut.
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';
import { provider as find } from './providers.js';
import { UserError } from './store.js';

const TRIES = 5;
const MAX_WAIT_MS = 120_000; // a service that asks for longer than this is telling us to come back later
const SILENCE_MS = 15 * 60_000; // a local model can need minutes to read a long prompt
const CLAUDE_MAX_TOKENS = 64_000; // required; the most that every current Claude model accepts
const RETRY = new Set([408, 429, 500, 502, 503, 504, 529]);

// These refuse a conversation in which an earlier answer has lost its reasoning.
const WANTS_REASONING = new Set(['deepseek', 'moonshot']);

// --- the formats -------------------------------------------------------------

/** Models sometimes write broken JSON. Say so instead of failing, so the AI can be told. */
function toolCall(id, name, json) {
  try {
    const args = json.trim() ? JSON.parse(json) ?? {} : {};
    if (typeof args === 'object' && !Array.isArray(args)) return { id, name, args };
  } catch {
    // answered below
  }
  return { id, name, args: null, error: json };
}

// Letters and digits, nine of them: the only form Mistral accepts.
const newId = () => randomUUID().replaceAll('-', '').slice(0, 9);

const openai = {
  path: '/chat/completions',
  headers: (key) => (key ? { authorization: `Bearer ${key}` } : {}),

  // As few parameters as possible: newer models refuse many of the older ones.
  body({ service, model, system, messages, tools }) {
    const out = system ? [{ role: 'system', content: system }] : [];
    for (const m of messages) {
      if (m.role === 'tool') out.push({ role: 'tool', tool_call_id: m.id, content: m.text });
      else if (m.role === 'user') out.push({ role: 'user', content: m.text });
      else {
        const calls = m.raw?.tool_calls ?? m.toolCalls?.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } }));
        out.push({
          role: 'assistant',
          content: m.text || (calls?.length ? null : ''),
          ...(WANTS_REASONING.has(service.id) ? { reasoning_content: ' ' } : {}),
          ...m.raw,
          ...(calls?.length ? { tool_calls: calls } : {}),
        });
      }
    }
    return {
      model,
      messages: out,
      stream: true,
      ...(tools?.length ? { tools: tools.map(({ name, description, parameters }) => ({ type: 'function', function: { name, description, parameters } })) } : {}),
    };
  },

  reader() {
    let text = '';
    let finish = null;
    let done = false;
    const parts = []; // Mistral sends its thinking as parts of the content
    const calls = [];
    const details = [];
    const raw = {};

    function part(p) {
      const last = parts.at(-1);
      if (p.type === 'text') text += p.text;
      if (last?.type !== p.type) parts.push(structuredClone(p));
      else if (p.type === 'text') last.text += p.text;
      else if (p.type === 'thinking') {
        for (const t of p.thinking ?? []) {
          const end = last.thinking.at(-1);
          if (end?.type === 'text' && t.type === 'text') end.text += t.text;
          else last.thinking.push({ ...t });
        }
      } else parts.push(structuredClone(p));
    }

    function detail(d) {
      const last = details.at(-1);
      const field = { 'reasoning.text': 'text', 'reasoning.summary': 'summary' }[d.type];
      if (!field || last?.type !== d.type || last.index !== d.index) return details.push({ ...d });
      const joined = (last[field] ?? '') + (d[field] ?? '');
      for (const [k, v] of Object.entries(d)) if (v != null) last[k] = v;
      last[field] = joined;
    }

    // Services disagree on how to tell calls apart: some leave out the index,
    // some the id, and some give every call index 0.
    function call(d) {
      const { name, arguments: a } = d.function ?? {};
      const args = typeof a === 'string' ? a : a ? JSON.stringify(a) : '';
      let c;
      if (d.index != null) c = calls.findLast((x) => x.index === d.index);
      else if (d.id) c = calls.find((x) => x.id === d.id);
      else if (!name) c = calls.at(-1);
      if (c && name && (d.id ? c.id && c.id !== d.id : args && c.args && toolCall('', '', c.args).args)) c = null;
      if (!c) calls.push((c = { index: d.index, id: '', name: '', args: '' }));
      c.id ||= d.id ?? '';
      c.name ||= name ?? '';
      c.args += args;
      // Gemini refuses the next request without the signature it puts here.
      if (d.extra_content) c.extra = d.extra_content;
    }

    return {
      add(chunk) {
        if (chunk === '[DONE]') return void (done = true);
        const choice = chunk.choices?.[0];
        if (!choice) return;
        const d = choice.delta ?? choice.message ?? {};
        if (typeof d.content === 'string' && d.content) part({ type: 'text', text: d.content });
        else if (Array.isArray(d.content)) d.content.forEach(part);
        for (const k of ['reasoning_content', 'reasoning']) if (typeof d[k] === 'string') raw[k] = (raw[k] ?? '') + d[k];
        d.reasoning_details?.forEach(detail);
        if (d.extra_content) raw.extra_content = d.extra_content;
        d.tool_calls?.forEach(call);
        finish = choice.finish_reason ?? finish;
      },
      complete: () => done || !!finish,
      result() {
        if (finish === 'content_filter' && !text && !calls.length) throw new UserError('The service\'s safety filter stopped this answer. Try asking in a different way.');
        // The same reasoning in a second form, which is more than anyone wants back.
        if (details.length) {
          raw.reasoning_details = details;
          delete raw.reasoning;
          delete raw.reasoning_content;
        }
        // Some local models think out loud in the answer itself.
        const said = text.replace(/^\s*<think>[\s\S]*?<\/think>\s*/, '');
        if (parts.some((p) => p.type !== 'text')) raw.content = parts;
        else if (said !== text) raw.content = text;

        const seen = new Set();
        const toolCalls = calls.map((c) => {
          const id = c.id && !seen.has(c.id) ? c.id : newId();
          seen.add(id);
          return toolCall(id, c.name, c.args);
        });
        if (calls.length) {
          raw.tool_calls = calls.map((c, i) => ({
            id: toolCalls[i].id,
            type: 'function',
            // Many services refuse a history with broken JSON in it.
            function: { name: c.name, arguments: toolCalls[i].args && c.args.trim() ? c.args : '{}' },
            ...(c.extra ? { extra_content: c.extra } : {}),
          }));
        }
        return { text: said, toolCalls, raw };
      },
    };
  },
};

const anthropic = {
  path: '/messages',
  headers: (key) => ({ 'x-api-key': key, 'anthropic-version': '2026-10-21' }),

  body({ model, system, messages, tools }) {
    const out = [];
    for (const m of messages) {
      const role = m.role === 'assistant' ? 'assistant' : 'user';
      let content;
      if (m.role === 'tool') content = [{ type: 'tool_result', tool_use_id: m.id, content: m.text }];
      else if (m.raw?.content?.length) content = m.raw.content;
      else {
        content = m.text ? [{ type: 'text', text: m.text }] : [];
        for (const c of m.toolCalls ?? []) content.push({ type: 'tool_use', id: c.id, name: c.name, input: c.args ?? {} });
      }
      // All results of one answer belong in one message, or Claude stops asking for several things at once.
      if (out.at(-1)?.role === role) out.at(-1).content.push(...content);
      else out.push({ role, content: [...content] });
    }
    const cache = { cache_control: { type: 'ephemeral' } };
    return {
      model,
      max_tokens: CLAUDE_MAX_TOKENS,
      stream: true,
      ...cache, // the conversation so far; moves along by itself
      ...(system ? { system: [{ type: 'text', text: system, ...cache }] } : {}),
      ...(tools?.length ? { tools: tools.map(({ name, description, parameters }) => ({ name, description, input_schema: parameters })) } : {}),
      messages: out,
    };
  },

  reader() {
    const blocks = [];
    const json = [];
    let stop = null;
    let done = false;
    return {
      add(e) {
        const b = blocks[e.index];
        if (e.type === 'content_block_start') {
          blocks[e.index] = { ...e.content_block };
          json[e.index] = '';
        } else if (e.type === 'content_block_delta') {
          const d = e.delta;
          if (d.type === 'text_delta') b.text += d.text;
          else if (d.type === 'thinking_delta') b.thinking += d.thinking;
          else if (d.type === 'signature_delta') b.signature = d.signature;
          else if (d.type === 'input_json_delta') json[e.index] += d.partial_json;
        } else if (e.type === 'message_delta') stop = e.delta.stop_reason ?? stop;
        else if (e.type === 'message_stop') done = true;
      },
      complete: () => done,
      result() {
        if (stop === 'refusal') throw new UserError('Claude\'s safety filter stopped this answer. Try asking in a different way, or choose another model.');
        if (stop === 'model_context_window_exceeded') throw tooLong();
        const toolCalls = [];
        blocks.forEach((b, i) => {
          if (b.type !== 'tool_use') return;
          const c = toolCall(b.id, b.name, json[i]);
          b.input = c.args ?? {};
          toolCalls.push(c);
        });
        // Empty text is something it sends but won't take back.
        const content = blocks.filter((b) => b && (b.type !== 'text' || b.text));
        return { text: content.filter((b) => b.type === 'text').map((b) => b.text).join(''), toolCalls, raw: { content } };
      },
    };
  },
};

// OpenAI's own newer format. Its best models only take tools this way.
const responses = {
  path: '/responses',
  headers: openai.headers,

  body({ model, system, messages, tools }) {
    const input = system ? [{ role: 'system', content: system }] : [];
    for (const m of messages) {
      if (m.role === 'tool') input.push({ type: 'function_call_output', call_id: m.id, output: m.text });
      else if (m.role === 'user') input.push({ role: 'user', content: m.text });
      else if (m.raw?.output?.length) input.push(...m.raw.output);
      else {
        if (m.text) input.push({ role: 'assistant', content: m.text });
        for (const c of m.toolCalls ?? []) input.push({ type: 'function_call', call_id: c.id, name: c.name, arguments: JSON.stringify(c.args ?? {}) });
      }
    }
    return {
      model,
      input,
      stream: true,
      // Nothing stays on their side, so the reasoning comes to us, encrypted, and goes back with the next request.
      store: false,
      include: ['reasoning.encrypted_content'],
      // Left out, strict would turn every optional argument into a required one.
      ...(tools?.length ? { tools: tools.map(({ name, description, parameters }) => ({ type: 'function', name, description, parameters, strict: false })) } : {}),
    };
  },

  reader() {
    let items = [];
    let end = null;
    return {
      add(e) {
        if (e.type === 'response.output_item.added' || e.type === 'response.output_item.done') items[e.output_index] = { ...e.item };
        else if (e.type === 'response.function_call_arguments.delta') items[e.output_index].arguments += e.delta;
        else if (e.type === 'response.completed' || e.type === 'response.incomplete') end = e.response;
      },
      complete: () => !!end,
      result() {
        items = items.filter(Boolean);
        if (!items.length) items = end.output ?? [];
        const text = items
          .filter((i) => i.type === 'message')
          .map((i) => i.content.map((c) => c.text ?? c.refusal ?? '').join(''))
          .filter(Boolean)
          .join('\n\n');
        const toolCalls = [];
        const output = items.map((i) => {
          if (i.type !== 'function_call') return i;
          const c = toolCall(i.call_id, i.name, i.arguments ?? '');
          toolCalls.push(c);
          return c.args && i.arguments.trim() ? i : { ...i, arguments: '{}' };
        }).filter((i) => i.type !== 'reasoning' || i.encrypted_content);
        if (end.incomplete_details?.reason === 'content_filter' && !text && !toolCalls.length) throw new UserError('The service\'s safety filter stopped this answer. Try asking in a different way.');
        // Reasoning that led to nothing isn't accepted back.
        while (output.at(-1)?.type === 'reasoning') output.pop();
        return { text, toolCalls, raw: { output } };
      },
    };
  },
};

const WIRES = { openai, anthropic, responses };

/**
 * Takes the reasoning out of earlier answers when a service won't have it back.
 * Claude's, for one, is only valid in the exact conversation it came from,
 * so it has to go once older messages have been shortened. This changes the
 * messages themselves, or every later request would be refused first too.
 */
function forgetThinking(messages) {
  for (const { raw } of messages) {
    if (!raw) continue;
    if (Array.isArray(raw.content)) raw.content = raw.content.filter((b) => !/thinking/.test(b.type));
    // An item that still has its id is refused when the reasoning before it is missing.
    if (raw.output) raw.output = raw.output.filter((i) => i.type !== 'reasoning').map(({ id, ...i }) => i);
    delete raw.reasoning_details;
  }
}

// --- problems ------------------------------------------------------------------

const problem = (message, more) => Object.assign(new UserError(message), more);
const tooLong = () => problem('This conversation is too long for the model. Start a new one, or choose a model that can take in more.', { code: 'too_long' });

/** Every service has its own way to say what is wrong. Finds the words. */
function words(body) {
  let b = body;
  try {
    b = JSON.parse(body);
  } catch {
    return { text: /^\s*</.test(body) ? '' : body.trim() }; // a web page helps nobody
  }
  if (Array.isArray(b)) b = b[0];
  const e = b?.error ?? b?.base_resp ?? b ?? {};
  if (typeof e === 'string') return { text: e, code: b.code };
  const text = [e.message ?? e.status_msg ?? e.detail ?? '', e.metadata?.raw ?? ''].map((t) => (typeof t === 'string' ? t : JSON.stringify(t))).filter(Boolean).join(' ');
  return { text, code: [e.code, e.type, e.details?.error_code, e.status_code].filter((c) => c != null).join(' ') };
}

/** Turns a refusal into something the person can act on. */
function refusal({ service, model, key }, status, body, after) {
  const { label } = service;
  const { text, code = '' } = words(body);
  const all = `${code} ${text}`;
  const shown = (key ? text.replaceAll(key, '[key]') : text).replace(/\s+/g, ' ').slice(0, 300);
  const said = shown ? ` It said: ${shown}` : '';

  if (/v1\/responses|responses api/i.test(text)) return problem(`${label} doesn't let ${model} use tools the way twinwork asks for them. Choose another model, for example an older one.${said}`);
  if (/(not|n't) support (the )?(tool|function)|support tool use|tools? (is|are) not supported/i.test(text)) return problem(`${model} can't use tools, so it can't work on a project. Choose another model.`);
  if (status === 400 && (/(thinking|reasoning)[\s\S]*signature|signature[\s\S]*(thinking|reasoning)/i.test(text) || /encrypted.?(content|reasoning)|required (following|'?reasoning'?) item/i.test(all))) return problem(`${label} refused the request.${said}`, { code: 'thinking' });
  if (/insufficient.?(quota|balance|funds|credit)|credit balance|exceeded_current_quota|enforced_spend_limit|spending limit|(out of|all available) credits/i.test(all) || status === 402) {
    return problem(`Your ${label} account has no credit left, or has reached its spending limit. Add credit${service.keyUrl ? ` at ${new URL(service.keyUrl).host}` : ''}, then try again.`);
  }
  // No quote here: some services repeat part of the key.
  if (status === 401 || /(invalid|incorrect|wrong|expired|not valid).{0,20}api.?key|api.?key.{0,20}(invalid|incorrect|wrong|expired|not valid)|not authenticated/i.test(all)) {
    return problem(`${label} didn't accept the API key. Check that you copied all of it${service.keyUrl ? `, or make a new one at ${service.keyUrl}` : ''}.`);
  }
  // A limit per minute that this one request is already over: only a shorter one gets through.
  if (status === 429 && /request too large/i.test(text)) return tooLong();
  if (status === 413 || (status !== 429 && /context.?(length|window|size)|(prompt|input|request|message).{0,40}(too (long|large)|exceeds?)|maximum (prompt|context|input)|too many (input |prompt )?tokens|reduce the length/i.test(all))) return tooLong();
  if (/model/i.test(all) && (status === 404 || /not.?(found|exist)|does ?n.t exist|unknown|invalid.?model|no such/i.test(all))) {
    return problem(`${label} has no model called "${model}", or your account can't use it. Choose another one.`);
  }
  if (status === 404) return problem(`Nothing answers at ${service.baseUrl}. Check the address.`);
  if (RETRY.has(status)) {
    const why = status === 429 ? `${label} says you are sending too much right now. Wait a while, or use another model.` : `${label} is having problems right now. Try again in a few minutes.`;
    return problem(`${why}${said}`, { retry: true, after });
  }
  return problem(`${label} refused the request (${status}).${said || ' It gave no reason.'}`);
}

function unreachable({ service }, e) {
  const { hostname } = new URL(service.baseUrl);
  const here = service.local || /^(localhost|127\.|\[::1\])/.test(hostname);
  if (here && e.code === 'ECONNREFUSED') {
    return problem(service.local ? `Can't connect to ${service.label}. Is ${service.label} running? Its server has to be on, at ${service.baseUrl}.` : `Can't connect to ${service.baseUrl}. Is the program running?`);
  }
  if (e.code === 'cut') return problem(`The connection to ${service.label} keeps breaking off in the middle of an answer. Try again in a few minutes.`, { retry: true });
  return problem(`Can't connect to ${service.label}. Check your internet connection${service.id === 'custom' ? ` and the address ${service.baseUrl}` : ''}. (${e.code ?? 'no answer'})`, { retry: true });
}

// --- the request -------------------------------------------------------------

function isAddress(url) {
  try {
    return !!new URL(url);
  } catch {
    return false;
  }
}

function connect({ provider: id, model, key, baseUrl }) {
  const known = find(id);
  if (!known) throw new UserError(`There is no service called "${id}".`);
  const url = String(baseUrl || known.baseUrl || '').trim().replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
  if (!url) throw new UserError('Enter the address of the service, for example https://example.com/v1.');
  if (!/^https?:\/\/[^/]/i.test(url) || !isAddress(url)) throw new UserError(`"${url}" isn't a web address. It should look like https://example.com/v1.`);
  const clean = String(key ?? '').trim();
  if (/[^\x21-\x7e]/.test(clean)) throw new UserError('That API key has characters in it that no key has. Copy it again.');
  return { service: { ...known, baseUrl: url }, wire: WIRES[known.wire], model, key: clean };
}

// Not fetch: it gives up after five silent minutes, and that can't be changed without a dependency.
const request = (url, { body, headers, signal }) =>
  new Promise((resolve, reject) => {
    const req = (url.startsWith('https:') ? https : http).request(url, {
      method: body ? 'POST' : 'GET',
      headers: { accept: body ? 'text/event-stream' : 'application/json', 'user-agent': 'twinwork', ...headers, ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}) },
      timeout: SILENCE_MS,
      signal,
    }, resolve);
    req.on('timeout', () => req.destroy(Object.assign(new Error('silent'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    req.end(body);
  });

async function readAll(res) {
  const chunks = [];
  for await (const c of res) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

/** Lines of text, whole ones, however the bytes were cut up on the way. */
async function* lines(res, activity) {
  const decoder = new TextDecoder();
  let rest = '';
  for await (const bytes of res) {
    activity?.();
    const all = (rest + decoder.decode(bytes, { stream: true })).split('\n');
    rest = all.pop();
    yield* all;
  }
  if (rest) yield rest;
}

function waitTime(header) {
  if (!header) return undefined;
  const ms = /^[\d.]+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(ms) ? Math.max(ms, 0) : undefined;
}

/** Sends one request and hands the open answer to read(). Everything that can go wrong comes out as a UserError. */
async function send(to, path, { body, signal }, read) {
  try {
    const res = await request(`${to.service.baseUrl}${path}`, { body, headers: to.wire.headers(to.key), signal });
    if (res.statusCode >= 200 && res.statusCode < 300) return await read(res);
    throw refusal(to, res.statusCode, await readAll(res), waitTime(res.headers['retry-after']));
  } catch (e) {
    signal?.throwIfAborted();
    if (e instanceof UserError) throw e;
    if (e instanceof SyntaxError) throw unreachable(to, { code: 'cut' });
    if (!e.code) throw e; // our own mistake, not the connection's
    throw unreachable(to, e);
  }
}

async function withRetries(tries, signal, attempt) {
  for (let n = 1; ; n++) {
    signal?.throwIfAborted();
    try {
      return await attempt();
    } catch (e) {
      const wait = e.after ?? 1000 * 2 ** (n - 1) * (0.75 + Math.random() / 2);
      if (!e.retry || n >= tries || wait > MAX_WAIT_MS) throw e;
      await sleep(wait, undefined, { signal }).catch(() => {}); // the check above reports a stop
    }
  }
}

// What the names of errors inside a stream would have been as a status.
const STATUS = { overloaded_error: 529, rate_limit_error: 429, invalid_request_error: 400, authentication_error: 401, permission_error: 403, not_found_error: 404, rate_limit_exceeded: 429, invalid_prompt: 400, invalid_encrypted_content: 400, request_too_large: 413, billing_error: 402 };

async function readAnswer(to, res, activity) {
  const reader = to.wire.reader();
  let other = '';
  let started = false;
  for await (const line of lines(res, activity)) {
    if (!line.startsWith('data:')) {
      if (!started && other.length < 10_000) other += `${line}\n`;
      continue;
    }
    started = true;
    const data = line.slice(5).trim();
    if (!data) continue;
    const event = data === '[DONE]' ? data : JSON.parse(data);
    const error = event.error ?? (event.type === 'error' ? event : event.type === 'response.failed' ? event.response.error ?? {} : null);
    if (error) {
      const code = Number(error.code);
      throw refusal(to, code >= 400 && code < 600 ? code : STATUS[error.code] ?? STATUS[error.type] ?? 500, JSON.stringify({ error }));
    }
    if (event !== '[DONE]' || to.wire === openai) reader.add(event);
  }
  // Some services report a problem as if it were a success.
  if (!started && other.trim().startsWith('{')) throw refusal(to, 400, other);
  if (!reader.complete()) throw unreachable(to, { code: 'cut' });
  return reader.result();
}

export async function chat({ provider, model, key, baseUrl, system, messages, tools, signal, activity }) {
  const to = connect({ provider, model, key, baseUrl });
  const { service } = to;
  if (!to.key && service.keyUrl) throw new UserError(`${service.label} needs an API key. Get one at ${service.keyUrl}.`);

  for (let again = false; ; again = true) {
    const body = JSON.stringify(to.wire.body({ service, model, system, messages, tools }));
    try {
      return await withRetries(TRIES, signal, () => send(to, to.wire.path, { body, signal }, (res) => readAnswer(to, res, activity)));
    } catch (e) {
      // The one refusal we can do something about ourselves.
      if (again || e.code !== 'thinking') throw e;
      forgetThinking(messages);
    }
  }
}

// --- models --------------------------------------------------------------------

const NOT_CHAT = /embed|rerank|whisper|transcri|speech|\btts\b|audio|voice|realtime|\blive\b|image|imagen|dall-e|\bveo\b|sora|video|lyria|moderation|guard|safety|\bocr\b|retriever|reward|\bparse\b|deplot|babbage|davinci|turbo-instruct|deep-research|search-preview|:batch$/i;

function canWork(m) {
  if (NOT_CHAT.test(m.id)) return false;
  if (m.type && !['chat', 'language', 'model', 'base', 'llm'].includes(m.type)) return false; // Together
  if (m.supports_chat === false || m.supports_tools === false) return false; // Fireworks, NVIDIA
  if (m.capabilities?.completion_chat === false || m.capabilities?.function_calling === false) return false; // Mistral
  if (m.supported_parameters && !m.supported_parameters.includes('tools')) return false; // OpenRouter
  if (m.providers?.length && !m.providers.some((p) => p.supports_tools !== false)) return false; // Hugging Face
  return true;
}

/** Newest first, where the service says how old they are. */
export async function listModels({ provider, key, baseUrl, signal }) {
  const to = connect({ provider, model: '', key, baseUrl });
  const path = to.wire === anthropic ? '/models?limit=1000' : '/models';
  const text = await withRetries(2, signal, () => send(to, path, { signal }, readAll));
  let list;
  try {
    const answer = JSON.parse(text);
    list = Array.isArray(answer) ? answer : answer.data;
  } catch {
    // answered below
  }
  if (!Array.isArray(list)) throw new UserError(`${to.service.label} didn't send a list of models. Check the address, or type the model's name yourself.`);

  const models = list.filter((m) => typeof m?.id === 'string' && canWork(m));
  models.sort((a, b) => (b.created ?? 0) - (a.created ?? 0));
  return [...new Set(models.map((m) => m.id.replace(/^models\//, '')))];
}
