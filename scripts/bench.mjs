#!/usr/bin/env bun
/**
 * Performance guard: median cold initialize + tools/list, bundle sizes, and
 * build time. Exits non-zero when any bound is exceeded. Override limits only
 * when changing the target deliberately:
 *   BENCH_MAX_STARTUP_MS, BENCH_MAX_ENTRY_KB, BENCH_MAX_TOTAL_KB, BENCH_MAX_BUILD_MS
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const dist = path.join(root, 'dist');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
function envNumber(name, fallback, min, integer = false) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || (integer && !Number.isInteger(value))) {
    throw new Error(`${name} must be a ${integer ? 'finite integer' : 'finite number'} >= ${min}`);
  }
  return value;
}

const MAX_STARTUP_MS = envNumber('BENCH_MAX_STARTUP_MS', 80, 0);
const MAX_ENTRY_KB = envNumber('BENCH_MAX_ENTRY_KB', 64, 0);
const MAX_TOTAL_KB = envNumber('BENCH_MAX_TOTAL_KB', 400, 0);
const MAX_BUILD_MS = envNumber('BENCH_MAX_BUILD_MS', 3000, 0);
const RUNS = envNumber('BENCH_RUNS', 12, 1, true);
const WARMUP = 2;
const BUILD_RUNS = 3;

function median(values) {
  if (values.length === 0) throw new Error('median requires at least one value');
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function runBuild() {
  const started = performance.now();
  const result = Bun.spawnSync([process.execPath, 'run', 'build'], {
    cwd: root,
    stdout: 'ignore',
    stderr: 'pipe',
  });
  const ms = performance.now() - started;
  if (result.exitCode !== 0) {
    throw new Error(`build failed: ${result.stderr.toString().trim().slice(0, 500)}`);
  }
  return ms;
}

async function measureStartup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'or-mcp-bench-'));
  const started = performance.now();
  const child = spawn(process.execPath, ['dist/index.js'], {
    cwd: root,
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter((entry) => entry[1] !== undefined)),
      OPENROUTER_API_KEY: 'sk-or-v1-bench-placeholder',
      OPENROUTER_INPUT_DIR: dir,
      OPENROUTER_OUTPUT_DIR: dir,
      OPENROUTER_STATE_DIR: path.join(dir, '.state'),
      OPENROUTER_LOG_LEVEL: 'error',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stderr.on('data', () => {});
  let buffer = '';
  let initialized = false;
  let listTimer = 0;
  let handshakeMs = 0;
  let totalMs = 0;
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('benchmark server timed out')), 10_000);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buffer += chunk;
        const parts = buffer.split('\n');
        buffer = parts.pop() ?? '';
        for (const line of parts) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          if (msg.id === 1 && !initialized) {
            if (!msg.result?.serverInfo || !msg.result?.protocolVersion) {
              clearTimeout(timer);
              reject(new Error('benchmark initialize returned an error or invalid result'));
              return;
            }
            initialized = true;
            handshakeMs = performance.now() - started;
            listTimer = performance.now();
            child.stdin.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`,
            );
          } else if (msg.id === 2) {
            if (!Array.isArray(msg.result?.tools) || msg.result.tools.length === 0) {
              clearTimeout(timer);
              reject(new Error('benchmark tools/list returned an error or no tools'));
              return;
            }
            totalMs = performance.now() - started;
            clearTimeout(timer);
            resolve();
          }
        }
      });
      child.once('exit', (code) => {
        if (!initialized || totalMs === 0) {
          clearTimeout(timer);
          reject(new Error(`benchmark server exited early with code ${code}`));
        }
      });
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-11-25',
            capabilities: {},
            clientInfo: { name: 'bench', version: '1.0' },
          },
        })}\n`,
      );
    });
  } finally {
    child.kill('SIGINT');
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (child.exitCode === null) child.kill('SIGKILL');
        resolve();
      }, 1000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    rmSync(dir, { recursive: true, force: true });
  }
  return { handshakeMs, totalMs, listMs: totalMs - listTimer + started };
}

const buildMs = [];
for (let i = 0; i < BUILD_RUNS; i++) buildMs.push(runBuild());
const buildMedian = median(buildMs);
const files = readdirSync(dist).filter((name) => name.endsWith('.js'));
const sizes = files.map((name) => ({ name, bytes: statSync(path.join(dist, name)).size }));
const entry = sizes.find((file) => file.name === 'index.js');
if (!entry) throw new Error('dist/index.js was not produced');
const totalBytes = sizes.reduce((sum, file) => sum + file.bytes, 0);

const startupRuns = [];
for (let i = 0; i < WARMUP + RUNS; i++) {
  const result = await measureStartup();
  if (i >= WARMUP) startupRuns.push(result);
}
const startupMedian = median(startupRuns.map((run) => run.totalMs));
const handshakeMedian = median(startupRuns.map((run) => run.handshakeMs));
const listMedian = median(startupRuns.map((run) => run.listMs));
const entryKB = entry.bytes / 1024;
const totalKB = totalBytes / 1024;
const report = {
  version: pkg.version,
  startup_ms: {
    median: Number(startupMedian.toFixed(1)),
    handshake: Number(handshakeMedian.toFixed(1)),
    tools_list: Number(listMedian.toFixed(1)),
  },
  bundle_kb: {
    entry: Number(entryKB.toFixed(1)),
    total: Number(totalKB.toFixed(1)),
    files: sizes.length,
  },
  build_ms: {
    median: Number(buildMedian.toFixed(1)),
    runs: buildMs.map((ms) => Number(ms.toFixed(1))),
  },
  limits: {
    startup_ms: MAX_STARTUP_MS,
    entry_kb: MAX_ENTRY_KB,
    total_kb: MAX_TOTAL_KB,
    build_ms: MAX_BUILD_MS,
  },
};
console.log(JSON.stringify(report, null, 2));
const failures = [];
if (startupMedian > MAX_STARTUP_MS)
  failures.push(`startup ${startupMedian.toFixed(1)} ms > ${MAX_STARTUP_MS}`);
if (entryKB > MAX_ENTRY_KB) failures.push(`entry ${entryKB.toFixed(1)} KB > ${MAX_ENTRY_KB}`);
if (totalKB > MAX_TOTAL_KB)
  failures.push(`total bundle ${totalKB.toFixed(1)} KB > ${MAX_TOTAL_KB}`);
if (buildMedian > MAX_BUILD_MS)
  failures.push(`build ${buildMedian.toFixed(1)} ms > ${MAX_BUILD_MS}`);
if (failures.length) {
  console.error(`Benchmark guard failed: ${failures.join('; ')}`);
  process.exit(1);
}
console.log('Benchmark guard: PASS');
