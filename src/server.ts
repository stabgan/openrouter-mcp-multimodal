import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ErrorCode as McpErrorCode,
  ListToolsRequestSchema,
  McpError,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { realClock, type Clock } from './clock.ts';
import type { Config } from './config.ts';
import type { NetOptions } from './io/fetch-guard.ts';
import { ErrorCode, ToolError, errorResult } from './errors.ts';
import { ICONS, SERVER_ICON } from './icons.ts';
import { JobStore } from './jobs/store.ts';
import { log } from './log.ts';
import type { Ctx, Services, Tool, ToolOutput } from './registry.ts';
import { capText } from './results.ts';
import { Catalog } from './upstream/catalog.ts';
import { OpenRouter } from './upstream/client.ts';
import { VERSION } from './version.ts';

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
  const text =
    out.text === undefined ? JSON.stringify(out.data ?? {}, null, 2) : capText(out.text, cfg);
  return {
    content: [{ type: 'text', text }, ...(out.blocks ?? [])],
    ...(out.data && { structuredContent: out.data }),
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

export function createServer(tools: Tool[], services: Services): Server {
  const byName = new Map<string, Tool>();
  for (const tool of tools) {
    for (const name of [tool.name, ...(tool.aliases ?? [])]) {
      if (byName.has(name)) throw new Error(`Duplicate tool name: ${name}`);
      byName.set(name, tool);
    }
  }
  // Built once: the list never changes while the process runs.
  const listed = tools.map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: z.toJSONSchema(tool.input, { io: 'input' }) as { type: 'object' },
    annotations: {
      title: tool.title,
      readOnlyHint: tool.readOnly === true,
      destructiveHint: tool.writesFiles === true,
      openWorldHint: true,
    },
    ...(tool.icon && { icons: ICONS[tool.icon] }),
  }));

  const server = new Server(
    {
      name: 'openrouter-multimodal-server',
      version: VERSION,
      title: 'OpenRouter MCP Multimodal',
      websiteUrl: 'https://github.com/stabgan/openrouter-mcp-multimodal',
      icons: SERVER_ICON,
    },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listed }));

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const tool = byName.get(request.params.name);
    if (!tool) {
      const name = String(request.params.name).slice(0, 128);
      throw new McpError(McpErrorCode.MethodNotFound, `Unknown tool: ${name}`);
    }
    const token = request.params._meta?.progressToken;
    let sent = 0;
    const progress: Ctx['progress'] = (message, percent) => {
      if (token === undefined) return;
      sent = Math.max(sent + 1, percent ?? 0);
      void server
        .notification({
          method: 'notifications/progress',
          params: { progressToken: token, progress: sent, message },
        })
        .catch(() => {});
    };
    return callTool(tool, request.params.arguments, services, { signal: extra.signal, progress });
  });

  return server;
}
