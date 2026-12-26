import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { chat, listModels } from '../src/chat.js';
import { PROVIDERS, provider } from '../src/providers.js';
import { UserError } from '../src/store.js';

const KEY = 'sk-test-0123456789abcdef';
let server;
let base;
let script = []; // what the service answers, in order
let seen = []; // what it was asked

before(async () => {
  server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    seen.push({ url: req.url, headers: req.headers, body: body ? JSON.parse(body) : null });
    const a = script.shift() ?? { status: 500, body: 'nothing scripted' };
    if (a.hang) return;
    res.writeHead(a.status ?? 200, { 'content-type': a.sse ? 'text/event-stream' : 'application/json', ...a.headers });
    if (!a.sse) return res.end(typeof a.body === 'string' ? a.body : JSON.stringify(a.body));
    const bytes = Buffer.from(a.sse);
    const step = a.step ?? bytes.length;
    for (let i = 0; i < bytes.length; i += step) {
      res.write(bytes.subarray(i, i + step));
      if (step < bytes.length) await new Promise(setImmediate);
    }
    if (a.drop) return setTimeout(() => res.destroy(), 20);
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/v1`;
});
after(() => {
  server.closeAllConnections?.();
  server.close();
});

const tools = [{ name: 'read_file', description: 'Read', parameters: { type: 'object', properties: { path: { type: 'string' } } } }];
const hi = [{ role: 'user', text: 'hi' }];

function ask(id, answers, messages = hi, more = {}) {
  script = [answers].flat();
  seen = [];
  return chat({ provider: id, model: 'm', key: KEY, baseUrl: base, system: 'Be good.', messages, tools, ...more });
}

const delta = (d, finish = null) => ({ choices: [{ index: 0, delta: d, finish_reason: finish }] });
const oai = (...chunks) => ({ sse: `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')}data: [DONE]\n\n` });
const claude = (...events) => ({ sse: events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('') });
const call = (index, id, name, args, more) => ({ ...(index == null ? {} : { index }), ...(id ? { id, type: 'function' } : {}), function: { ...(name ? { name } : {}), arguments: args }, ...more });
const fine = oai(delta({ role: 'assistant', content: 'ok' }), delta({}, 'stop'));
const next = (answer) => [...hi, { role: 'assistant', ...answer }, ...answer.toolCalls.map((c) => ({ role: 'tool', id: c.id, name: c.name, text: `result of ${c.id}` }))];

const block = (index, content_block, ...deltas) => [
  { type: 'content_block_start', index, content_block },
  ...deltas.map((d) => ({ type: 'content_block_delta', index, delta: d })),
  { type: 'content_block_stop', index },
];
const claudeAnswer = (blocks, stop_reason = 'end_turn') => claude(
  { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 1, output_tokens: 1 } } },
  { type: 'ping' },
  ...blocks,
  { type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 9 } },
  { type: 'message_stop' },
);

test('the list of services is complete and custom comes last', () => {
  assert.equal(PROVIDERS.at(-1).id, 'custom');
  assert.equal(new Set(PROVIDERS.map((p) => p.id)).size, PROVIDERS.length);
  for (const p of PROVIDERS.slice(0, -1)) {
    assert.match(p.baseUrl, p.local ? /^http:\/\/127\.0\.0\.1:\d+\/v1$/ : /^https:\/\/.*[^/]$/);
    if (!p.local) assert.ok(p.keyUrl.startsWith('https://') && p.envKey);
  }
  assert.equal(provider('nope'), undefined);
});

test('openai: request, text and split-up tool calls, however the bytes arrive', async () => {
  const answer = oai(
    delta({ role: 'assistant', content: 'Grüße 👋' }),
    delta({ content: ' done' }),
    delta({ tool_calls: [call(0, 'call_a', 'read_file', '')] }),
    delta({ tool_calls: [call(0, null, null, '{"path":"ü')] }),
    delta({ tool_calls: [call(0, null, null, '.js"}')] }),
    delta({ tool_calls: [call(1, 'call_b', 'read_file', '{}')] }),
    delta({}, 'tool_calls'),
    { choices: [], usage: { total_tokens: 3 } },
  );
  for (const step of [1, 7, undefined]) {
    const r = await ask('custom', { ...answer, step });
    assert.equal(r.text, 'Grüße 👋 done');
    assert.deepEqual(r.toolCalls, [
      { id: 'call_a', name: 'read_file', args: { path: 'ü.js' } },
      { id: 'call_b', name: 'read_file', args: {} },
    ]);
  }
  const { url, headers, body } = seen[0];
  assert.equal(url, '/v1/chat/completions');
  assert.equal(headers.authorization, `Bearer ${KEY}`);
  assert.deepEqual(Object.keys(body).sort(), ['messages', 'model', 'stream', 'tools']);
  assert.deepEqual(body.messages, [{ role: 'system', content: 'Be good.' }, { role: 'user', content: 'hi' }]);
  assert.deepEqual(body.tools[0], { type: 'function', function: tools[0] });
});

test('openai: windows line ends, comments and no [DONE]', async () => {
  const sse = `: OPENROUTER PROCESSING\r\n\r\ndata: ${JSON.stringify(delta({ content: 'yes' }))}\r\n\r\ndata:${JSON.stringify(delta({}, 'stop'))}`;
  assert.equal((await ask('custom', { sse, step: 5 })).text, 'yes');
});

test('openai: calls without an index, without an id, or all with index 0', async () => {
  const names = async (...chunks) => {
    const r = await ask('custom', oai(...chunks.map((c) => delta({ tool_calls: [c].flat() })), delta({}, 'tool_calls')));
    assert.equal(new Set(r.toolCalls.map((c) => c.id)).size, r.toolCalls.length);
    assert.ok(r.toolCalls.every((c) => c.id));
    assert.deepEqual(r.raw.tool_calls.map((c) => c.id), r.toolCalls.map((c) => c.id));
    return r.toolCalls.map((c) => `${c.name} ${JSON.stringify(c.args)}`);
  };
  const two = ['a {"x":1}', 'b {"y":2}'];
  assert.deepEqual(await names([call(null, null, 'a', '{"x":1}'), call(null, null, 'b', '{"y":2}')]), two);
  assert.deepEqual(await names(call(null, 'i', 'a', '{"x"'), call(null, null, null, ':1}'), call(null, 'j', 'b', '{"y":2}')), two);
  assert.deepEqual(await names(call(0, 'i', 'a', '{"x":1}'), call(0, 'j', 'b', '{"y":2}')), two);
  assert.deepEqual(await names(call(0, null, 'a', '{"x":1}'), call(0, null, 'b', '{"y":2}')), two);
  assert.deepEqual(await names(call(0, 'same', 'a', '{"x":1}'), call(1, 'same', 'b', '{"y":2}')), two);
  assert.deepEqual(await names(call(0, 'i', 'a', '{"x"'), call(0, 'i', 'a', ':1}')), two.slice(0, 1));
  assert.deepEqual(await names(call(0, 'i', 'a', { x: 1 })), two.slice(0, 1));
});

test('openai: broken arguments are reported and not sent back', async () => {
  const r = await ask('custom', oai(delta({ tool_calls: [call(0, 'c1', 'read_file', '{"path": "a')] }), delta({}, 'length')));
  assert.deepEqual(r.toolCalls, [{ id: 'c1', name: 'read_file', args: null, error: '{"path": "a' }]);
  await ask('custom', fine, next(r));
  assert.equal(seen[0].body.messages[2].tool_calls[0].function.arguments, '{}');
  assert.equal(seen[0].body.messages[3].tool_call_id, 'c1');
});

test('gemini: signatures go back on the call they came with', async () => {
  const extra_content = { google: { thought_signature: 'SIG==' } };
  const r = await ask('gemini', oai(delta({ tool_calls: [call(0, 'f1', 'read_file', '{}', { extra_content }), call(1, 'f2', 'read_file', '{}')] }), delta({}, 'tool_calls')));
  await ask('gemini', fine, next(r));
  const [a, b] = seen[0].body.messages[2].tool_calls;
  assert.deepEqual(a.extra_content, extra_content);
  assert.equal('extra_content' in b, false);
});

test('reasoning goes back the way it came', async () => {
  const back = async (id, ...chunks) => {
    const r = await ask(id, oai(...chunks.map((c) => delta(c)), delta({ content: 'A' }), delta({}, 'stop')));
    assert.equal(r.text, 'A');
    await ask(id, fine, [...next(r), { role: 'user', text: 'more' }]);
    return seen[0].body.messages[2];
  };
  assert.deepEqual(await back('deepseek', { reasoning_content: 'I ' }, { reasoning_content: 'think' }), { role: 'assistant', content: 'A', reasoning_content: 'I think' });

  const d = (more) => ({ type: 'reasoning.text', index: 0, format: 'anthropic-claude-v1', ...more });
  assert.deepEqual(
    await back('openrouter', { reasoning: 'I ', reasoning_details: [d({ text: 'I ' })] }, { reasoning: 'think', reasoning_details: [d({ text: 'think' })] }, { reasoning_details: [d({ text: '', signature: 'S' })] }, { reasoning_details: [{ type: 'reasoning.encrypted', data: 'X', index: 1 }] }),
    { role: 'assistant', content: 'A', reasoning_details: [d({ text: 'I think', signature: 'S' }), { type: 'reasoning.encrypted', data: 'X', index: 1 }] },
  );

  const think = (text) => ({ type: 'thinking', thinking: [{ type: 'text', text }] });
  assert.deepEqual(await back('mistral', { content: [think('I ')] }, { content: [think('think')] }), { role: 'assistant', content: [think('I think'), { type: 'text', text: 'A' }] });
  assert.equal((await back('lmstudio', { content: '<think>hm' }, { content: '</think>\n' })).content, '<think>hm</think>\nA');

  // Something the AI never said itself still needs the field.
  await ask('deepseek', fine, [...hi, { role: 'assistant', text: '(stopped)', toolCalls: [] }, ...hi]);
  assert.ok(seen[0].body.messages[2].reasoning_content);
});

const events = (...list) => ({ sse: list.map((e, i) => `event: ${e.type}\ndata: ${JSON.stringify({ sequence_number: i, ...e })}\n\n`).join('') });
const item = (output_index, done, added = { ...done, content: [], arguments: '' }) => [
  { type: 'response.output_item.added', output_index, item: added },
  { type: 'response.output_item.done', output_index, item: done },
];
const said = (text, phase) => ({ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', phase, content: [{ type: 'output_text', text, annotations: [] }] });
const completed = { type: 'response.completed', response: { id: 'resp_1', status: 'completed', error: null, output: [] } };
const rs = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'ENC' };
const fc = (id, args) => ({ type: 'function_call', id: `fc_${id}`, call_id: id, name: 'read_file', arguments: args, status: 'completed' });

test('responses: request, calls and what goes back', async () => {
  const text = said('Löoking', 'commentary');
  const a = fc('c1', '{"path":"ü"}');
  const answer = events(
    { type: 'response.created', response: { id: 'resp_1', status: 'in_progress', output: [] } },
    ...item(0, rs, { ...rs, encrypted_content: '' }),
    { type: 'response.output_item.added', output_index: 1, item: { ...text, content: [] } },
    { type: 'response.output_text.delta', output_index: 1, content_index: 0, item_id: 'msg_1', delta: 'Löo' },
    { type: 'response.output_item.done', output_index: 1, item: text },
    { type: 'response.output_item.added', output_index: 2, item: { ...a, arguments: '' } },
    { type: 'response.function_call_arguments.delta', output_index: 2, item_id: 'fc_c1', delta: '{"path"' },
    { type: 'response.output_item.done', output_index: 2, item: a },
    { type: 'response.output_item.added', output_index: 3, item: fc('c2', '') },
    { type: 'response.function_call_arguments.delta', output_index: 3, item_id: 'fc_c2', delta: '{"pa' },
    { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } },
  );
  for (const id of ['openai', 'xai']) {
    const r = await ask(id, { ...answer, step: 5 });
    assert.equal(r.text, 'Löoking');
    assert.deepEqual(r.toolCalls, [{ id: 'c1', name: 'read_file', args: { path: 'ü' } }, { id: 'c2', name: 'read_file', args: null, error: '{"pa' }]);
    const { url, headers, body } = seen[0];
    assert.equal(url, '/v1/responses');
    assert.equal(headers.authorization, `Bearer ${KEY}`);
    assert.equal(body.store, false);
    assert.deepEqual(body.include, ['reasoning.encrypted_content']);
    assert.deepEqual(body.tools, [{ type: 'function', ...tools[0], strict: false }]);

    await ask(id, events(...item(0, said('ok')), completed), next(r));
    assert.deepEqual(seen[0].body.input, [
      { role: 'system', content: 'Be good.' }, { role: 'user', content: 'hi' },
      rs, text, a, fc('c2', '{}'),
      { type: 'function_call_output', call_id: 'c1', output: 'result of c1' },
      { type: 'function_call_output', call_id: 'c2', output: 'result of c2' },
    ]);
  }
});

test('responses: history without raw, and reasoning that is refused', async () => {
  const ok = events(...item(0, said('ok')), completed);
  const plain = [...hi, { role: 'assistant', text: 'A', toolCalls: [{ id: 'c', name: 'read_file', args: {} }] }, { role: 'tool', id: 'c', name: 'read_file', text: 'R' }];
  await ask('openai', ok, plain);
  assert.deepEqual(seen[0].body.input.slice(2, 4), [{ role: 'assistant', content: 'A' }, { type: 'function_call', call_id: 'c', name: 'read_file', arguments: '{}' }]);

  const no = { status: 400, body: { error: { message: 'The encrypted content could not be verified.', type: 'invalid_request_error', code: 'invalid_encrypted_content' } } };
  const history = [...hi, { role: 'assistant', text: '', toolCalls: [{ id: 'c1', name: 'read_file', args: {} }], raw: { output: [rs, fc('c1', '{}')] } }, { role: 'tool', id: 'c1', name: 'read_file', text: 'R' }];
  assert.equal((await ask('openai', [no, ok], history)).text, 'ok');
  const { id, ...rest } = fc('c1', '{}');
  assert.deepEqual(seen[1].body.input[2], rest);
  await ask('openai', ok, history);
  assert.equal(seen.length, 1);
});

test('responses: failures in the stream, and reasoning that led nowhere', async () => {
  const ok = events(...item(0, said('ok')), completed);
  const failed = (code, message) => events({ type: 'response.failed', response: { status: 'failed', error: { code, message } } });
  assert.equal((await ask('openai', [failed('server_error', 'Oops'), ok])).text, 'ok');
  await assert.rejects(ask('openai', failed('context_length_exceeded', 'Your input exceeds the context window of this model.')), { code: 'too_long' });
  await assert.rejects(ask('openai', events({ type: 'error', code: 'insufficient_quota', message: 'You exceeded your current quota.', param: null })), /no credit left/);
  await assert.rejects(ask('openai', events({ type: 'response.incomplete', response: { incomplete_details: { reason: 'content_filter' } } })), /safety filter/);
  assert.equal((await ask('openai', [events(...item(0, said('hal'))), ok])).text, 'ok', 'a stream without an end is tried again');
  assert.deepEqual((await ask('openai', events(...item(0, rs), completed))).raw, { output: [] });
  assert.equal((await ask('openai', events({ ...completed, response: { output: [said('all at once')] } }))).text, 'all at once');
  await assert.rejects(ask('custom', { status: 400, body: { error: { message: 'This model is only supported in v1/responses.' } } }), /Choose another model/);
});

test('claude: request, thinking, several calls and what goes back', async () => {
  const thinking = { type: 'thinking', thinking: '', signature: '' };
  const r = await ask('anthropic', {
    ...claudeAnswer([
      ...block(0, thinking, { type: 'thinking_delta', thinking: 'hm' }, { type: 'signature_delta', signature: 'SIG' }),
      ...block(1, { type: 'text', text: '' }, { type: 'text_delta', text: 'Let me ' }, { type: 'text_delta', text: 'löök' }),
      ...block(2, { type: 'tool_use', id: 't1', name: 'read_file', input: {} }, { type: 'input_json_delta', partial_json: '' }, { type: 'input_json_delta', partial_json: '{"path":' }, { type: 'input_json_delta', partial_json: '"a"}' }),
      ...block(3, { type: 'tool_use', id: 't2', name: 'team_status', input: {} }),
      ...block(4, { type: 'tool_use', id: 't3', name: 'read_file', input: {} }, { type: 'input_json_delta', partial_json: '{"pa' }),
    ], 'tool_use'),
    step: 3,
  });
  assert.equal(r.text, 'Let me löök');
  assert.deepEqual(r.toolCalls, [
    { id: 't1', name: 'read_file', args: { path: 'a' } },
    { id: 't2', name: 'team_status', args: {} },
    { id: 't3', name: 'read_file', args: null, error: '{"pa' },
  ]);
  const { url, headers, body } = seen[0];
  assert.equal(url, '/v1/messages');
  assert.equal(headers['x-api-key'], KEY);
  assert.equal(headers['anthropic-version'], '2026-10-21');
  assert.equal(headers.authorization, undefined);
  assert.equal('temperature' in body, false);
  assert.ok(body.max_tokens > 0 && body.cache_control && body.system[0].cache_control);
  assert.deepEqual(body.tools[0].input_schema, tools[0].parameters);

  await ask('anthropic', claudeAnswer(block(0, { type: 'text', text: '' }, { type: 'text_delta', text: 'ok' })), [...next(r), { role: 'user', text: 'and?' }]);
  const m = seen[0].body.messages;
  assert.deepEqual(m.map((x) => x.role), ['user', 'assistant', 'user']);
  assert.deepEqual(m[1].content[0], { type: 'thinking', thinking: 'hm', signature: 'SIG' });
  assert.deepEqual(m[1].content.at(-1).input, {});
  assert.deepEqual(m[2].content.map((b) => b.tool_use_id ?? b.text), ['t1', 't2', 't3', 'and?']);
});

test('claude: thinking that no longer fits a shortened conversation is dropped once', async () => {
  const history = [...hi, { role: 'assistant', text: 'A', toolCalls: [], raw: { content: [{ type: 'thinking', thinking: '', signature: 'S' }, { type: 'text', text: 'A' }] } }, ...hi];
  const no = { status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation.' } } };
  const ok = claudeAnswer(block(0, { type: 'text', text: 'ok' }));
  assert.equal((await ask('anthropic', [no, ok], history)).text, 'ok');
  assert.deepEqual(seen[1].body.messages[1].content, [{ type: 'text', text: 'A' }]);
  await ask('anthropic', ok, history);
  assert.equal(seen.length, 1);
  await assert.rejects(ask('anthropic', [no, no], history), UserError);
});

test('claude: refusals and errors in the middle of a stream', async () => {
  await assert.rejects(ask('anthropic', claudeAnswer([], 'refusal')), /safety filter/);
  await assert.rejects(ask('anthropic', claudeAnswer([], 'model_context_window_exceeded')), { code: 'too_long' });
  const busy = claude({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } });
  assert.equal((await ask('anthropic', [busy, claudeAnswer(block(0, { type: 'text', text: 'ok' }))])).text, 'ok');
});

test('problems say what to do and never show the key', async () => {
  const cases = [
    [401, { error: { message: `Incorrect API key provided: ${KEY}` } }, /didn't accept the API key/],
    [400, [{ error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } }], /didn't accept the API key/],
    [403, { detail: 'Not authenticated' }, /didn't accept the API key/],
    [429, { error: { message: 'You exceeded your current quota', code: 'insufficient_quota' } }, /no credit left/],
    [402, { error: { message: 'Insufficient Balance' } }, /no credit left/],
    [400, { error: { message: 'Your credit balance is too low to access the Anthropic API.' } }, /no credit left/],
    [404, { error: { message: 'The model `m` does not exist', code: 'model_not_found' } }, /no model called "m"/],
    [400, { error: { message: 'Model Not Exist' } }, /no model called "m"/],
    [404, '<html>404</html>', /Check the address/],
    [400, { error: { message: 'registry.ollama.ai/library/gemma:latest does not support tools' } }, /can't use tools/],
    [404, { error: { message: 'No endpoints found that support tool use.' } }, /can't use tools/],
    [200, { base_resp: { status_code: 1008, status_msg: 'insufficient balance' } }, /no credit left/],
    [422, { error: `odd ${KEY}` }, /\(422\).*odd \[key\]/],
  ];
  for (const [status, body, expected] of cases) {
    await assert.rejects(ask('groq', { status, body }), (e) => {
      assert.ok(e instanceof UserError);
      assert.match(e.message, expected);
      assert.ok(!`${e.stack} ${JSON.stringify(e)}`.includes(KEY));
      return true;
    });
    assert.equal(seen.length, 1);
  }
});

test('too long has its own code, and a rate limit is not mistaken for it', async () => {
  for (const [status, message] of [
    [400, 'prompt is too long: 210000 tokens > 200000 maximum'],
    [400, "This model's maximum context length is 128000 tokens."],
    [400, 'The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).'],
    [413, 'Request too large'],
    [429, 'Request too large for m on tokens per min (TPM): Limit 30000, Requested 50000'],
  ]) await assert.rejects(ask('groq', { status, body: { error: { message } } }), { code: 'too_long' }, message);
  const limited = { status: 429, headers: { 'retry-after': '0' }, body: { error: { type: 'rate_limit_error', message: 'This request would exceed your organization\'s rate limit of 30,000 input tokens per minute.' } } };
  assert.equal((await ask('groq', [limited, fine])).text, 'ok');
});

test('tries again after a busy service or a broken connection, but not forever', async () => {
  const busy = { status: 503, headers: { 'retry-after': '0' }, body: { error: { message: 'overloaded' } } };
  const cut = { sse: `data: ${JSON.stringify(delta({ content: 'hal' }))}\n\n` };
  assert.equal((await ask('groq', [busy, { ...cut, drop: true }, fine])).text, 'ok');
  assert.equal(seen.length, 3);
  assert.equal((await ask('groq', [cut, fine])).text, 'ok');
  await assert.rejects(ask('groq', Array(9).fill(busy)), /having problems.*overloaded/);
  assert.equal(seen.length, 5);
  await assert.rejects(ask('groq', { status: 429, headers: { 'retry-after': '3600' }, body: {} }), /too much/);
  assert.equal(seen.length, 1);
});

test('stops at once', async () => {
  for (const answer of [{ hang: true }, { status: 503, headers: { 'retry-after': '60' }, body: {} }]) {
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 50);
    const start = Date.now();
    await assert.rejects(ask('groq', answer, hi, { signal: ctl.signal }), { name: 'AbortError' });
    assert.ok(Date.now() - start < 1000);
    assert.equal(seen.length, 1);
  }
});

test('keys, addresses and programs that are not running', async () => {
  process.env.GROQ_API_KEY = 'from-the-environment';
  await assert.rejects(ask('groq', fine, hi, { key: undefined }), /needs an API key/);
  delete process.env.GROQ_API_KEY;
  assert.equal(seen.length, 0);
  await assert.rejects(ask('groq', fine, hi, { key: 'a\nb' }), /Copy it again/);
  await assert.rejects(ask('custom', fine, hi, { baseUrl: '' }), /Enter the address/);
  await assert.rejects(ask('custom', fine, hi, { baseUrl: 'example' }), /isn't a web address/);
  await assert.rejects(ask('ollama', fine, hi, { baseUrl: 'http://127.0.0.1:9' }), /Is Ollama running\?/);
  await ask('ollama', fine, hi, { key: undefined, baseUrl: `${base}/chat/completions/` });
  assert.equal(seen[0].url, '/v1/chat/completions');
  assert.equal(seen[0].headers.authorization, undefined);
});

test('lists models that can do the work, newest first', async () => {
  const list = (id, body, more) => {
    script = [{ body }];
    seen = [];
    return listModels({ provider: id, key: KEY, baseUrl: base, ...more });
  };
  assert.deepEqual(await list('openai', { data: [{ id: 'gpt-5.2', created: 1 }, { id: 'gpt-6-astra', created: 9 }, { id: 'gpt-5.6-sol', created: 5 }, { id: 'text-embedding-3-small', created: 7 }, { id: 'gpt-realtime-2', created: 8 }] }), ['gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.2']);
  assert.deepEqual(await list('gemini', { data: [{ id: 'models/gemini-4' }] }), ['gemini-4']);
  assert.deepEqual(await list('together', [{ id: 'a', type: 'chat' }, { id: 'b', type: 'rerank' }]), ['a']);
  assert.deepEqual(await list('openrouter', { data: [{ id: 'a', supported_parameters: ['tools'] }, { id: 'b', supported_parameters: [] }, { id: 'a:batch' }] }), ['a']);
  assert.deepEqual(await list('anthropic', { data: [{ type: 'model', id: 'claude-opus-5-6' }, { type: 'model', id: 'claude-haiku-5-5' }] }), ['claude-opus-5-6', 'claude-haiku-5-5']);
  assert.equal(seen[0].url, '/v1/models?limit=1000');
  assert.equal(seen[0].headers['x-api-key'], KEY);
  await assert.rejects(list('custom', '<html>'), /didn't send a list/);
});
