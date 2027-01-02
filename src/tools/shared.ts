import { z } from 'zod';
import type { Config } from '../config.ts';
import { ErrorCode, ToolError } from '../errors.ts';
import { usageMeta } from '../results.ts';
import type { Ctx } from '../registry.ts';

/** Schema pieces shared by several tools. Every string and array has an upper bound. */
export const modelId = z.string().trim().min(1).max(256);

/** A media source (path, URL or data URL) bounded by its raw string cap. */
export const mediaSource = (maxChars: number) => z.string().min(1).max(maxChars);

export const savePath = z
  .string()
  .min(1)
  .max(4096)
  .optional()
  .describe(
    'Where to save the result, relative to the output directory. Large results are saved automatically.',
  );

/**
 * OpenRouter provider routing. Known fields are typed; unknown ones pass through,
 * because OpenRouter adds routing options without notice.
 */
export const provider = z
  .looseObject({
    order: z.array(z.string().max(128)).max(32).optional(),
    only: z.array(z.string().max(128)).max(32).optional(),
    ignore: z.array(z.string().max(128)).max(32).optional(),
    allow_fallbacks: z.boolean().optional(),
    require_parameters: z.boolean().optional(),
    data_collection: z.enum(['allow', 'deny']).optional(),
    tee: z.boolean().optional(),
    zdr: z.boolean().optional(),
    sort: z.union([z.string().max(32), z.looseObject({})]).optional(),
  })
  .optional()
  .describe(
    'OpenRouter provider routing: order, only, ignore, sort, data_collection, tee, zdr, max_price and others.',
  );

export const cacheOptions = {
  cache: z.boolean().optional().describe('Use OpenRouter response caching for this request.'),
  cache_ttl: z.number().int().min(1).max(86_400).optional().describe('Cache lifetime in seconds.'),
  cache_clear: z.boolean().optional().describe('Drop the cached answer and fetch a fresh one.'),
};

/** Merge per-call routing over the `OPENROUTER_PROVIDER_*` defaults, ready to spread into a request body. */
export function routing(
  arg: Record<string, unknown> | undefined,
  cfg: Config,
): { provider?: Record<string, unknown> } {
  const merged = Object.fromEntries(
    Object.entries({ ...cfg.providerDefaults, ...arg }).filter(
      ([, v]) => v !== undefined && v !== null,
    ),
  );
  return Object.keys(merged).length ? { provider: merged } : {};
}

export interface ChatResponse {
  id?: string;
  model?: string;
  usage?: Record<string, unknown>;
  choices?: Array<{
    finish_reason?: string | null;
    error?: { message?: string };
    message?: {
      content?: unknown;
      refusal?: string | null;
      reasoning?: string | null;
      reasoning_details?: Array<{ text?: string }> | null;
      tool_calls?: unknown[];
      annotations?: Array<{ type?: string; url_citation?: { url?: string; title?: string } }>;
      images?: Array<{ image_url?: { url?: string } }>;
    };
  }>;
}

/** Chat content is a string or a list of parts; only text parts count. */
export function chatText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((p: { text?: unknown }) => (typeof p?.text === 'string' ? p.text : ''))
    .join('');
}

export interface ChatRequest {
  model: string;
  messages: unknown[];
  max_tokens?: number;
  provider?: Record<string, unknown>;
  headers?: Record<string, string>;
  /** Further body fields, passed through as given. */
  extra?: Record<string, unknown>;
  /** Throw when the reply holds no text. */
  requireText?: boolean;
  /** Defaults to the call's own signal. */
  signal?: AbortSignal;
}

/** Standard `_meta` for a model call's result. */
export function responseMeta(
  res: { id?: string; model?: string; usage?: Record<string, unknown> },
  model?: string,
): Record<string, unknown> {
  return { id: res.id, model: res.model ?? model, usage: usageMeta(res.usage) };
}

/** One paid chat completion: builds the body, posts it once, and pulls out the first choice's text. */
export async function chatComplete(
  ctx: Pick<Ctx, 'cfg' | 'or' | 'signal'>,
  req: ChatRequest,
): Promise<{ res: ChatResponse; text: string }> {
  const res = await ctx.or.json<ChatResponse>('paid', '/chat/completions', {
    signal: req.signal ?? ctx.signal,
    headers: req.headers,
    body: {
      ...req.extra,
      model: req.model,
      messages: req.messages,
      max_completion_tokens: req.max_tokens,
      ...routing(req.provider, ctx.cfg),
    },
  });
  const choice = res.choices?.[0];
  const text = chatText(choice?.message?.content);
  if (req.requireText && !text.trim()) {
    const why = choice?.finish_reason;
    throw new ToolError(
      ErrorCode.UPSTREAM_HTTP,
      `The model returned no text${why ? ` (finish_reason: ${why})` : ''}.${why === 'length' ? ' Raise max_tokens.' : ''}`,
    );
  }
  return { res, text };
}

/** `X-OpenRouter-Cache*` request headers for the cache options above. */
export function cacheHeaders(
  args: { cache?: boolean; cache_ttl?: number; cache_clear?: boolean },
  cfg: Config,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (args.cache ?? (args.cache_ttl !== undefined || cfg.cacheDefault))
    headers['X-OpenRouter-Cache'] = 'true';
  if (args.cache_ttl !== undefined) headers['X-OpenRouter-Cache-TTL'] = String(args.cache_ttl);
  if (args.cache_clear) headers['X-OpenRouter-Cache-Clear'] = 'true';
  return headers;
}
