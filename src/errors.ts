/** Stable error codes. `_meta.code` on a tool error is public API. */
export const ErrorCode = {
  INVALID_INPUT: 'INVALID_INPUT',
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  UNSAFE_PATH: 'UNSAFE_PATH',
  UNSUPPORTED_FORMAT: 'UNSUPPORTED_FORMAT',
  RESOURCE_TOO_LARGE: 'RESOURCE_TOO_LARGE',
  MODEL_NOT_FOUND: 'MODEL_NOT_FOUND',
  NOT_FOUND: 'NOT_FOUND',
  RATE_LIMITED: 'RATE_LIMITED',
  CREDITS_EXHAUSTED: 'CREDITS_EXHAUSTED',
  ZDR_INCOMPATIBLE: 'ZDR_INCOMPATIBLE',
  UPSTREAM_HTTP: 'UPSTREAM_HTTP',
  UPSTREAM_TIMEOUT: 'UPSTREAM_TIMEOUT',
  UPSTREAM_REFUSED: 'UPSTREAM_REFUSED',
  /** A paid request may or may not have reached OpenRouter. Never retried automatically. */
  OUTCOME_UNKNOWN: 'OUTCOME_UNKNOWN',
  JOB_FAILED: 'JOB_FAILED',
  JOB_STILL_RUNNING: 'JOB_STILL_RUNNING',
  INTERNAL: 'INTERNAL',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export interface ErrorMeta {
  /** Safe for the caller to send the same request again. */
  retryable?: boolean;
  retry_after_seconds?: number;
  suggestions?: string[];
  upstream?: { status?: number; error_type?: string; limit_source?: string };
  [key: string]: unknown;
}

/** The one error type handlers throw. Anything else becomes INTERNAL. */
export class ToolError extends Error {
  override name = 'ToolError';
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly meta: ErrorMeta = {},
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export const invalid = (message: string, meta?: ErrorMeta): ToolError =>
  new ToolError(ErrorCode.INVALID_INPUT, message, meta);

const MAX_MESSAGE = 2048;

/** Strip credentials and inline payloads, then cap length. Applied to every outward message and log line. */
export function sanitize(message: string): string {
  const out = message
    .slice(0, MAX_MESSAGE * 4)
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/sk-or-v\d+-[\w-]+/gi, '[REDACTED]')
    .replace(/sk-[\w-]{20,}/gi, '[REDACTED]')
    .replace(/data:[^;,\s]+(?:;[^;,\s]+)*;base64,[A-Za-z0-9+/=_-]{64,}/g, '[REDACTED data-url]')
    .replace(/[A-Za-z0-9+/=_-]{256,}/g, (m) => `[REDACTED ${m.length} chars]`);
  return out.length > MAX_MESSAGE ? `${out.slice(0, MAX_MESSAGE)}…` : out;
}

export interface ErrorResult {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  isError: true;
  _meta: ErrorMeta & { code: ErrorCode };
}

export function errorResult(err: unknown): ErrorResult {
  const known = err instanceof ToolError;
  const code = known ? err.code : ErrorCode.INTERNAL;
  const message = err instanceof Error ? err.message : String(err);
  return {
    content: [{ type: 'text', text: sanitize(message) }],
    isError: true,
    _meta: { ...(known ? err.meta : {}), code },
  };
}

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
