#!/usr/bin/env bun
/**
 * End-to-end smoke: install the `bun pm pack` tarball in a scratch dir, spawn the
 * installed `openrouter-multimodal` bin over stdio, list its tools,
 * call `validate_model` against a known-good id. Exits non-zero if
 * anything is off.
 */
import { readFileSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { spawn, execSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const { version: PKG_VERSION } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
// Set MCP_EXPECTED_TOOLS to assert an exact tool count; otherwise just require a non-empty list.
const EXPECTED_TOOLS = Number(process.env.MCP_EXPECTED_TOOLS) || null;

function resolveTarball() {
  const exact = path.join(repoRoot, `stabgan-openrouter-mcp-multimodal-${PKG_VERSION}.tgz`);
  try {
    readFileSync(exact);
    return exact;
  } catch {
    const match = readdirSync(repoRoot).find(
      (f) => f.startsWith('stabgan-openrouter-mcp-multimodal-') && f.endsWith('.tgz'),
    );
    if (!match) throw new Error(`No tarball in ${repoRoot}; run bun pm pack first`);
    return path.join(repoRoot, match);
  }
}

const scratch = path.resolve('.mcp-smoke-output/npm-install-test');
mkdirSync(scratch, { recursive: true });
const tarball = resolveTarball();
writeFileSync(path.join(scratch, 'package.json'), '{"private":true}\n');
execSync(`bun add "${tarball}"`, { stdio: 'inherit', cwd: scratch });

const bin = path.join(scratch, 'node_modules', '.bin', 'openrouter-multimodal');

const smokeEnv = {
  ...process.env,
  OPENROUTER_LOG_LEVEL: 'warn',
  OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY || 'sk-or-v1-smoke-placeholder',
};

const proc = spawn(bin, [], {
  env: smokeEnv,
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

function rpc(method, params) {
  const id = nextId++;
  return new Promise((resolve) => {
    pending.set(id, { resolve });
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

let failures = 0;
function check(name, cond, detail) {
  if (cond) {
    console.log(`✓ ${name}`);
  } else {
    console.log(`✗ ${name}: ${detail}`);
    failures += 1;
  }
}

try {
  const init = await Promise.race([
    rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'npm-smoke', version: '1.0' },
    }),
    delay(5000).then(() => ({ error: 'init timeout' })),
  ]);
  check('initialize', !init.error && init.result?.serverInfo?.version === PKG_VERSION,
    `got ${JSON.stringify(init.result?.serverInfo ?? init.error)}`);

  const list = await rpc('tools/list', {});
  const names = list.result?.tools?.map((t) => t.name) ?? [];
  check('tools/list is non-empty' + (EXPECTED_TOOLS ? ` and has ${EXPECTED_TOOLS} tools` : ''),
    names.length > 0 && (!EXPECTED_TOOLS || names.length === EXPECTED_TOOLS), `got ${names.length}: ${names.join(',')}`);

  // Every tool has annotations.
  const allAnnotated = list.result?.tools?.every((t) => t.annotations);
  check('every tool annotated', allAnnotated, 'some tool missing annotations');

  // Run validate_model (requires API key).
  if (process.env.MCP_SMOKE_LIVE === '1' && process.env.OPENROUTER_API_KEY) {
    const r = await rpc('tools/call', {
      name: 'validate_model',
      arguments: { model: 'openai/gpt-4' },
    });
    const text = r.result?.content?.[0]?.text;
    const parsed = r.result?.structuredContent ?? (text ? JSON.parse(text) : null);
    check('validate_model openai/gpt-4', parsed?.valid === true, `got ${text ?? JSON.stringify(r.result)}`);
  } else {
    console.log('⚠ skipping live validate_model (no API key)');
  }

  // Call without API key env -- should still start (we set it from parent).
  // Invalid input path.
  const bad = await rpc('tools/call', {
    name: 'chat_completion',
    arguments: { messages: [] },
  });
  check('empty messages returns INVALID_INPUT',
    bad.result?.isError && bad.result?._meta?.code === 'INVALID_INPUT',
    `got ${JSON.stringify(bad.result)}`);
} finally {
  proc.kill('SIGINT');
  await delay(200);
}

console.log(failures === 0 ? '\nNPM smoke: PASS' : `\nNPM smoke: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
