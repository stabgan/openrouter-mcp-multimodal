#!/usr/bin/env bun
/**
 * Optional live smoke against real OpenRouter. Run manually with a strict
 * session budget: only a free chat model, capped at 32 output tokens, with the
 * server refusing any paid call once $0.02 has been spent.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const apiKey = process.env.OPENROUTER_API_KEY;
if (!apiKey) {
  console.error('OPENROUTER_API_KEY is required for the live smoke.');
  process.exit(2);
}
const rawBudget = process.env.OPENROUTER_SMOKE_BUDGET_USD;
const budgetUsd = rawBudget === undefined || rawBudget === '' ? 0.02 : Number(rawBudget);
if (!Number.isFinite(budgetUsd) || budgetUsd <= 0 || budgetUsd > 0.02) {
  console.error('OPENROUTER_SMOKE_BUDGET_USD must be > 0 and <= 0.02.');
  process.exit(2);
}

const dir = mkdtempSync(path.join(os.tmpdir(), 'or-mcp-live-'));
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['dist/index.js'],
  cwd: root,
  env: {
    ...Object.fromEntries(Object.entries(process.env).filter((entry) => entry[1] !== undefined)),
    OPENROUTER_API_KEY: apiKey,
    OPENROUTER_SESSION_BUDGET_USD: String(budgetUsd),
    OPENROUTER_DEFAULT_MODEL: 'openrouter/free',
    OPENROUTER_MAX_TOKENS: '32',
    OPENROUTER_INPUT_DIR: dir,
    OPENROUTER_OUTPUT_DIR: dir,
    OPENROUTER_STATE_DIR: path.join(dir, '.state'),
    OPENROUTER_LOG_LEVEL: 'warn',
  },
  stderr: 'pipe',
});
transport.stderr?.on('data', (chunk) => process.stderr.write(chunk));

let failed = false;
const client = new Client({ name: 'live-smoke', version: '1.0.0' });
try {
  await client.connect(transport);
  console.log(
    `Connected to ${client.getServerVersion()?.name} ${client.getServerVersion()?.version}`,
  );

  const validated = await client.callTool({
    name: 'validate_model',
    arguments: { model: 'openrouter/free' },
  });
  if (validated.isError || validated.structuredContent?.valid !== true) {
    throw new Error(`validate_model failed: ${JSON.stringify(validated)}`);
  }
  console.log('✓ validate_model (no spend)');

  const chat = await client.callTool(
    {
      name: 'chat_completion',
      arguments: {
        model: 'openrouter/free',
        messages: [{ role: 'user', content: 'Reply with one short word.' }],
        max_tokens: 32,
      },
    },
    { timeout: 60_000 },
  );
  if (chat.isError) {
    throw new Error(
      `chat_completion failed: ${chat.content?.[0]?.text ?? JSON.stringify(chat._meta)}`,
    );
  }
  const text = chat.content?.find((block) => block.type === 'text')?.text?.trim();
  if (!text) throw new Error('chat_completion returned no text');
  const cost = chat._meta?.usage?.cost;
  if (typeof cost !== 'number') throw new Error('Live response omitted usage.cost');
  if (!Number.isFinite(cost) || cost > budgetUsd) {
    throw new Error(`live call cost $${cost} exceeded the $${budgetUsd} cap`);
  }
  console.log(`OK chat_completion via openrouter/free ($${cost.toFixed(6)}, ${chat._meta.usage.total_tokens ?? 'unknown'} tokens)`);
  console.log(`Live smoke: PASS (session cap $${budgetUsd})`);
} catch (err) {
  failed = true;
  console.error(`Live smoke: FAIL — ${err instanceof Error ? err.message : String(err)}`);
} finally {
  await client.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
