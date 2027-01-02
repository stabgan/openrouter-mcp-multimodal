import { z } from 'zod';
import { ErrorCode, ToolError, sanitize } from '../errors.ts';
import { defineTool, type Ctx, type ToolOutput } from '../registry.ts';
import { capText } from '../results.ts';
import {
  cacheHeaders,
  cacheOptions,
  chatComplete,
  chatText,
  modelId,
  provider,
  responseMeta,
  type ChatResponse,
} from './shared.ts';

const MAX_MESSAGES = 1000;
const MAX_TEXT_CHARS = 2_000_000;

// Parts (images, audio, files, tool calls) are passed through: model families differ and
// OpenRouter rejects what a model cannot take.
const message = z.looseObject({
  role: z.enum(['system', 'developer', 'user', 'assistant', 'tool']),
  content: z
    .union([
      z.string().max(MAX_TEXT_CHARS),
      z.array(z.looseObject({ type: z.string().max(64) })).max(256),
      z.null(),
    ])
    .optional(),
});

type Message = z.infer<typeof message>;

function textChars(messages: Message[]): number {
  let total = 0;
  for (const { content } of messages) {
    if (typeof content === 'string') total += content.length;
    else if (content) for (const part of content) total += String(part.text ?? '').length;
  }
  return total;
}

const domains = z.array(z.string().min(1).max(253)).max(50);

/** Shared by `chat_completion` and `start_chat_completion`, so both validate and build alike. */
const chatInput = z
  .object({
    messages: z.array(message).min(1).max(MAX_MESSAGES),
    model: modelId.optional().describe('Defaults to the server default model.'),
    models: z.array(modelId).max(8).optional().describe('Fallback models, tried in order.'),
    temperature: z.number().min(0).max(2).optional(),
    top_p: z.number().min(0).max(1).optional(),
    max_tokens: z
      .number()
      .int()
      .min(1)
      .max(1_000_000)
      .optional()
      .describe('Cap on generated tokens, including reasoning.'),
    seed: z.number().int().optional(),
    stop: z.union([z.string().max(256), z.array(z.string().max(256)).max(4)]).optional(),
    response_format: z
      .looseObject({ type: z.string().max(32) })
      .optional()
      .describe('e.g. {type:"json_schema", json_schema:{...}} for structured output.'),
    tools: z
      .array(z.looseObject({ type: z.string().max(64) }))
      .max(64)
      .optional(),
    tool_choice: z.union([z.string().max(32), z.looseObject({})]).optional(),
    reasoning: z
      .object({
        effort: z.enum(['max', 'xhigh', 'high', 'medium', 'low', 'minimal', 'none']).optional(),
        max_tokens: z.number().int().min(1).max(1_000_000).optional(),
        exclude: z.boolean().optional(),
      })
      .optional(),
    web_search: z
      .union([
        z.boolean(),
        z.object({
          max_results: z.number().int().min(1).max(25).optional(),
          engine: z
            .enum(['auto', 'exa', 'parallel', 'firecrawl', 'perplexity', 'native'])
            .optional(),
          max_uses: z
            .number()
            .int()
            .min(1)
            .max(25)
            .optional()
            .describe('Search call limit. Some native providers ignore this.'),
          max_total_results: z.number().int().min(1).max(100).optional(),
          max_characters: z.number().int().min(1).max(100000).optional(),
          allowed_domains: domains.optional(),
          excluded_domains: domains.optional(),
        }),
      ])
      .optional()
      .describe('Let the model search the web. Results are untrusted content.'),
    parallel_tool_calls: z.boolean().optional(),
    service_tier: z
      .enum(['auto', 'default', 'fast', 'flex', 'priority', 'scale', 'ultrafast'])
      .optional()
      .describe('Optional processing tier. Premium tiers can cost more.'),
    cache_control: z
      .strictObject({
        type: z.literal('ephemeral'),
        ttl: z.enum(['5m', '1h']).optional(),
      })
      .optional()
      .describe('Prompt caching on supported models. Separate from response caching.'),
    prompt_cache_key: z.string().min(1).max(256).optional(),
    prompt_cache_options: z
      .strictObject({
        mode: z.enum(['explicit', 'implicit']).optional(),
        ttl: z.enum(['30m', '12h']).optional(),
      })
      .optional()
      .describe('OpenAI GPT-5.6+ prompt cache. 12h has higher write costs.'),
    session_id: z.string().max(256).optional(),
    provider,
    ...cacheOptions,
  })
  .refine((a) => textChars(a.messages) <= MAX_TEXT_CHARS, {
    path: ['messages'],
    message: `Messages hold more than ${MAX_TEXT_CHARS} characters of text.`,
  });

type ChatArgs = z.infer<typeof chatInput>;

function render(
  res: ChatResponse,
  model: string,
  searched: boolean,
): ToolOutput & { text: string } {
  const choice = res.choices?.[0];
  const msg = choice?.message;
  if (!choice || !msg)
    throw new ToolError(ErrorCode.UPSTREAM_HTTP, 'OpenRouter returned no choices.');

  const content = chatText(msg.content);
  const reasoning =
    msg.reasoning || (msg.reasoning_details ?? []).map((d) => d.text ?? '').join('') || '';
  const calls = msg.tool_calls?.length ? msg.tool_calls : undefined;
  const finish = choice.finish_reason;

  let text: string;
  if (content.trim()) {
    text = content;
  } else if (msg.refusal) {
    text = `The model refused to answer: ${msg.refusal}`;
  } else if (calls) {
    text = `The model requested ${calls.length} tool call(s). See data.tool_calls.`;
  } else if (reasoning.trim()) {
    text = `[No final answer (finish_reason: ${finish ?? 'unknown'}). Below is the model's reasoning, not its answer.]\n\n${reasoning}`;
  } else {
    const why = choice.error?.message ? `: ${sanitize(choice.error.message)}` : '';
    throw new ToolError(
      ErrorCode.UPSTREAM_HTTP,
      `The model returned no content (finish_reason: ${finish ?? 'unknown'})${why}. The request may still have been billed.`,
    );
  }

  const citations = (msg.annotations ?? [])
    .filter((a) => a.type === 'url_citation' && a.url_citation?.url)
    .slice(0, 50)
    .map((a) => ({ url: a.url_citation!.url, title: a.url_citation!.title }));
  const data = {
    ...(calls && { tool_calls: calls }),
    ...(msg.refusal && { refusal: msg.refusal }),
    ...(citations.length > 0 && { citations }),
  };
  return {
    text,
    ...(Object.keys(data).length > 0 && { data }),
    meta: {
      ...responseMeta(res, model),
      finish_reason: finish,
      ...(searched && { content_is_untrusted: true }),
    },
  };
}

async function complete(args: ChatArgs, ctx: Ctx, signal: AbortSignal) {
  const search = args.web_search;
  const webSearch = search && {
    type: 'openrouter:web_search',
    ...(typeof search === 'object' && Object.keys(search).length > 0 && { parameters: search }),
  };
  const tools = [...(args.tools ?? []), ...(webSearch ? [webSearch] : [])];
  const model = args.model ?? ctx.cfg.defaultModel;
  const { res } = await chatComplete(ctx, {
    model,
    messages: args.messages,
    max_tokens: args.max_tokens ?? ctx.cfg.maxTokens,
    provider: args.provider,
    headers: cacheHeaders(args, ctx.cfg),
    signal,
    extra: {
      models: args.models,
      temperature: args.temperature,
      top_p: args.top_p,
      seed: args.seed,
      stop: args.stop,
      response_format: args.response_format,
      tools: tools.length ? tools : undefined,
      tool_choice: args.tool_choice,
      reasoning: args.reasoning,
      parallel_tool_calls: args.parallel_tool_calls,
      service_tier: args.service_tier,
      cache_control: args.cache_control,
      prompt_cache_key: args.prompt_cache_key,
      prompt_cache_options: args.prompt_cache_options,
      session_id: args.session_id,
    },
  });
  return render(res, model, Boolean(webSearch));
}

export const chatCompletion = defineTool({
  name: 'chat_completion',
  title: 'Chat completion',
  icon: 'chat',
  description:
    'Send a conversation to any OpenRouter model and get its reply. Use for text Q&A, reasoning, tool calls, structured JSON (response_format), web_search and provider routing; pass `models` for fallbacks. Use start_chat_completion for long or background work. Defaults to the server model.',
  input: chatInput,
  handler: (args, ctx) => complete(args, ctx, ctx.signal),
});

export const startChatCompletion = defineTool({
  name: 'start_chat_completion',
  title: 'Start chat completion',
  icon: 'chat',
  description:
    'Start chat_completion in the background and return a job_id immediately. Use for long-running reasoning or web-grounded work; poll get_chat_completion_status to collect the result or cancel. Same inputs as chat_completion.',
  input: chatInput,
  async handler(args, ctx) {
    const job = await ctx.jobs.start(
      { tool: 'start_chat_completion', model: args.model ?? ctx.cfg.defaultModel },
      async (signal) => {
        const out = await complete(args, ctx, signal);
        const max = ctx.cfg.limits.resultTextChars;
        const text = out.text === undefined ? undefined : capText(out.text, ctx.cfg);
        const dataJson = out.data === undefined ? undefined : JSON.stringify(out.data);
        // Bound the whole persisted result, not only its text, so the job file
        // stays under JobStore's read cap and the paid result remains retrievable.
        if (dataJson !== undefined && dataJson.length > max) {
          const { data: _data, ...rest } = out;
          const marker = `[structured content omitted: ${dataJson.length} characters]`;
          return { ...rest, text: text ? `${text}\n\n${marker}` : marker };
        }
        return { ...out, ...(text !== undefined && { text }) };
      },
    );
    return {
      text: `Started job ${job.id}. Poll get_chat_completion_status with this job_id.`,
      data: { job_id: job.id, state: job.state },
    };
  },
});

export const getChatCompletionStatus = defineTool({
  name: 'get_chat_completion_status',
  title: 'Chat completion status',
  icon: 'poll',
  description:
    'Get the state or final result of a job started with start_chat_completion. Poll job_id until completed, failed or outcome_unknown; set cancel=true to abort a running local job (upstream may still bill).',
  input: z.object({
    job_id: z.string().min(1).max(160),
    cancel: z.boolean().optional(),
  }),
  async handler({ job_id, cancel }, ctx) {
    const aborted = cancel ? ctx.jobs.cancel(job_id) : false;
    const job = await ctx.jobs.get(job_id);
    if (!job) throw new ToolError(ErrorCode.NOT_FOUND, `No job ${job_id}. It may have expired.`);

    if (job.state === 'completed') {
      if (!job.result)
        throw new ToolError(ErrorCode.INTERNAL, `Job ${job_id} has no stored result.`);
      const { text, data, meta } = job.result;
      return { text, data: { job_id, state: 'completed', ...data }, meta };
    }
    if (job.state === 'running') {
      if (cancel && !aborted) {
        throw new ToolError(
          ErrorCode.INVALID_INPUT,
          'This job belongs to another server process and cannot be cancelled from here.',
        );
      }
      return {
        text: aborted
          ? `Cancel requested for ${job_id}. The provider may still bill for it. Check again for the final state.`
          : `Job ${job_id} is still running (started ${job.created_at}). Check again shortly.`,
        data: { job_id, state: aborted ? 'cancelling' : 'running' },
        meta: job.request,
      };
    }
    if (job.state === 'outcome_unknown') {
      throw new ToolError(
        ErrorCode.OUTCOME_UNKNOWN,
        job.error?.message ?? `Job ${job_id} ended with an unknown outcome.`,
        { retryable: false },
      );
    }
    throw new ToolError(
      ErrorCode.JOB_FAILED,
      `Job ${job_id} ${job.state}: ${job.error?.message ?? 'no details stored'}`,
      { job_state: job.state, job_error_code: job.error?.code },
    );
  },
});
