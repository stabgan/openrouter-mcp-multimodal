import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { VERSION } from '../../src/version.ts';

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const expectedTools = [
  'chat_completion',
  'start_chat_completion',
  'get_chat_completion_status',
  'analyze_image',
  'generate_image',
  'analyze_audio',
  'generate_audio',
  'speech_to_text',
  'analyze_video',
  'generate_video',
  'get_video_status',
  'embed_text',
  'rerank_documents',
  'decide',
  'search_models',
  'get_model_info',
  'validate_model',
  'get_generation',
  'health_check',
];

const MP4 = Buffer.from([
  0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0, 0, 0, 0, 0x6d, 0x70, 0x34, 0x32,
  0x69, 0x73, 0x6f, 0x6d,
]);

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

let server: ReturnType<typeof Bun.serve>;
let baseUrl = '';
let videoPolls = 0;
let slowStartedResolve!: () => void;
let slowStarted: Promise<void>;
let slowAbortedResolve!: () => void;
let slowAborted: Promise<void>;

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const route = url.pathname.replace(/^\/api\/v1/, '');
      if (req.method === 'POST' && route === '/chat/completions') {
        const body = (await req.json()) as { model?: string };
        if (body.model === 'slow/test') {
          slowStartedResolve();
          return await new Promise<Response>((resolve) => {
            const abort = () => {
              slowAbortedResolve();
              resolve(new Response(null, { status: 499 }));
            };
            if (req.signal.aborted) abort();
            else req.signal.addEventListener('abort', abort, { once: true });
          });
        }
        return jsonResponse({
          id: 'gen-1',
          model: body.model ?? 'openrouter/free',
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'pong' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.0001 },
        });
      }
      if (req.method === 'POST' && route === '/videos') {
        return jsonResponse({ id: 'vid_test', status: 'pending', polling_url: null });
      }
      if (req.method === 'GET' && route === '/videos/vid_test') {
        videoPolls++;
        return jsonResponse(
          videoPolls === 1
            ? { id: 'vid_test', status: 'in_progress', progress: 40 }
            : { id: 'vid_test', status: 'completed' },
        );
      }
      if (req.method === 'GET' && route === '/videos/vid_test/content') {
        return new Response(MP4, { headers: { 'content-type': 'video/mp4' } });
      }
      return jsonResponse({ error: { message: `Unexpected ${req.method} ${route}` } }, 404);
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}/api/v1`;
});

afterAll(() => void server.stop(true));

function prepareEnv(): { dir: string; env: Record<string, string> } {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'or-mcp-compat-'));
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] =>
          entry[1] !== undefined &&
          !entry[0].startsWith('OPENROUTER_') &&
          entry[0] !== 'DEFAULT_MODEL',
      ),
    ),
    OPENROUTER_API_KEY: 'sk-or-v1-test',
    OPENROUTER_DEFAULT_MODEL: 'openrouter/free',
    OPENROUTER_BASE_URL: baseUrl,
    OPENROUTER_INPUT_DIR: dir,
    OPENROUTER_OUTPUT_DIR: dir,
    OPENROUTER_STATE_DIR: path.join(dir, '.state'),
    OPENROUTER_VIDEO_POLL_INTERVAL_MS: '1',
    OPENROUTER_LOG_LEVEL: 'error',
  };
  return { dir, env };
}

async function connectClient() {
  const { dir, env } = prepareEnv();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['dist/index.js'],
    cwd: root,
    env,
    stderr: 'pipe',
  });
  transport.stderr?.on('data', () => {});
  const client = new Client({ name: 'compat-suite', version: '1.0.0' });
  await client.connect(transport);
  return {
    client,
    transport,
    dir,
    cleanup: async () => {
      await client.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('official MCP client', () => {
  test('initialize, instructions, tools/list and a tool call round-trip', async () => {
    const session = await connectClient();
    try {
      const { client } = session;
      expect(client.getServerVersion()).toMatchObject({
        name: 'openrouter-multimodal-server',
        version: VERSION,
        title: 'OpenRouter MCP Multimodal',
      });
      expect(client.getServerCapabilities()?.tools).toBeDefined();
      expect(client.getInstructions()).toContain('search_models');
      expect(client.getInstructions()).toContain('start_chat_completion');

      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name).sort()).toEqual([...expectedTools].sort());
      for (const tool of listed.tools) {
        expect(tool.inputSchema.type).toBe('object');
        expect(tool.annotations).toBeDefined();
        expect(tool.description?.length ?? 0).toBeGreaterThan(10);
      }

      const result = await client.callTool({
        name: 'chat_completion',
        arguments: {
          model: 'openrouter/free',
          messages: [{ role: 'user', content: 'ping' }],
        },
      });
      expect(result.isError).toBeUndefined();
      expect(result.content[0]).toMatchObject({ type: 'text', text: 'pong' });
      expect((result._meta as { model?: string } | undefined)?.model).toBe('openrouter/free');

      const invalid = await client.callTool({
        name: 'chat_completion',
        arguments: { messages: [] },
      });
      expect(invalid.isError).toBe(true);
      expect((invalid._meta as { code?: string } | undefined)?.code).toBe('INVALID_INPUT');
    } finally {
      await session.cleanup();
    }
  });

  test('progress notifications flow through official SDK callTool options', async () => {
    const session = await connectClient();
    try {
      videoPolls = 0;
      const updates: Array<{ progress: number; message?: string }> = [];
      const result = await session.client.callTool(
        {
          name: 'generate_video',
          arguments: {
            prompt: 'a tiny test clip',
            model: 'test/video',
            max_wait_seconds: 3,
            save_path: 'clip.mp4',
          },
        },
        {
          timeout: 10_000,
          onprogress: (update) => updates.push(update),
        },
      );
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({
        state: 'completed',
        video_id: 'vid_test',
        mime: 'video/mp4',
      });
      expect(updates.length).toBeGreaterThan(0);
      expect(updates[0]).toMatchObject({ progress: 40 });
      expect(updates[0]?.message).toContain('vid_test');
    } finally {
      await session.cleanup();
    }
  });

  test('cancelling a call aborts the upstream request and keeps the server healthy', async () => {
    const session = await connectClient();
    slowStarted = new Promise<void>((resolve) => {
      slowStartedResolve = resolve;
    });
    slowAborted = new Promise<void>((resolve) => {
      slowAbortedResolve = resolve;
    });
    let startTimer: ReturnType<typeof setTimeout> | undefined;
    let abortTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const controller = new AbortController();
      const pending = session.client.callTool(
        {
          name: 'chat_completion',
          arguments: {
            model: 'slow/test',
            messages: [{ role: 'user', content: 'wait' }],
          },
        },
        { signal: controller.signal, timeout: 10_000 },
      );
      await Promise.race([
        slowStarted,
        new Promise((_, reject) => {
          startTimer = setTimeout(() => reject(new Error('request never started')), 5000);
        }),
      ]);
      controller.abort('test cancellation');
      await expect(pending).rejects.toBeDefined();
      await Promise.race([
        slowAborted,
        new Promise((_, reject) => {
          abortTimer = setTimeout(() => reject(new Error('upstream fetch was not aborted')), 5000);
        }),
      ]);
      const listed = await session.client.listTools();
      expect(listed.tools).toHaveLength(expectedTools.length);
    } finally {
      clearTimeout(startTimer);
      clearTimeout(abortTimer);
      await session.cleanup();
    }
  });
});

interface RawProcess {
  lines: string[];
  exit: Promise<number | null>;
  send: (chunk: string) => void;
  stop: () => Promise<void>;
}

function startRaw(): RawProcess {
  const { dir, env } = prepareEnv();
  const child = spawn(process.execPath, ['dist/index.js'], {
    cwd: root,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stderr.on('data', () => {});
  const lines: string[] = [];
  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    const parts = buffer.split('\n');
    buffer = parts.pop() ?? '';
    lines.push(...parts.filter((line) => line.length > 0));
  });
  const exit = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  return {
    lines,
    exit,
    send: (chunk) => child.stdin.write(chunk),
    stop: async () => {
      child.kill('SIGINT');
      await Promise.race([exit, new Promise((resolve) => setTimeout(resolve, 2000))]);
      if (child.exitCode === null) child.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (check()) return;
    await Bun.sleep(5);
  }
  throw new Error(`timed out waiting for ${what}`);
}

function responseById(proc: RawProcess, id: unknown) {
  return proc.lines
    .map((line) => {
      try {
        return JSON.parse(line) as { id?: unknown; jsonrpc?: string; result?: unknown };
      } catch {
        throw new Error(`stdout was not JSON-RPC: ${line}`);
      }
    })
    .find((msg) => msg.id === id);
}

describe('raw stdio malformed frames and framing fuzz', () => {
  test('reports JSON-RPC errors, ignores notifications, and survives split chunks', async () => {
    const proc = startRaw();
    try {
      proc.send('{not json}\n');
      await waitFor(() => proc.lines.length >= 1, 'parse error');
      proc.send('42\n');
      proc.send('{"jsonrpc":"2.0","id":7}\n');
      proc.send('{"jsonrpc":"2.0","id":8,"method":"nope"}\n');
      proc.send('{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{}}\n');
      proc.send('{"jsonrpc":"2.0","method":"notifications/unknown"}\n');
      proc.send(
        '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":999}}\n',
      );
      await waitFor(() => proc.lines.length >= 5, 'malformed frame responses');

      const errors = proc.lines.map(
        (line) => JSON.parse(line) as { id?: unknown; error?: { code?: number; message?: string } },
      );
      const byId = (id: unknown) => errors.find((row) => row.id === id)?.error;
      expect(byId(null)?.code).toBe(-32700);
      expect(byId(7)?.code).toBe(-32600);
      expect(byId(8)?.code).toBe(-32601);
      expect(byId(9)?.code).toBe(-32602);
      expect(errors.some((row) => row.id === undefined)).toBe(false);

      const ping = '{"jsonrpc":"2.0","id":12,"method":"ping"}';
      proc.send('   ');
      proc.send(`\r\n${ping.slice(0, 5)}`);
      proc.send(ping.slice(5, 17));
      proc.send(`${ping.slice(17)}\r\n\r\n`);
      await waitFor(() => responseById(proc, 12) !== undefined, 'split ping response');
      expect(responseById(proc, 12)?.result).toEqual({});

      proc.send(
        '{"jsonrpc":"2.0","id":13,"method":"ping"}\n{"jsonrpc":"2.0","id":14,"method":"ping"}\n',
      );
      await waitFor(
        () => responseById(proc, 13) !== undefined && responseById(proc, 14) !== undefined,
        'multi-frame response',
      );

      let state = 0x9e3779b9;
      const rand = () => {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return (state >>> 0) / 0x1_0000_0000;
      };
      const expectedPings = 40;
      let wire = '';
      for (let i = 0; i < expectedPings; i++) {
        const id = 100 + i;
        wire += `${JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' })}\n`;
      }
      for (let i = 0; i < wire.length;) {
        const n = 1 + Math.floor(rand() * 17);
        proc.send(wire.slice(i, i + n));
        i += n;
      }
      await waitFor(
        () =>
          proc.lines.length >= 8 + expectedPings &&
          responseById(proc, 100 + expectedPings - 1) !== undefined,
        'fuzzed ping responses',
      );
      for (const line of proc.lines) {
        const parsed = JSON.parse(line) as { jsonrpc?: string; id?: unknown };
        expect(parsed.jsonrpc).toBe('2.0');
        expect(parsed.id !== undefined).toBe(true);
      }
    } finally {
      await proc.stop();
    }
  });
});
