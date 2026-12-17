import { z } from 'zod';
import { ErrorCode, ToolError } from '../errors.ts';
import { defineTool } from '../registry.ts';
import { usageMeta } from '../results.ts';
import { modelId, provider, routing } from './shared.ts';

const MAX_DOCUMENTS = 1000;
const MAX_DOCUMENT_CHARS = 100_000;
const MAX_TOTAL_CHARS = 10_000_000;

interface RerankResponse {
  id?: string;
  model?: string;
  results?: Array<{ index?: unknown; relevance_score?: unknown }>;
  usage?: Record<string, unknown>;
}

export const rerankDocuments = defineTool({
  name: 'rerank_documents',
  title: 'Rerank documents',
  icon: 'rerank',
  description:
    'Order documents by relevance to a query with a rerank model. Use to pick the best passages from search or retrieval results; returns indexes into your list with scores.',
  input: z
    .object({
      query: z.string().trim().min(1).max(MAX_DOCUMENT_CHARS),
      documents: z
        .array(z.string().trim().min(1).max(MAX_DOCUMENT_CHARS))
        .min(1)
        .max(MAX_DOCUMENTS),
      model: modelId.default('cohere/rerank-v3.5'),
      top_n: z
        .number()
        .int()
        .min(1)
        .max(MAX_DOCUMENTS)
        .optional()
        .describe('Return only the best n.'),
      provider,
    })
    .refine(
      (a) => a.query.length + a.documents.reduce((n, d) => n + d.length, 0) <= MAX_TOTAL_CHARS,
      {
        message: `Query and documents hold more than ${MAX_TOTAL_CHARS} characters.`,
      },
    ),
  async handler(args, ctx) {
    const res = await ctx.or.json<RerankResponse>('paid', '/rerank', {
      signal: ctx.signal,
      timeoutMs: 120_000,
      body: {
        model: args.model,
        query: args.query,
        documents: args.documents,
        top_n: args.top_n,
        ...routing(args.provider, ctx.cfg),
      },
    });
    const raw = res.results ?? [];
    const results = raw.slice(0, args.documents.length).map((r) => {
      const { index, relevance_score: score } = r;
      if (
        typeof index !== 'number' ||
        !Number.isInteger(index) ||
        index < 0 ||
        index >= args.documents.length ||
        typeof score !== 'number' ||
        !Number.isFinite(score)
      ) {
        throw new ToolError(
          ErrorCode.UPSTREAM_HTTP,
          `Rerank returned a malformed result (index ${String(index)}, score ${String(score)}).`,
        );
      }
      return { index, score };
    });
    if (results.length === 0) {
      throw new ToolError(ErrorCode.UPSTREAM_HTTP, 'Rerank returned no results.');
    }
    results.sort((a, b) => b.score - a.score);
    const lines = results.map(
      (r, i) =>
        `${i + 1}. [${r.index}] ${r.score.toFixed(4)}  ${args.documents[r.index]!.slice(0, 80).replace(/\s+/g, ' ')}`,
    );
    return {
      text: lines.join('\n'),
      data: { model: res.model ?? args.model, results },
      meta: { id: res.id, model: res.model ?? args.model, usage: usageMeta(res.usage) },
    };
  },
});

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_DEPTH = 32;

/** First prototype-pollution key found anywhere in `value`, or a depth notice. Fails closed. */
function unsafeKey(value: unknown, depth = 0): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  if (depth > MAX_DEPTH) return `nesting deeper than ${MAX_DEPTH}`;
  for (const [key, child] of Array.isArray(value) ? value.entries() : Object.entries(value)) {
    if (UNSAFE_KEYS.has(String(key))) return `key "${String(key)}"`;
    const found = unsafeKey(child, depth + 1);
    if (found) return found;
  }
  return undefined;
}

// Zod silently drops `__proto__`, so the scan runs on the raw input, before parsing.
const rejectUnsafe = (value: unknown, ctx: z.RefinementCtx): unknown => {
  const found = unsafeKey(value);
  if (found) ctx.addIssue({ code: 'custom', message: `Contains an unsafe ${found}.` });
  return value;
};

const MAX_QUESTIONS_CHARS = 1_000_000;
const MAX_STATE_CHARS = 100_000;
const text = z.string().max(10_000);

const question = z.looseObject({
  // Not an enum: new question types are added upstream without notice.
  type: z
    .string()
    .min(1)
    .max(64)
    .describe('noul (yes/no), choice, score, box, or an extract_* type.'),
  instructions: text.optional(),
  criteria: z
    .union([
      z.array(text).max(100),
      z.record(z.string().max(256), z.union([text, z.number(), z.boolean(), z.null()])),
    ])
    .optional()
    .describe(
      'noul/choice: {option: meaning}. score: ordered level descriptions. extract_*: settings.',
    ),
});

const questions = z.preprocess(
  rejectUnsafe,
  z
    .record(z.string().min(1).max(256), question)
    .refine((q) => Object.keys(q).length >= 1 && Object.keys(q).length <= 50, {
      message: 'Between 1 and 50 questions.',
    })
    .refine((q) => JSON.stringify(q).length <= MAX_QUESTIONS_CHARS, {
      message: `Questions hold more than ${MAX_QUESTIONS_CHARS} characters.`,
    }),
);

const state = z.preprocess(
  rejectUnsafe,
  z
    .union([
      z.string().max(MAX_STATE_CHARS),
      z.record(z.string().max(256), z.unknown()),
      z.array(z.unknown()).max(1000),
    ])
    .refine((s) => JSON.stringify(s).length <= MAX_STATE_CHARS, {
      message: `State is larger than ${MAX_STATE_CHARS} characters.`,
    }),
);

const pct = (p: number): string => `${(p * 100).toFixed(1)}%`;

/** One line per answer. Keyed on the answer's shape, so new question types still render. */
function summarize(name: string, answer: unknown): string {
  const a = (answer && typeof answer === 'object' ? answer : {}) as Record<string, unknown>;
  if (typeof a.noul === 'number')
    return `${name}: ${a.noul >= 0.5 ? 'YES' : 'NO'} (P(yes)=${pct(a.noul)})`;
  if (a.choice && typeof a.choice === 'object') {
    const top = Object.entries(a.choice).filter(
      (e): e is [string, number] => typeof e[1] === 'number',
    );
    top.sort((x, y) => y[1] - x[1]);
    if (top[0]) return `${name}: ${top[0][0]} (P=${pct(top[0][1])})`;
  }
  if (Array.isArray(a.score) && a.score.length > 0) {
    const levels = a.score.map(Number);
    const best = levels.indexOf(Math.max(...levels));
    return `${name}: level ${best + 1} of ${levels.length} (P=${pct(levels[best]!)})`;
  }
  if ('value' in a) return `${name}: ${JSON.stringify(a.value)}`;
  return `${name}: ${JSON.stringify(answer).slice(0, 200)}`;
}

interface DecisionsResponse {
  id?: string;
  model?: string;
  answers?: Record<string, unknown>;
  truncated?: boolean;
  usage?: Record<string, unknown>;
}

export const decide = defineTool({
  name: 'decide',
  title: 'Decide',
  icon: 'decide',
  description:
    'Get calibrated probabilities instead of prose: yes/no (noul), pick-one (choice), rubric score, or typed extraction (extract_*) over text you pass in state. Use for classification, triage and gating decisions.',
  input: z.object({
    questions,
    state: state.optional().describe('The text or JSON the questions are about.'),
    model: modelId.default('typesafe/jev-1.13'),
  }),
  async handler(args, ctx) {
    const res = await ctx.or.json<DecisionsResponse>('paid', '/decisions', {
      signal: ctx.signal,
      body: { model: args.model, questions: args.questions, state: args.state },
    });
    const answers = res.answers;
    if (!answers || typeof answers !== 'object' || Object.keys(answers).length === 0) {
      throw new ToolError(ErrorCode.UPSTREAM_HTTP, 'The decisions API returned no answers.');
    }
    const lines = Object.entries(answers)
      .slice(0, Object.keys(args.questions).length)
      .map(([name, answer]) => summarize(name, answer));
    return {
      text: lines.join('\n'),
      data: { answers, ...(res.truncated && { truncated: true }) },
      meta: { id: res.id, model: res.model ?? args.model, usage: usageMeta(res.usage) },
    };
  },
});
