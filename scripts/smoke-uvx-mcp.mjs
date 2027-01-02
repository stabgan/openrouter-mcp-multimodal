#!/usr/bin/env bun
/**
 * End-to-end uvx smoke: run the PyPI/git Python launcher, verify MCP stdio.
 * Requires `uvx` and `bun`/`bunx` on PATH (the launcher execs the npm server with bunx).
 */
import { readFileSync, readdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { version: PKG_VERSION } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
// Set MCP_EXPECTED_TOOLS to assert an exact tool count; otherwise just require a non-empty list.
const EXPECTED_TOOLS = Number(process.env.MCP_EXPECTED_TOOLS) || null;

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

const useLocal = process.env.MCP_UVX_LOCAL === '1';
const useGit = process.env.MCP_UVX_FROM_GIT === '1';

function localNpmTarballSpec() {
  const prefix = `stabgan-openrouter-mcp-multimodal-${PKG_VERSION}.tgz`;
  const inRoot = path.join(repoRoot, prefix);
  try {
    readFileSync(inRoot);
    return inRoot;
  } catch {
    // Never fall back to another tarball: testing a stale artifact silently passes the wrong build.
    const stale = readdirSync(repoRoot).filter(
      (f) => f.startsWith('stabgan-openrouter-mcp-multimodal-') && f.endsWith('.tgz'),
    );
    throw new Error(
      `Missing ${prefix} in ${repoRoot}; run bun pm pack first.` +
        (stale.length ? ` Stale tarballs present: ${stale.join(', ')}` : ''),
    );
  }
}

const uvxArgs = useLocal
  ? ['--no-cache', '--from', './python', 'mcp-server-openrouter-multimodal']
  : useGit
    ? [
        '--from',
        'git+https://github.com/stabgan/openrouter-mcp-multimodal#subdirectory=python',
        'mcp-server-openrouter-multimodal',
      ]
    : ['mcp-server-openrouter-multimodal'];

const npmSpecOverride = useLocal
  ? localNpmTarballSpec()
  : process.env.OPENROUTER_MCP_NPM_SPEC?.trim();

const proc = spawn('uvx', uvxArgs, {
  env: {
    ...process.env,
    OPENROUTER_LOG_LEVEL: 'warn',
    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY || 'sk-or-v1-smoke-placeholder',
    ...(npmSpecOverride ? { OPENROUTER_MCP_NPM_SPEC: npmSpecOverride } : {}),
    ...(process.env.OPENROUTER_MCP_NPM_VERSION
      ? { OPENROUTER_MCP_NPM_VERSION: process.env.OPENROUTER_MCP_NPM_VERSION }
      : {}),
  },
  stdio: ['pipe', 'pipe', 'pipe'],
});
proc.stderr.on('data', (c) => process.stderr.write(c));

let buf = '';
const pending = new Map();
let nextId = 1;
proc.stdout.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  const lines = buf.split('\n');
  buf = lines.pop() ?? '';
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id).resolve(msg);
        pending.delete(msg.id);
      }
    } catch {
      /* ignore */
    }
  }
});

let stopped = false;
function stopPending(reason) {
  stopped = true;
  for (const { resolve } of pending.values()) resolve({ error: reason });
  pending.clear();
}
proc.once('error', (err) => stopPending(err.message));
proc.once('close', (code) => stopPending(`uvx exited with code ${code}`));

function rpc(method, params) {
  if (stopped) return Promise.reject(new Error('uvx is no longer running'));
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(method + ' timed out'));
    }, 30_000);
    pending.set(id, { resolve: (message) => {
      clearTimeout(timer);
      resolve(message);
    } });
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log(`✓ ${name}`);
  else {
    console.log(`✗ ${name}: ${detail}`);
    failures += 1;
  }
}

try {
  const init = await rpc('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'uvx-smoke', version: '1.0' },
  });
  check('initialize', !init.error && init.result?.serverInfo?.version === PKG_VERSION,
    `got ${JSON.stringify(init.result?.serverInfo ?? init.error)}`);

  if (init.error) throw new Error(JSON.stringify(init.error));

  const list = await rpc('tools/list', {});
  const names = list.result?.tools?.map((t) => t.name) ?? [];
  check('tools/list is non-empty' + (EXPECTED_TOOLS ? ` and has ${EXPECTED_TOOLS} tools` : ''),
    names.length > 0 && (!EXPECTED_TOOLS || names.length === EXPECTED_TOOLS), `got ${names.length}: ${names.join(',')}`);
  if (process.env.MCP_SMOKE_LIVE === '1' && process.env.OPENROUTER_API_KEY) {
    const r = await rpc('tools/call', {
      name: 'validate_model',
      arguments: { model: 'openai/gpt-4' },
    });
    const parsed =
      r.result?.structuredContent ??
      (r.result?.content?.[0]?.text ? JSON.parse(r.result.content[0].text) : null);
    check('validate_model openai/gpt-4', parsed?.valid === true, `got ${JSON.stringify(r.result)}`);
  }

  const bad = await rpc('tools/call', {
    name: 'chat_completion',
    arguments: { messages: [] },
  });
  check('INVALID_INPUT path works',
    bad.result?.isError && bad.result?._meta?.code === 'INVALID_INPUT',
    `got ${JSON.stringify(bad.result)}`);
} finally {
  proc.kill('SIGTERM');
  await delay(500);
}

console.log(failures === 0 ? '\nuvx smoke: PASS' : `\nuvx smoke: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
