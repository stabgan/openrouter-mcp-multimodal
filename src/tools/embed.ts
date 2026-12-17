import { z } from 'zod';
import { ErrorCode, ToolError } from '../errors.ts';
import { defineTool } from '../registry.ts';
import { usageMeta } from '../results.ts';
import { modelId, provider, routing } from './shared.ts';

interface EmbeddingsResponse {
  data?: Array<{ index?: number; embedding?: unknown }>;
  model?: string;
  usage?: Record<string, unknown>;
  id?: string;
}

export const embedText = defineTool({
  name: 'embed_text',
  title: 'Embed text',
  icon: 'embed',
  fieldAliases: { texts: 'input' },
  description:
    'Turn text into embedding vectors for search, clustering or similarity. Accepts one string or up to 256 strings and returns one vector per input, in order. Find models with search_models(output: ["embeddings"]).',
  input: z.object({
    input: z.union([
      z.string().min(1).max(100_000),
      z.array(z.string().min(1).max(100_000)).min(1).max(256),
    ]),
    model: modelId.default('openai/text-embedding-3-small'),
    dimensions: z
      .number()
      .int()
      .min(1)
      .max(8192)
      .optional()
      .describe('Shorter vectors, where the model supports it.'),
    input_type: z
      .enum(['query', 'document'])
      .optional()
      .describe('Hint for models that embed queries and documents differently.'),
    provider,
  }),
  async handler(args, ctx) {
    const inputs = typeof args.input === 'string' ? [args.input] : args.input;
    const res = await ctx.or.json<EmbeddingsResponse>('paid', '/embeddings', {
      signal: ctx.signal,
      timeoutMs: 60_000,
      body: {
        model: args.model,
        input: args.input,
        ...(args.dimensions && { dimensions: args.dimensions }),
        ...(args.input_type && { input_type: args.input_type }),
        ...routing(args.provider, ctx.cfg),
      },
    });
    const rows = [...(res.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    const embeddings = rows.map((r) => r.embedding);
    const valid = embeddings.every(
      (e): e is number[] =>
        Array.isArray(e) &&
        e.length > 0 &&
        e.every((x) => typeof x === 'number' && Number.isFinite(x)),
    );
    if (!valid || embeddings.length !== inputs.length) {
      throw new ToolError(
        ErrorCode.UPSTREAM_HTTP,
        `Expected ${inputs.length} numeric embeddings, got ${embeddings.length}${valid ? '' : ' (some malformed)'}.`,
      );
    }
    const dimensions = (embeddings[0] as number[]).length;
    return {
      text: `${embeddings.length} embedding(s), ${dimensions} dimensions, model ${res.model ?? args.model}. Vectors are in structuredContent.`,
      data: { model: res.model ?? args.model, dimensions, embeddings },
      meta: { id: res.id, model: res.model, usage: usageMeta(res.usage) },
    };
  },
});
