import { mkdtempSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Clock } from '../src/clock.ts';
import { loadConfig, type Config } from '../src/config.ts';
import type { NetOptions } from '../src/io/fetch-guard.ts';
import { sink } from '../src/log.ts';
import type { Services, Tool } from '../src/registry.ts';
import { callTool, createServices } from '../src/server.ts';

/** Captured log lines, so tests stay quiet and can assert on logging. */
export const logs: string[] = [];
sink.write = (line) => void logs.push(line);

export interface Recorded {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: unknown;
}

type Reply = Response | Error | ((req: Recorded) => Response | Promise<Response>);

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

/**
 * A stand-in for OpenRouter. Queue replies per "METHOD /path"; every request is
 * recorded. An unqueued request fails the test, so no test can reach the network.
 */
export class FakeOpenRouter {
  readonly requests: Recorded[] = [];
  private readonly routes = new Map<string, Reply[]>();

  /** Queue replies for a route. The last reply repeats. */
  on(route: string, ...replies: Reply[]): this {
    this.routes.set(route, replies);
    return this;
  }

  count(route: string): number {
    return this.requests.filter((r) => `${r.method} ${r.path}` === route).length;
  }

  last(route: string): Recorded {
    const hit = this.requests.findLast((r) => `${r.method} ${r.path}` === route);
    if (!hit) throw new Error(`No request to ${route}`);
    return hit;
  }

  readonly fetch = (async (
    input: Request | URL | string,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const text = typeof init?.body === 'string' ? init.body : undefined;
    const req: Recorded = {
      method: init?.method ?? 'GET',
      path: url.pathname.replace(/^\/api\/v1/, ''),
      query: Object.fromEntries(url.searchParams),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: text ? JSON.parse(text) : undefined,
    };
    this.requests.push(req);
    const queue = this.routes.get(`${req.method} ${req.path}`);
    if (!queue?.length) throw new Error(`FakeOpenRouter: unexpected ${req.method} ${req.path}`);
    const reply = queue.length > 1 ? queue.shift()! : queue[0]!;
    if (reply instanceof Error) throw reply;
    return typeof reply === 'function' ? reply(req) : (reply.clone() as unknown as Response);
  }) as unknown as typeof fetch;
}

export interface Harness {
  fake: FakeOpenRouter;
  services: Services;
  cfg: Config;
  /** A fresh temp directory used as both input and output root. */
  dir: string;
  call(tool: Tool, args?: unknown): Promise<CallToolResult>;
}

/** Retries and polls return at once, and time is the real clock's. */
export const instantClock: Clock = { sleep: async () => {}, now: () => Date.now() };

export function harness(
  env: Record<string, string> = {},
  opts: { clock?: Clock; net?: NetOptions } = {},
): Harness {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'or-mcp-')));
  const cfg = loadConfig(
    {
      OPENROUTER_API_KEY: 'sk-or-v1-test',
      OPENROUTER_OUTPUT_DIR: dir,
      OPENROUTER_STATE_DIR: path.join(dir, '.state'),
      ...env,
    },
    dir,
  );
  const fake = new FakeOpenRouter();
  const services = createServices(cfg, fake.fetch, opts.clock ?? instantClock, opts.net);
  return { fake, services, cfg, dir, call: (tool, args) => callTool(tool, args, services) };
}

export const textOf = (r: CallToolResult): string =>
  r.content.map((c) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n');

export const codeOf = (r: CallToolResult): unknown => r._meta?.code;
