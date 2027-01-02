import { describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ErrorCode } from '../../src/errors.ts';
import {
  chatCompletion,
  getChatCompletionStatus,
  startChatCompletion,
} from '../../src/tools/chat.ts';
import { codeOf, harness, json, textOf, type CallToolResult, type Harness } from '../helpers.ts';

const route = 'POST /chat/completions';
const hi = { messages: [{ role: 'user', content: 'hi' }] };

const reply = (message: Record<string, unknown>, finish = 'stop', extra = {}) =>
  json({
    id: 'gen-1',
    model: 'acme/m1',
    choices: [{ finish_reason: finish, message: { role: 'assistant', ...message } }],
    usage: { prompt_tokens: 3, completion_tokens: 5, cost: 0.001, prompt_tokens_details: { x: 1 } },
    ...extra,
  });

/** A reply the test releases by hand, to observe a job while it runs. */
function gate() {
  let release!: (r: Response | Error) => void;
  const pending = new Promise<Response>((resolve, reject) => {
    release = (r) => (r instanceof Error ? reject(r) : resolve(r));
  });
  return { reply: () => pending, release };
}

async function settled(h: Harness, jobId: string): Promise<CallToolResult> {
  for (let i = 0; i < 400; i++) {
    const res = await h.call(getChatCompletionStatus, { job_id: jobId });
    if (res.structuredContent?.state !== 'running') return res;
    await Bun.sleep(5);
  }
  throw new Error('job did not settle');
}

describe('chat_completion request', () => {
  test('forwards prompt caching, service tier and search limits on sync and async chat', async () => {
    const h = harness();
    const controls = {
      service_tier: 'flex',
      parallel_tool_calls: false,
      prompt_cache_key: 'unit-test',
      prompt_cache_options: { mode: 'explicit', ttl: '30m' },
    };
    const web_search = { engine: 'exa', max_uses: 2, max_total_results: 4, max_characters: 800 };
    h.fake.on(route, reply({ content: 'ok' }));
    for (const tool of [chatCompletion, startChatCompletion]) {
      const res = await h.call(tool, { ...hi, ...controls, web_search });
      if (tool === startChatCompletion) await settled(h, String(res.structuredContent?.job_id));
      expect(h.fake.last(route).body).toMatchObject({
        ...controls,
        tools: [{ type: 'openrouter:web_search', parameters: web_search }],
      });
      expect(h.fake.last(route).headers['x-openrouter-cache']).toBeUndefined();
    }
    expect(h.fake.count(route)).toBe(2);
    const cache_control = { type: 'ephemeral', ttl: '5m' };
    await h.call(chatCompletion, { ...hi, cache_control });
    expect(h.fake.last(route).body).toMatchObject({ cache_control });
  });

  test('validates TEE routing and preserves routing suffixes upstream', async () => {
    const h = harness();
    const invalid = await h.call(chatCompletion, { ...hi, provider: { tee: 'false' } });
    expect(codeOf(invalid)).toBe(ErrorCode.INVALID_INPUT);
    expect(h.fake.requests).toHaveLength(0);
    h.fake.on(route, reply({ content: 'ok' }));
    await h.call(chatCompletion, {
      ...hi,
      model: 'acme/m1:tee',
      provider: { tee: true, zdr: true },
    });
    expect(h.fake.last(route).body).toMatchObject({
      model: 'acme/m1:tee',
      provider: { tee: true, zdr: true },
    });
  });

  test('sends current field names and defaults for a typical call', async () => {
    const h = harness({ OPENROUTER_PROVIDER_SORT: 'price' });
    h.fake.on(route, reply({ content: 'hello' }));
    const res = await h.call(chatCompletion, {
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: 'hi' },
      ],
      max_tokens: 50,
      temperature: 0.2,
      stop: ['END'],
      reasoning: { effort: 'low' },
      models: ['acme/backup'],
      session_id: 's1',
      provider: { only: ['acme'] },
      cache_ttl: 60,
    });
    expect(textOf(res)).toBe('hello');
    const req = h.fake.last(route);
    expect(req.body).toEqual({
      model: 'openrouter/free',
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: 'hi' },
      ],
      models: ['acme/backup'],
      temperature: 0.2,
      max_completion_tokens: 50,
      stop: ['END'],
      reasoning: { effort: 'low' },
      session_id: 's1',
      provider: { sort: 'price', only: ['acme'] },
    });
    expect(req.headers['x-openrouter-cache']).toBe('true');
    expect(req.headers['x-openrouter-cache-ttl']).toBe('60');
  });

  test('OPENROUTER_MAX_TOKENS is a default that a call overrides', async () => {
    const h = harness({ OPENROUTER_MAX_TOKENS: '777' });
    h.fake.on(route, reply({ content: 'ok' }));
    await h.call(chatCompletion, hi);
    expect((h.fake.last(route).body as Record<string, unknown>).max_completion_tokens).toBe(777);
    await h.call(chatCompletion, { ...hi, max_tokens: 9 });
    expect((h.fake.last(route).body as Record<string, unknown>).max_completion_tokens).toBe(9);
  });

  test('web search becomes the server tool, after the caller tools', async () => {
    const h = harness();
    h.fake.on(route, reply({ content: 'ok' }));
    const fn = { type: 'function', function: { name: 'f', parameters: {} } };
    await h.call(chatCompletion, {
      ...hi,
      tools: [fn],
      web_search: { max_results: 3, excluded_domains: ['spam.example'] },
    });
    expect((h.fake.last(route).body as { tools: unknown[] }).tools).toEqual([
      fn,
      {
        type: 'openrouter:web_search',
        parameters: { max_results: 3, excluded_domains: ['spam.example'] },
      },
    ]);
    await h.call(chatCompletion, { ...hi, web_search: true });
    expect((h.fake.last(route).body as { tools: unknown[] }).tools).toEqual([
      { type: 'openrouter:web_search' },
    ]);
    await h.call(chatCompletion, { ...hi, web_search: false });
    expect(h.fake.last(route).body).not.toHaveProperty('tools');
  });

  test('content parts and tool-call turns pass through untouched', async () => {
    const h = harness();
    h.fake.on(route, reply({ content: 'ok' }));
    const messages = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'what is this' },
          { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
        ],
      },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function' }] },
      { role: 'tool', tool_call_id: 'c1', content: '42' },
    ];
    await h.call(chatCompletion, { messages });
    expect((h.fake.last(route).body as { messages: unknown }).messages).toEqual(messages);
  });
});

describe('chat_completion input caps', () => {
  test('oversized, empty or malformed conversations never reach the network', async () => {
    const h = harness();
    const big = 'x'.repeat(1_200_000);
    const cases: unknown[] = [
      { messages: [] },
      {
        messages: [
          { role: 'user', content: big },
          { role: 'user', content: big },
        ],
      },
      {
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: big },
              { type: 'text', text: big },
            ],
          },
        ],
      },
      { messages: Array.from({ length: 1001 }, () => ({ role: 'user', content: 'a' })) },
      { messages: [{ role: 'god', content: 'a' }] },
      { ...hi, temperature: 3 },
      { ...hi, web_search: { max_results: 0 } },
      { ...hi, web_search: { max_uses: 0 } },
      { ...hi, web_search: { max_total_results: -1 } },
      { ...hi, prompt_cache_options: { ttl: 'forever' } },
      { ...hi, cache_control: { type: 'permanent' } },
      { ...hi, service_tier: 'unknown' },
    ];
    for (const args of cases) {
      expect(codeOf(await h.call(chatCompletion, args))).toBe(ErrorCode.INVALID_INPUT);
    }
    expect(h.fake.requests).toHaveLength(0);
  });

  test('a reply longer than the result cap is cut and says so', async () => {
    const h = harness({ OPENROUTER_MAX_RESULT_TEXT_CHARS: '10' });
    h.fake.on(route, reply({ content: 'a'.repeat(25) }));
    const text = textOf(await h.call(chatCompletion, hi));
    expect(text).toStartWith('a'.repeat(10));
    expect(text).toContain('15 more characters');
  });
});

describe('chat_completion output', () => {
  test('meta carries id, model, finish reason and numeric usage', async () => {
    const h = harness();
    h.fake.on(route, reply({ content: 'hello' }, 'length'));
    const res = await h.call(chatCompletion, hi);
    expect(res._meta).toMatchObject({
      id: 'gen-1',
      model: 'acme/m1',
      finish_reason: 'length',
      usage: { prompt_tokens: 3, completion_tokens: 5, cost: 0.001 },
    });
    expect(res._meta?.usage).not.toHaveProperty('prompt_tokens_details');
  });

  test('a refusal is reported as one', async () => {
    const h = harness();
    h.fake.on(route, reply({ content: '', refusal: 'I cannot help with that.' }));
    const res = await h.call(chatCompletion, hi);
    expect(textOf(res)).toContain('refused');
    expect(textOf(res)).toContain('I cannot help with that.');
    expect(res.structuredContent).toEqual({ refusal: 'I cannot help with that.' });
  });

  test('reasoning without an answer is labelled, not passed off as the answer', async () => {
    const h = harness();
    h.fake.on(route, reply({ content: null, reasoning: 'step one, step two' }, 'length'));
    const text = textOf(await h.call(chatCompletion, hi));
    expect(text).toMatch(/^\[No final answer .*length.*reasoning, not its answer/);
    expect(text).toEndWith('step one, step two');
  });

  test('reasoning is left out when there is an answer', async () => {
    const h = harness();
    h.fake.on(route, reply({ content: 'final', reasoning: 'secret thoughts' }));
    expect(textOf(await h.call(chatCompletion, hi))).toBe('final');
  });

  test('tool calls and web citations come back as data', async () => {
    const h = harness();
    const tool_calls = [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }];
    h.fake.on(
      route,
      reply({
        content: null,
        tool_calls,
        annotations: [
          { type: 'url_citation', url_citation: { url: 'https://a.example', title: 'A' } },
          { type: 'other' },
        ],
      }),
    );
    const res = await h.call(chatCompletion, { ...hi, web_search: true });
    expect(textOf(res)).toContain('1 tool call');
    expect(res.structuredContent).toEqual({
      tool_calls,
      citations: [{ url: 'https://a.example', title: 'A' }],
    });
    expect(res._meta?.content_is_untrusted).toBe(true);
  });

  test('an answer with nothing in it is an error that mentions billing', async () => {
    const h = harness();
    h.fake.on(route, reply({ content: '' }, 'error', {}));
    const res = await h.call(chatCompletion, hi);
    expect(codeOf(res)).toBe(ErrorCode.UPSTREAM_HTTP);
    expect(textOf(res)).toContain('finish_reason: error');
    expect(textOf(res)).toContain('billed');
  });

  test('a reply with no choices is an error', async () => {
    const h = harness();
    h.fake.on(route, json({ id: 'x', choices: [] }));
    expect(codeOf(await h.call(chatCompletion, hi))).toBe(ErrorCode.UPSTREAM_HTTP);
  });

  test('upstream failures keep their stable code', async () => {
    const h = harness();
    h.fake.on(route, json({ error: { message: 'No endpoints found for acme/none' } }, 404));
    expect(codeOf(await h.call(chatCompletion, { ...hi, model: 'acme/none' }))).toBe(
      ErrorCode.MODEL_NOT_FOUND,
    );
  });
});

describe('async chat jobs', () => {
  test('start returns a job id before the model answers, then the result is fetched', async () => {
    const h = harness();
    const g = gate();
    h.fake.on(route, g.reply);
    const started = await h.call(startChatCompletion, { ...hi, model: 'acme/m1' });
    const id = started.structuredContent?.job_id as string;
    expect(id).toStartWith('chat_');
    expect(started.structuredContent?.state).toBe('running');

    const running = await h.call(getChatCompletionStatus, { job_id: id });
    expect(running.isError).toBeUndefined();
    expect(running.structuredContent).toEqual({ job_id: id, state: 'running' });
    expect(running._meta).toEqual({ tool: 'start_chat_completion', model: 'acme/m1' });

    g.release(reply({ content: 'later', tool_calls: [{ id: 'c1' }] }));
    const done = await settled(h, id);
    expect(textOf(done)).toBe('later');
    expect(done.structuredContent).toEqual({
      job_id: id,
      state: 'completed',
      tool_calls: [{ id: 'c1' }],
    });
    expect(done._meta).toMatchObject({ id: 'gen-1', model: 'acme/m1', finish_reason: 'stop' });
    expect(done._meta).not.toHaveProperty('data');
    // Same body as the sync tool would send.
    expect((h.fake.last(route).body as { messages: unknown }).messages).toEqual(hi.messages);
  });

  test('a stored job is readable by a fresh server process', async () => {
    const h = harness();
    h.fake.on(route, reply({ content: 'persisted' }));
    const started = await h.call(startChatCompletion, hi);
    const id = started.structuredContent?.job_id as string;
    await settled(h, id);
    const other = harness({ OPENROUTER_STATE_DIR: h.cfg.stateDir });
    expect(textOf(await other.call(getChatCompletionStatus, { job_id: id }))).toBe('persisted');
  });

  test('an upstream failure becomes JOB_FAILED with the stored message', async () => {
    const h = harness();
    h.fake.on(route, json({ error: { message: 'boom' } }, 500));
    const started = await h.call(startChatCompletion, hi);
    const res = await settled(h, started.structuredContent?.job_id as string);
    expect(codeOf(res)).toBe(ErrorCode.JOB_FAILED);
    expect(textOf(res)).toContain('boom');
    expect(res._meta?.job_error_code).toBe(ErrorCode.UPSTREAM_HTTP);
    expect(h.fake.count(route)).toBe(1);
  });

  test('cancel aborts a running job and the job ends cancelled', async () => {
    const h = harness();
    const g = gate();
    h.fake.on(route, g.reply);
    const id = (await h.call(startChatCompletion, hi)).structuredContent?.job_id as string;

    const res = await h.call(getChatCompletionStatus, { job_id: id, cancel: true });
    expect(res.structuredContent).toEqual({ job_id: id, state: 'cancelling' });
    expect(textOf(res)).toContain('may still bill');

    g.release(new Error('socket closed'));
    const final = await settled(h, id);
    expect(codeOf(final)).toBe(ErrorCode.JOB_FAILED);
    expect(final._meta?.job_state).toBe('cancelled');
  });

  test('unknown and malformed ids', async () => {
    const h = harness();
    expect(codeOf(await h.call(getChatCompletionStatus, { job_id: 'chat_nope' }))).toBe(
      ErrorCode.NOT_FOUND,
    );
    expect(codeOf(await h.call(getChatCompletionStatus, { job_id: '../../etc/passwd' }))).toBe(
      ErrorCode.INVALID_INPUT,
    );
    expect(h.fake.requests).toHaveLength(0);
  });

  const writeJob = (h: Harness, id: string, leaseUntil: number) => {
    const dir = path.join(h.cfg.stateDir, 'jobs');
    mkdirSync(dir, { recursive: true });
    const at = new Date().toISOString();
    writeFileSync(
      path.join(dir, `${id}.json`),
      JSON.stringify({
        id,
        state: 'running',
        created_at: at,
        updated_at: at,
        owner: { pid: 1, boot: 'other' },
        lease_until: leaseUntil,
        request: { tool: 'start_chat_completion', model: 'acme/m1' },
      }),
    );
  };

  test('a job whose lease expired is outcome_unknown, never rerun, and stays so', async () => {
    const h = harness();
    writeJob(h, 'chat_dead', Date.now() - 1000);
    for (let i = 0; i < 2; i++) {
      const res = await h.call(getChatCompletionStatus, { job_id: 'chat_dead' });
      expect(codeOf(res)).toBe(ErrorCode.OUTCOME_UNKNOWN);
      expect(res._meta?.retryable).toBe(false);
      expect(textOf(res)).toContain('may have been billed');
    }
    expect(h.fake.requests).toHaveLength(0);
  });

  test('a live job of another process reports running and cannot be cancelled here', async () => {
    const h = harness();
    writeJob(h, 'chat_alive', Date.now() + 60_000);
    const res = await h.call(getChatCompletionStatus, { job_id: 'chat_alive' });
    expect(res.structuredContent).toEqual({ job_id: 'chat_alive', state: 'running' });
    const cancel = await h.call(getChatCompletionStatus, { job_id: 'chat_alive', cancel: true });
    expect(codeOf(cancel)).toBe(ErrorCode.INVALID_INPUT);
  });

  test('input is validated before a job exists', async () => {
    const h = harness();
    const res = await h.call(startChatCompletion, { messages: [] });
    expect(codeOf(res)).toBe(ErrorCode.INVALID_INPUT);
    expect(h.services.jobs.runningCount).toBe(0);
  });
});
