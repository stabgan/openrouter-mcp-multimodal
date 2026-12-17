import { sanitize } from './errors.ts';

type Level = 'error' | 'warn' | 'info' | 'debug';
const ORDER: Record<Level, number> = { error: 0, warn: 1, info: 2, debug: 3 };
const SECRET_KEY = /^(authorization|api[_-]?key|bearer|token|secret|password)$/i;

let threshold: Level = 'info';
export function setLogLevel(level: Level): void {
  threshold = level;
}

function scrub(value: unknown, key: string, depth: number): unknown {
  if (SECRET_KEY.test(key)) return '[REDACTED]';
  if (typeof value === 'string') return sanitize(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth <= 0) return '[depth limit]';
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => scrub(v, key, depth - 1));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v, k, depth - 1)]));
}

/** Replaceable in tests. stdout is reserved for MCP, so logs go to stderr. */
export const sink = { write: (line: string): void => void process.stderr.write(`${line}\n`) };

/** One JSON line per event on stderr. */
export function log(level: Level, msg: string, ctx?: Record<string, unknown>): void {
  if (ORDER[level] > ORDER[threshold]) return;
  const record = {
    ts: new Date().toISOString(),
    level,
    msg,
    ...(ctx && { ctx: scrub(ctx, '', 6) }),
  };
  try {
    sink.write(JSON.stringify(record));
  } catch {
    sink.write(JSON.stringify({ ts: record.ts, level, msg }));
  }
}
