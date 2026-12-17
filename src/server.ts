import path from 'node:path';
import type { z } from 'zod';
import type { Config } from './config.ts';
import type { NetOptions } from './io/fetch-guard.ts';
import { ErrorCode, ToolError, errorResult } from './errors.ts';
import { JobStore } from './jobs/store.ts';
import { log } from './errors.ts';
import type { CallToolResult, Ctx, Services, Tool, ToolOutput } from './registry.ts';
import { capText } from './results.ts';
import { Catalog } from './upstream/catalog.ts';
import { OpenRouter, realClock, type Clock } from './upstream/client.ts';

export function createServices(
  cfg: Config,
  fetchImpl?: typeof fetch,
  clock: Clock = realClock,
  net: NetOptions = {},
): Services {
  const or = new OpenRouter({
    apiKey: cfg.apiKey,
    baseUrl: cfg.baseUrl,
    sessionBudgetUsd: cfg.sessionBudgetUsd,
    fetch: fetchImpl,
    clock,
  });
  return {
    cfg,
    or,
    catalog: new Catalog(or, cfg.catalogTtlMs, undefined, path.join(cfg.stateDir, 'catalog.json')),
    jobs: new JobStore(`${cfg.stateDir}/jobs`),
    clock,
    net,
  };
}

/** One line per issue, e.g. `messages.0.role: Invalid option`. */
function describe(error: z.ZodError): string {
  return error.issues
    .slice(0, 8)
    .map((i) => `${i.path.join('.') || 'arguments'}: ${i.message}`)
    .join('; ');
}

function toResult(out: ToolOutput, cfg: Config): CallToolResult {
  const limit = cfg.limits.resultTextChars;
  const base = out.text === undefined ? JSON.stringify(out.data ?? {}, null, 2) : out.text;
  const structured = out.data === undefined ? undefined : JSON.stringify(out.data);
  const keepStructured = structured !== undefined && structured.length <= limit;
  const text =
    capText(base, cfg) +
    (structured !== undefined && !keepStructured
      ? `\n\n[structured content omitted: ${structured.length} characters]`
      : '');
  return {
    content: [{ type: 'text', text }, ...(out.blocks ?? [])],
    ...(out.data !== undefined && keepStructured && { structuredContent: out.data }),
    ...(out.meta && { _meta: out.meta }),
  };
}

/** Rename a former argument name to its canonical one, unless the canonical one is given. */
function applyAliases(raw: unknown, aliases: Tool['fieldAliases']): unknown {
  if (!aliases || !raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const args = { ...(raw as Record<string, unknown>) };
  for (const [old, canonical] of Object.entries(aliases)) {
    if (args[canonical] === undefined && old in args) args[canonical] = args[old];
    delete args[old];
  }
  return args;
}

/** Validate, run and time one tool call. Every failure becomes a tool error with a stable code. */
export async function callTool(
  tool: Tool,
  rawArgs: unknown,
  services: Services,
  extra: { signal?: AbortSignal; progress?: Ctx['progress'] } = {},
): Promise<CallToolResult> {
  const started = performance.now();
  let code = 'OK';
  try {
    const parsed = tool.input.safeParse(applyAliases(rawArgs ?? {}, tool.fieldAliases));
    if (!parsed.success) throw new ToolError(ErrorCode.INVALID_INPUT, describe(parsed.error));
    const ctx: Ctx = {
      ...services,
      signal: extra.signal ?? new AbortController().signal,
      progress: extra.progress ?? (() => {}),
    };
    return toResult(await tool.handler(parsed.data, ctx), services.cfg);
  } catch (err) {
    const result = errorResult(err);
    code = result._meta.code;
    if (!(err instanceof ToolError))
      log('error', 'tool.crashed', { tool: tool.name, err: String(err) });
    return result;
  } finally {
    log('info', 'tool.call', {
      tool: tool.name,
      code,
      ms: Math.round(performance.now() - started),
      spent_usd: Number(services.or.spentUsd.toFixed(6)),
    });
  }
}
