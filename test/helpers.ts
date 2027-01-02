import { mkdtempSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import type { CallToolResult } from '../src/registry.ts';
export type { CallToolResult };
import type { Clock } from '../src/upstream/client.ts';
import { loadConfig, type Config } from '../src/config.ts';
import type { NetOptions } from '../src/io/fetch-guard.ts';
import { sink } from '../src/errors.ts';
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
  // Match fs.promises.realpath in the sandbox, including Windows 8.3 temp paths.
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'or-mcp-')));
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

/** A valid PNG of flat colour, built from raw chunks because Bun.Image cannot take raw pixels. */
export function makePng(width = 32, height = 32, shade = 120): Uint8Array {
  const chunk = (type: string, data: Uint8Array): Buffer => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(Bun.hash.crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, shade)]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', new Uint8Array()),
  ]);
}
