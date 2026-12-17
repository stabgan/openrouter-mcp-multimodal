import { ErrorCode, ToolError, sanitize, type ErrorMeta } from '../errors.ts';
import { VERSION } from '../version.ts';

/**
 * What a failed request may have cost decides whether it is retried:
 * - `read`: idempotent GET. Retried on any transient failure.
 * - `download`: idempotent binary GET. Same.
 * - `paid`: a POST that bills on success (chat, embeddings, images, speech).
 * - `submit`: a POST that starts a billed job (video, batch).
 * OpenRouter has no idempotency key for `paid` or `submit`, so those are retried
 * only when the request provably was not accepted: a 429, or a connection that
 * failed before any byte was sent. A 5xx (even with Retry-After) is ambiguous
 * and is never retried for those classes.
 */
export type EndpointClass = 'read' | 'download' | 'paid' | 'submit';

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'DELETE';
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxBytes?: number;
  /** Job-status bodies carry an `error` field for failed jobs; do not treat it as a failed request. */
  allowErrorField?: boolean;
}

export interface ClientOptions {
  apiKey: string;
  baseUrl: string;
  sessionBudgetUsd?: number;
  fetch?: typeof fetch;
  clock?: Clock;
}

/** Time as the server sees it, so tests can run waits and retries without waiting. */
export interface Clock {
  sleep(ms: number): Promise<unknown>;
  now(): number;
}

export const realClock: Clock = { sleep: (ms) => Bun.sleep(ms), now: () => Date.now() };

/** Cheap pre-check for the `__proto__` guard; also matches the escaped spelling `\\u005f_proto__`. */
const MAYBE_PROTO = /__proto__|\\u005f/i;

/** Parse JSON from an upstream or cache boundary without accepting `__proto__` keys. */
export function parseJson(raw: string): unknown {
  return MAYBE_PROTO.test(raw)
    ? JSON.parse(raw, (key, value) => (key === '__proto__' ? undefined : value))
    : JSON.parse(raw);
}

const MiB = 1024 * 1024;
const utf8 = new TextDecoder();
const DEFAULT_TIMEOUT: Record<EndpointClass, number> = {
  read: 20_000,
  download: 120_000,
  paid: 300_000,
  submit: 60_000,
};
const MAX_RETRIES = 2;
const MAX_RETRY_AFTER_MS = 30_000;
const MAX_SSE_LINE_CHARS = 1 * MiB;
const MAX_SSE_BYTES = 64 * MiB;

/** Connection failed before any byte of the request was sent. */
const NOT_SENT = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ConnectionRefused',
  'FailedToOpenSocket',
]);

function embeddedError(
  data: unknown,
  path: string,
  allowErrorField?: boolean,
): ToolError | undefined {
  if (allowErrorField) return undefined;
  const embedded = errorBody(data);
  if (!embedded) return undefined;
  const status = typeof embedded.code === 'number' ? embedded.code : 502;
  return upstreamError(status, embedded, path);
}

function retryAfterMs(headers: Headers): number | undefined {
  const raw = headers.get('retry-after');
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

function backoff(attempt: number, hint: number | undefined): number {
  const jittered = 400 * 2 ** attempt * (0.5 + Math.random());
  return Math.min(Math.max(jittered, hint ?? 0), MAX_RETRY_AFTER_MS);
}

async function readCapped(res: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length'));
  if (declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new ToolError(
      ErrorCode.RESOURCE_TOO_LARGE,
      `Response is ${declared} bytes; the limit is ${maxBytes}.`,
    );
  }
  if (!res.body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.byteLength;
    if (total > maxBytes) {
      await res.body.cancel().catch(() => {});
      throw new ToolError(ErrorCode.RESOURCE_TOO_LARGE, `Response exceeds ${maxBytes} bytes.`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

interface UpstreamErrorBody {
  message?: string;
  code?: number | string;
  metadata?: { error_type?: string; limit_source?: string; [k: string]: unknown };
}

function errorBody(json: unknown): UpstreamErrorBody | undefined {
  if (!json || typeof json !== 'object') return undefined;
  const err = (json as { error?: unknown }).error;
  if (typeof err === 'string' && err) return { message: err };
  if (err && typeof err === 'object') return err as UpstreamErrorBody;
  return undefined;
}

/** Map an upstream failure to one stable code. Status decides; the message only refines 404. */
export function upstreamError(
  status: number,
  body: UpstreamErrorBody | undefined,
  label: string,
  retryAfter?: number,
): ToolError {
  const detail = body?.message ? sanitize(String(body.message)) : `HTTP ${status}`;
  const meta: ErrorMeta = {
    upstream: {
      status,
      ...(body?.metadata?.error_type && { error_type: body.metadata.error_type }),
      ...(body?.metadata?.limit_source && { limit_source: body.metadata.limit_source }),
    },
  };
  if (retryAfter !== undefined) meta.retry_after_seconds = Math.ceil(retryAfter / 1000);

  let code: ErrorCode;
  switch (status) {
    case 401:
      code = ErrorCode.INVALID_CREDENTIALS;
      meta.suggestions = ['Check OPENROUTER_API_KEY'];
      break;
    case 402:
      code = ErrorCode.CREDITS_EXHAUSTED;
      meta.retryable = retryAfter !== undefined;
      break;
    case 403:
      code = ErrorCode.UPSTREAM_REFUSED;
      break;
    case 404:
      code = /model|endpoints? found/i.test(detail)
        ? ErrorCode.MODEL_NOT_FOUND
        : ErrorCode.NOT_FOUND;
      if (code === ErrorCode.MODEL_NOT_FOUND)
        meta.suggestions = ['Use search_models to find a valid id'];
      break;
    case 413:
      code = ErrorCode.RESOURCE_TOO_LARGE;
      break;
    case 429:
      code = ErrorCode.RATE_LIMITED;
      meta.retryable = true;
      break;
    case 408:
    case 504:
    case 524:
      code = ErrorCode.UPSTREAM_TIMEOUT;
      break;
    default:
      code = ErrorCode.UPSTREAM_HTTP;
  }
  return new ToolError(code, `${label}: ${detail}`, meta);
}

/** The only place the server talks to OpenRouter, and the only layer that retries. */
export class OpenRouter {
  private spent = 0;
  private readonly charged = new Set<string>();
  private readonly pendingSubmits = new Set<string>();
  private readonly fetchImpl: typeof fetch;
  private readonly clock: Clock;
  private readonly origin: string;
  /** Serializes paid calls while a session budget is configured so concurrent calls see settled spend. */
  private paidGate: Promise<void> = Promise.resolve();

  constructor(private readonly opts: ClientOptions) {
    this.fetchImpl = opts.fetch ?? fetch;
    this.clock = opts.clock ?? realClock;
    this.origin = new URL(opts.baseUrl).origin;
  }

  /** USD reported by upstream `usage.cost` in this process. */
  get spentUsd(): number {
    return this.spent;
  }

  /** Add a reported cost to the total. Returns whether there was one to add. */
  private account(usage: unknown): boolean {
    const cost = (usage as { cost?: unknown } | null | undefined)?.cost;
    if (typeof cost !== 'number' || !Number.isFinite(cost) || cost <= 0) return false;
    this.spent += cost;
    return true;
  }

  /**
   * Count a cost learned from a poll, once per key. Billed calls are counted as they
   * return; a poll repeats the same cost every time, so it is never counted on its own.
   */
  charge(key: string, cost: unknown): void {
    if (this.charged.has(key)) return;
    if (this.account({ cost })) {
      this.charged.add(key);
      this.pendingSubmits.delete(key);
    }
  }

  /** Remember a submitted video job whose cost is not known until it is collected or fails. */
  markPending(key: string): void {
    this.pendingSubmits.add(key);
  }

  clearPending(key: string): void {
    this.pendingSubmits.delete(key);
  }

  /**
   * Wait for any earlier paid call to settle its spend before starting a new paid one.
   * With a session budget set, concurrent paid calls must not all check the same stale
   * spent value; with no budget configured they run concurrently as before.
   */
  private async acquireBudgetSlot(): Promise<(() => void) | null> {
    if (!((this.opts.sessionBudgetUsd ?? 0) > 0)) return null;
    const previous = this.paidGate;
    let release!: () => void;
    this.paidGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    return release;
  }

  private async withBudget<T>(cls: EndpointClass, work: () => Promise<T>): Promise<T> {
    if (cls === 'read' || cls === 'download') return work();
    const release = await this.acquireBudgetSlot();
    try {
      return await work();
    } finally {
      release?.();
    }
  }

  private url(path: string, query?: RequestOptions['query']): URL {
    const url = /^https?:\/\//.test(path) ? new URL(path) : new URL(this.opts.baseUrl + path);
    // The key is only ever sent to OpenRouter itself.
    if (url.origin !== this.origin) {
      throw new ToolError(ErrorCode.INTERNAL, 'Refusing to send credentials to another origin.');
    }
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    return url;
  }

  /** Whether an absolute URL targets the configured OpenRouter origin. */
  sameOrigin(url: string): boolean {
    try {
      return new URL(url).origin === this.origin;
    } catch {
      return false;
    }
  }

  private async send(cls: EndpointClass, path: string, o: RequestOptions): Promise<Response> {
    const idempotent = cls === 'read' || cls === 'download';
    const method = o.method ?? (o.body === undefined ? 'GET' : 'POST');
    const label = `${method} ${path.replace(/\?.*/, '')}`;
    const budget = this.opts.sessionBudgetUsd ?? 0;
    if (!idempotent && budget > 0 && (this.spentUsd >= budget || this.pendingSubmits.size > 0)) {
      throw new ToolError(
        ErrorCode.CREDITS_EXHAUSTED,
        this.pendingSubmits.size > 0
          ? 'A submitted video job is not collected yet; its cost must be accounted before another paid call. Collect or cancel it first.'
          : `Session budget of $${budget} reached ($${this.spentUsd.toFixed(4)} spent). Raise OPENROUTER_SESSION_BUDGET_USD to continue.`,
      );
    }
    const url = this.url(path, o.query);
    const timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT[cls];
    const init: RequestInit = {
      method,
      headers: {
        ...(o.body !== undefined && { 'Content-Type': 'application/json' }),
        ...o.headers,
        Authorization: `Bearer ${this.opts.apiKey}`,
        'HTTP-Referer': 'https://github.com/stabgan/openrouter-mcp-multimodal',
        'X-OpenRouter-Title': 'openrouter-mcp-multimodal',
        'User-Agent': `openrouter-mcp-multimodal/${VERSION}`,
      },
      ...(o.body !== undefined && { body: JSON.stringify(o.body) }),
    };

    for (let attempt = 0; ; attempt++) {
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = o.signal ? AbortSignal.any([timeout, o.signal]) : timeout;
      let res: Response;
      try {
        res = await this.fetchImpl(url, { ...init, signal });
      } catch (err) {
        if (o.signal?.aborted) {
          throw new ToolError(ErrorCode.UPSTREAM_TIMEOUT, `${label}: cancelled by the client.`);
        }
        const notSent = NOT_SENT.has((err as { code?: string })?.code ?? '');
        if ((idempotent || notSent) && attempt < MAX_RETRIES) {
          await this.clock.sleep(backoff(attempt, undefined));
          continue;
        }
        const why = timeout.aborted ? `no response within ${timeoutMs} ms` : 'network error';
        if (idempotent || notSent) {
          throw new ToolError(
            ErrorCode.UPSTREAM_TIMEOUT,
            `${label}: ${why}.`,
            { retryable: true },
            { cause: err },
          );
        }
        // The request may have been accepted and billed. Sending it again is the caller's decision.
        throw new ToolError(
          cls === 'submit' ? ErrorCode.OUTCOME_UNKNOWN : ErrorCode.UPSTREAM_TIMEOUT,
          `${label}: ${why}. The request may still have been processed and billed; it was not retried.`,
          { retryable: false, outcome: 'unknown' },
          { cause: err },
        );
      }
      if (res.ok) return res;

      const wait = retryAfterMs(res.headers);
      // Idempotent calls retry any transient status. A paid or submit POST retries
      // only a 429, which proves the request was rejected before being processed;
      // a 5xx may have been accepted and billed, so it surfaces without a retry.
      const transient = idempotent
        ? res.status === 408 || res.status === 429 || res.status >= 500
        : res.status === 429;
      if (transient && attempt < MAX_RETRIES && (wait ?? 0) <= MAX_RETRY_AFTER_MS) {
        await res.body?.cancel().catch(() => {});
        await this.clock.sleep(backoff(attempt, wait));
        continue;
      }
      let json: unknown;
      try {
        json = parseJson(utf8.decode(await readCapped(res, 64 * 1024)));
      } catch {
        json = undefined;
      }
      const failure = upstreamError(res.status, errorBody(json), label, wait);
      if (!idempotent && res.status !== 429 && (res.status >= 500 || res.status === 408)) {
        const { retry_after_seconds: _retry, ...meta } = failure.meta;
        throw new ToolError(
          failure.code,
          `${failure.message} The request may have been accepted and billed; it was not retried.`,
          { ...meta, retryable: false, outcome: 'unknown' },
          { cause: failure },
        );
      }
      throw failure;
    }
  }

  /** JSON request. Billed calls add their reported `usage.cost` to the session total. */
  async json<T = Record<string, unknown>>(
    cls: EndpointClass,
    path: string,
    o: RequestOptions = {},
  ): Promise<T> {
    return this.withBudget(cls, async () => {
      const res = await this.send(cls, path, o);
      const raw = utf8.decode(await readCapped(res, o.maxBytes ?? 50 * MiB));
      let data: unknown;
      try {
        data = parseJson(raw);
      } catch {
        throw new ToolError(
          ErrorCode.UPSTREAM_HTTP,
          `${path}: response was not JSON: ${sanitize(raw.slice(0, 200))}`,
        );
      }
      const embedded = embeddedError(data, path, o.allowErrorField);
      if (embedded) throw embedded;
      if (cls === 'submit') {
        const d = data as { id?: unknown; usage?: unknown } | null;
        const id = typeof d?.id === 'string' && d.id ? d.id : undefined;
        const cost = (d?.usage as { cost?: unknown } | undefined)?.cost;
        if (id) {
          this.charge(id, cost);
          if (!this.charged.has(id)) this.pendingSubmits.add(id);
        } else if (typeof cost === 'number' && Number.isFinite(cost) && cost > 0) {
          this.charge(`invalid_video_${Bun.randomUUIDv7()}`, cost);
        } else {
          this.pendingSubmits.add(`invalid_video_${Bun.randomUUIDv7()}`);
        }
      } else if (cls !== 'read') {
        this.account((data as { usage?: unknown } | null)?.usage);
      }
      return data as T;
    });
  }

  /** Text body (transcripts in srt/vtt/text form). */
  async text(cls: EndpointClass, path: string, o: RequestOptions = {}): Promise<string> {
    return this.withBudget(cls, async () => {
      const res = await this.send(cls, path, o);
      return utf8.decode(await readCapped(res, o.maxBytes ?? 50 * MiB));
    });
  }

  /** Binary body with a byte cap. */
  async bytes(
    cls: EndpointClass,
    path: string,
    o: RequestOptions & { maxBytes: number },
  ): Promise<{ bytes: Uint8Array; contentType: string | null }> {
    return this.withBudget(cls, async () => {
      const res = await this.send(cls, path, o);
      return {
        bytes: await readCapped(res, o.maxBytes),
        contentType: res.headers.get('content-type'),
      };
    });
  }

  /** Server-sent events from a streaming POST. Yields each parsed `data:` payload. */
  async *sse(path: string, o: RequestOptions = {}): AsyncGenerator<Record<string, unknown>> {
    const release = await this.acquireBudgetSlot();
    try {
      const res = await this.send('paid', path, {
        ...o,
        headers: { ...o.headers, Accept: 'text/event-stream' },
      });
      if (!res.body) return;
      const decoder = new TextDecoder();
      let buffer = '';
      let total = 0;
      for await (const chunk of res.body) {
        total += chunk.byteLength;
        if (total > MAX_SSE_BYTES) {
          await res.body.cancel().catch(() => {});
          throw new ToolError(
            ErrorCode.RESOURCE_TOO_LARGE,
            `Streamed response exceeded ${MAX_SSE_BYTES} bytes.`,
          );
        }
        buffer += decoder.decode(chunk, { stream: true });
        if (buffer.length > MAX_SSE_LINE_CHARS && !buffer.includes('\n')) {
          await res.body.cancel().catch(() => {});
          throw new ToolError(
            ErrorCode.RESOURCE_TOO_LARGE,
            `Streamed event exceeded ${MAX_SSE_LINE_CHARS} characters.`,
          );
        }
        let newline: number;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (payload === '[DONE]') return;
          let event: Record<string, unknown>;
          try {
            event = parseJson(payload) as Record<string, unknown>;
          } catch {
            continue;
          }
          const embedded = embeddedError(event, path);
          if (embedded) throw embedded;
          this.account((event as { usage?: unknown }).usage);
          yield event;
        }
      }
    } finally {
      release?.();
    }
  }
}
