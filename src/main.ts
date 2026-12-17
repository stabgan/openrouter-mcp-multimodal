#!/usr/bin/env bun
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config.ts';
import { log, setLogLevel } from './log.ts';
import { createServer, createServices } from './server.ts';
import { tools } from './tools/index.ts';

function fatal(kind: string, err: unknown): never {
  log('error', 'fatal', {
    kind,
    err: err instanceof Error ? (err.stack ?? err.message) : String(err),
  });
  process.exit(1);
}
process.on('uncaughtException', (err) => fatal('uncaughtException', err));
process.on('unhandledRejection', (err) => fatal('unhandledRejection', err));

let cfg;
try {
  cfg = loadConfig();
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
setLogLevel(cfg.logLevel);

const server = createServer(tools, createServices(cfg));
server.onerror = (err) => log('error', 'mcp.error', { err: String(err) });

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => void server.close().finally(() => process.exit(0)));
}

await server.connect(new StdioServerTransport());
log('info', 'server.ready', { tools: tools.length, default_model: cfg.defaultModel });
