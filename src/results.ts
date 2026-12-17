import path from 'node:path';
import type { Config } from './config.ts';
import { ToolError } from './errors.ts';
import { extensionFor, toBase64, type MediaKind } from './io/media.ts';
import { resolveOutputPath, writeAtomic } from './io/sandbox.ts';
import type { ContentBlock } from './registry.ts';

export interface Delivered {
  /** Absolute path, when the bytes were written to disk. */
  path?: string;
  /** Inline content block, when the bytes are small enough to return directly. */
  block?: ContentBlock;
  bytes: number;
  mime: string;
}

/**
 * Resolve a caller's `save_path` inside the output sandbox, or undefined when none was given.
 * Tools call this before the paid request, so a bad path costs nothing.
 */
export const outputPath = (save: string | undefined, cfg: Config): Promise<string | undefined> =>
  save ? resolveOutputPath(save, cfg) : Promise.resolve(undefined);

/**
 * Hand generated media back to the caller. It is written to `savePath` (from
 * `outputPath`) when one is given, returned inline when small, and otherwise saved
 * under `<output root>/openrouter-output/`. Paid output is never discarded.
 */
export async function deliver(
  bytes: Uint8Array,
  mime: string,
  kind: MediaKind,
  cfg: Config,
  savePath?: string,
): Promise<Delivered> {
  const out: Delivered = { bytes: bytes.length, mime };
  // A caller who names a file wants the file, not a base64 copy of it in context as well.
  const inline = !savePath && kind !== 'video' && bytes.length <= cfg.maxInline[kind];
  if (savePath) {
    out.path = path.extname(savePath) ? savePath : `${savePath}.${extensionFor(mime)}`;
  } else if (!inline) {
    const name = `${kind}-${Bun.randomUUIDv7()}.${extensionFor(mime)}`;
    out.path = await resolveOutputPath(path.join('openrouter-output', name), cfg);
  }
  if (out.path) await writeAtomic(out.path, bytes);
  if (inline) {
    out.block = {
      type: kind as 'image' | 'audio',
      data: toBase64(bytes),
      mimeType: mime,
    };
  }
  return out;
}

/**
 * Deliver several already-paid items. One bad item must not discard the others:
 * failures are collected, and the first is returned so a caller can throw it when nothing worked.
 */
export async function deliverMany(
  items: Array<() => Promise<{ bytes: Uint8Array; mime: string }>>,
  kind: MediaKind,
  cfg: Config,
  target: (index: number, mime: string) => string | undefined,
): Promise<{ delivered: Delivered[]; failures: string[]; firstFailure?: ToolError }> {
  const outcomes = await Promise.all(
    items.map(async (load, i) => {
      try {
        const { bytes, mime } = await load();
        return {
          i,
          ok: true as const,
          value: await deliver(bytes, mime, kind, cfg, target(i, mime)),
        };
      } catch (err) {
        if (!(err instanceof ToolError)) throw err;
        return { i, ok: false as const, error: err };
      }
    }),
  );
  outcomes.sort((a, b) => a.i - b.i);
  const delivered: Delivered[] = [];
  const failures: string[] = [];
  let firstFailure: ToolError | undefined;
  for (const outcome of outcomes) {
    if (outcome.ok) {
      delivered.push(outcome.value);
    } else {
      firstFailure ??= outcome.error;
      failures.push(
        `${kind === 'image' ? 'Image' : 'Item'} ${outcome.i + 1} failed: ${outcome.error.message}`,
      );
    }
  }
  return { delivered, failures, firstFailure };
}

/** Cap text returned to the model, saying how much was cut. */
const TRUNCATION_SUFFIX = /\n\n\[truncated: \d+ more characters\]$/;
const STRUCTURED_SUFFIX = /\n\n\[structured content omitted: \d+ characters\]$/;

export function capText(text: string, cfg: Config): string {
  const max = cfg.limits.resultTextChars;
  if (text.length <= max) return text;
  const marker = text.match(TRUNCATION_SUFFIX);
  if (marker && text.length - marker[0].length === max) return text;
  if (STRUCTURED_SUFFIX.test(text) && text.length <= max + 128) return text;
  return `${text.slice(0, max)}\n\n[truncated: ${text.length - max} more characters]`;
}

/** Usage fields that are safe and useful to pass through as `_meta.usage`. */
export function usageMeta(usage: unknown): Record<string, unknown> | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(usage)) {
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
  }
  return Object.keys(out).length ? out : undefined;
}
