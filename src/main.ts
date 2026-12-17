#!/usr/bin/env bun
import { loadConfig } from './config.ts';
import { log, setLogLevel } from './errors.ts';
import { serveStdio, toolCount } from './stdio.ts';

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

serveStdio(cfg);
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => process.exit(0));
}
log('info', 'server.ready', { tools: toolCount(), default_model: cfg.defaultModel });
