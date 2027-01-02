import { z } from 'zod';
import { ErrorCode, ToolError } from '../errors.ts';
import { defineTool, type Ctx } from '../registry.ts';
import type { Model } from '../upstream/catalog.ts';
import { VERSION } from '../version.ts';
import { modelId } from './shared.ts';

const MODALITY = z.enum([
  'text',
  'image',
  'audio',
  'video',
  'file',
  'embeddings',
  'rerank',
  'speech',
  'transcription',
  'decisions',
]);

/** Days until a model is retired, when the catalog says so. */
function expiresInDays(model: Model): number | undefined {
  const at = model.expiration_date ? Date.parse(model.expiration_date) : NaN;
  return Number.isFinite(at) ? Math.ceil((at - Date.now()) / 86_400_000) : undefined;
}

const summary = (m: Model): Record<string, unknown> => ({
  id: m.id,
  name: m.name,
  context_length: m.context_length,
  is_open_weight: m.is_open_weight,
  input: m.architecture?.input_modalities,
  output: m.architecture?.output_modalities,
  pricing: m.pricing,
  ...(m.expiration_date && { expiration_date: m.expiration_date }),
});

const catalogMeta = (ctx: Ctx): Record<string, unknown> | undefined =>
  ctx.catalog.stale ? { catalog: { stale: true, age_ms: ctx.catalog.ageMs } } : undefined;

export const searchModels = defineTool({
  name: 'search_models',
  title: 'Search models',
  icon: 'search',
  readOnly: true,
  description:
    'Search the OpenRouter model catalog by text, provider, input/output modalities or free tier. Call this before choosing an unfamiliar model; returns ids, context length, modalities and pricing with limit/offset pagination.',
  input: z.object({
    query: z.string().max(200).optional().describe('Text to match against model id and name.'),
    provider: z.string().max(100).optional().describe('Provider prefix, e.g. "anthropic".'),
    input: z.array(MODALITY).max(5).optional().describe('Input modalities the model must accept.'),
    output: z
      .array(MODALITY)
      .max(5)
      .optional()
      .describe('Output modalities the model must produce.'),
    min_context_length: z.number().int().positive().max(100_000_000).optional(),
    is_open_weight: z.boolean().optional(),
    supported_parameters: z
      .array(z.string().trim().min(1).max(100))
      .min(1)
      .max(32)
      .optional()
      .describe('Require all named model parameters, e.g. tools and structured_outputs.'),
    free: z.boolean().optional().describe('Only models with a ":free" variant.'),
    limit: z.number().int().min(1).max(50).default(10),
    offset: z.number().int().min(0).default(0),
  }),
  async handler(args, ctx) {
    await ctx.catalog.ensure();
    const { total, models } = ctx.catalog.search(args, args.offset, args.limit);
    const next = args.offset + models.length;
    return {
      data: {
        total,
        models: models.map(summary),
        ...(next < total && { next_offset: next }),
      },
      meta: catalogMeta(ctx),
    };
  },
});

export const getModelInfo = defineTool({
  name: 'get_model_info',
  title: 'Get model info',
  icon: 'info',
  readOnly: true,
  description:
    'Get the full catalog record for one model id: pricing, context length, modalities, supported parameters and retirement date. Use validate_model for a quick existence check or search_models to discover ids.',
  input: z.object({ model: modelId }),
  async handler({ model }, ctx) {
    await ctx.catalog.ensure();
    const record = ctx.catalog.get(model);
    if (!record) {
      throw new ToolError(ErrorCode.MODEL_NOT_FOUND, `Model "${model}" is not in the catalog.`, {
        suggestions: ['Use search_models to find a valid id'],
      });
    }
    const days = expiresInDays(record);
    return {
      data: { ...record, ...(days !== undefined && { expires_in_days: days }) },
      meta: catalogMeta(ctx),
    };
  },
});

export const validateModel = defineTool({
  name: 'validate_model',
  title: 'Validate model id',
  icon: 'check',
  readOnly: true,
  description:
    'Cheap pre-flight existence check for one model id. Returns valid true/false (plus id/expires_in_days when known); use get_model_info for pricing/capabilities or search_models to find ids. Does not call a model.',
  input: z.object({ model: modelId }),
  async handler({ model }, ctx) {
    await ctx.catalog.ensure();
    const record = ctx.catalog.get(model);
    const days = record && expiresInDays(record);
    return {
      data: {
        valid: Boolean(record),
        model,
        ...(record && { id: record.id }),
        ...(typeof days === 'number' && { expires_in_days: days }),
      },
      meta: catalogMeta(ctx),
    };
  },
});

export const healthCheck = defineTool({
  name: 'health_check',
  title: 'Health check',
  icon: 'health',
  readOnly: true,
  description:
    'Check that the API key works and report remaining credit, session spend/budget, catalog age, running jobs and default model. Makes one free /key request; use get_generation for the cost of a finished generation.',
  input: z.object({}),
  async handler(_args, ctx) {
    const key = await ctx.or.json<{ data?: Record<string, unknown> }>('read', '/key', {
      signal: ctx.signal,
    });
    const k = key.data ?? {};
    return {
      data: {
        ok: true,
        version: VERSION,
        runtime: `bun ${Bun.version}`,
        key: {
          label: k.label,
          limit: k.limit,
          limit_remaining: k.limit_remaining,
          usage: k.usage,
          is_free_tier: k.is_free_tier,
          expires_at: k.expires_at,
        },
        session: {
          spent_usd: Number(ctx.or.spentUsd.toFixed(6)),
          budget_usd: ctx.cfg.sessionBudgetUsd || null,
          running_jobs: ctx.jobs.runningCount,
        },
        catalog: { models: ctx.catalog.size, age_ms: ctx.catalog.ageMs, stale: ctx.catalog.stale },
        default_model: ctx.cfg.defaultModel,
      },
    };
  },
});

export const getGeneration = defineTool({
  name: 'get_generation',
  title: 'Get generation cost',
  icon: 'info',
  readOnly: true,
  description:
    'Look up what one finished request cost: total cost, tokens, provider and latency. Pass the generation id returned in _meta.id by chat, analyze or generate tools.',
  input: z.object({ id: z.string().min(1).max(200).describe('Generation id, e.g. "gen-…".') }),
  async handler({ id }, ctx) {
    const res = await ctx.or.json<{ data?: Record<string, unknown> }>('read', '/generation', {
      query: { id },
      signal: ctx.signal,
    });
    return { data: res.data ?? {} };
  },
});
