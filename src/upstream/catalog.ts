import { promises as fs } from 'node:fs';
import path from 'node:path';
import { writeAtomic } from '../io/sandbox.ts';
import { parseJson, type OpenRouter } from './client.ts';

export interface Model {
  id: string;
  name?: string;
  description?: string;
  context_length?: number;
  is_open_weight?: boolean;
  architecture?: { input_modalities?: string[]; output_modalities?: string[] };
  pricing?: Record<string, unknown>;
  supported_parameters?: string[];
  expiration_date?: string | null;
  [key: string]: unknown;
}

export interface ModelQuery {
  query?: string;
  provider?: string;
  input?: string[];
  output?: string[];
  free?: boolean;
  min_context_length?: number;
  supported_parameters?: string[];
  is_open_weight?: boolean;
}

/**
 * Suffixes that change routing, not which catalog entry is used. `:free` and
 * `:batch` are separate catalog entries with their own pricing, so they stay.
 */
const ROUTING_SUFFIX = /:(nitro|floor|exacto|online|tee)$/i;

/** Drop every trailing routing suffix: `a/b:free:nitro` → `a/b:free`. */
export function catalogId(id: string): string {
  let out = id.trim();
  while (ROUTING_SUFFIX.test(out)) out = out.replace(ROUTING_SUFFIX, '');
  return out;
}

const RETRY_MS = 60_000;
const MAX_CACHE_BYTES = 32 * 1024 * 1024;
/** Ignore a saved timestamp further in the future than this (a clock change or a hand-edited file). */
const MAX_CLOCK_SKEW_MS = 60_000;

/**
 * In-memory model catalog: lazy, refreshed at most once per TTL, stale copy kept on failure.
 * When `cachePath` is given the last successful copy is persisted there and loaded on the
 * next process start, so a fresh server answers catalog calls without a network round trip.
 */
export class Catalog {
  /** Keyed by lowercase id. A Map, so `constructor` or `__proto__` is never a model. */
  private byId = new Map<string, Model>();
  private sorted: Model[] = [];
  private loadedAt = 0;
  private retryAt = 0;
  private inflight: Promise<void> | null = null;
  private fileLoad?: Promise<void>;
  /** True when an older copy is being served while a refresh runs or after one failed. */
  stale = false;

  constructor(
    private readonly or: OpenRouter,
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
    private readonly cachePath?: string,
  ) {}

  get size(): number {
    return this.byId.size;
  }
  get ageMs(): number | null {
    return this.loadedAt ? this.now() - this.loadedAt : null;
  }

  private setModels(models: Model[]): void {
    this.byId = new Map(models.map((m) => [m.id.toLowerCase(), m]));
    this.sorted = [...this.byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  private async loadFile(): Promise<void> {
    if (!this.cachePath) return;
    try {
      const file = Bun.file(this.cachePath);
      if (!(await file.exists()) || file.size > MAX_CACHE_BYTES) return;
      const parsed = parseJson(await file.text()) as { savedAt?: unknown; models?: unknown };
      if (typeof parsed.savedAt !== 'number' || !Number.isFinite(parsed.savedAt)) return;
      if (parsed.savedAt > this.now() + MAX_CLOCK_SKEW_MS || !Array.isArray(parsed.models)) return;
      const models = parsed.models.filter(
        (m): m is Model =>
          !!m &&
          typeof m === 'object' &&
          typeof (m as { id?: unknown }).id === 'string' &&
          (m as { id: string }).id.length > 0,
      );
      if (!models.length) return;
      this.setModels(models);
      this.loadedAt = parsed.savedAt;
    } catch {
      // A corrupt or unreadable cache is ignored; the normal refresh replaces it.
    }
  }

  private async saveFile(): Promise<void> {
    if (!this.cachePath) return;
    try {
      await fs.mkdir(path.dirname(this.cachePath), { recursive: true, mode: 0o700 });
      await writeAtomic(
        this.cachePath,
        JSON.stringify({ savedAt: this.loadedAt, models: [...this.byId.values()] }),
      );
    } catch {
      // Caching is best-effort; a read-only state directory must not fail the tool call.
    }
  }

  /** Fetch every page. Returns whether the in-memory copy changed. */
  private async refresh(): Promise<boolean> {
    const models: Model[] = [];
    // Without `output_modalities=all` the endpoint omits speech, transcription, rerank and embedding models.
    let next: string | null = '/models?output_modalities=all';
    for (let page = 0; next && page < 20; page++) {
      const body: { data?: Model[]; links?: { next?: string | null } } = await this.or.json(
        'read',
        next,
      );
      for (const m of body.data ?? []) if (typeof m?.id === 'string') models.push(m);
      next = body.links?.next ?? null;
    }
    if (models.length === 0 && this.byId.size > 0) return false; // an empty answer never replaces real data
    this.setModels(models);
    return true;
  }

  private startRefresh(): Promise<void> {
    if (this.inflight) return this.inflight;
    this.inflight = this.refresh()
      .then(async (changed) => {
        this.loadedAt = this.now();
        this.stale = false;
        this.retryAt = 0;
        if (changed) await this.saveFile();
      })
      .catch((err: unknown) => {
        if (!this.loadedAt) throw err;
        this.stale = true;
        this.retryAt = this.now() + RETRY_MS;
      })
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  /** Make sure a usable copy is loaded. Concurrent callers share one refresh. */
  async ensure(): Promise<void> {
    await (this.fileLoad ??= this.loadFile());
    const now = this.now();
    if (this.loadedAt && now - this.loadedAt < this.ttlMs) return;
    if (this.loadedAt) {
      // Stale-while-revalidate: serve the old copy while one background refresh runs.
      if (now >= this.retryAt) {
        this.stale = true;
        void this.startRefresh();
      }
      return;
    }
    await this.startRefresh();
  }

  /** Output modalities of a model, loading the catalog first. Undefined when the model is unknown. */
  async outputs(id: string): Promise<string[] | undefined> {
    await this.ensure();
    return this.get(id)?.architecture?.output_modalities;
  }

  /** Prefer a priced variant, stripping routing suffixes one at a time only on a miss. */
  get(id: string): Model | undefined {
    let key = id.trim().toLowerCase();
    while (true) {
      const record = this.byId.get(key);
      if (record || !ROUTING_SUFFIX.test(key)) return record;
      key = key.replace(ROUTING_SUFFIX, '');
    }
  }

  search(q: ModelQuery, offset = 0, limit = 10): { total: number; models: Model[] } {
    const text = q.query?.trim().toLowerCase();
    const terms = text ? [text] : [];
    if (text && !this.byId.has(text)) {
      const base = catalogId(text);
      if (base && base !== text) terms.push(base);
    }
    const provider = q.provider?.trim().toLowerCase().replace(/\/+$/, '');
    const matches = this.sorted.filter((m) => {
      const id = m.id.toLowerCase();
      if (terms.length && !terms.some((t) => id.includes(t) || m.name?.toLowerCase().includes(t)))
        return false;
      if (provider && !id.startsWith(`${provider}/`)) return false;
      if (q.free && !id.endsWith(':free')) return false;
      if (q.min_context_length && (m.context_length ?? 0) < q.min_context_length) return false;
      if (q.is_open_weight !== undefined && m.is_open_weight !== q.is_open_weight) return false;
      if (q.supported_parameters?.some((p) => !m.supported_parameters?.includes(p))) return false;
      const inputs = m.architecture?.input_modalities ?? [];
      const outputs = m.architecture?.output_modalities ?? [];
      return (
        (q.input ?? []).every((x) => inputs.includes(x)) &&
        (q.output ?? []).every((x) => outputs.includes(x))
      );
    });
    return { total: matches.length, models: matches.slice(offset, offset + limit) };
  }
}
