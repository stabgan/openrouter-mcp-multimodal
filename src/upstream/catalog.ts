import type { OpenRouter } from './client.ts';

export interface Model {
  id: string;
  name?: string;
  description?: string;
  context_length?: number;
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
}

/**
 * Suffixes that change routing, not which catalog entry is used. `:free` and
 * `:batch` are separate catalog entries with their own pricing, so they stay.
 */
const ROUTING_SUFFIX = /:(nitro|floor|exacto|online)$/i;

/** Drop every trailing routing suffix: `a/b:free:nitro` → `a/b:free`. */
export function catalogId(id: string): string {
  let out = id.trim();
  while (ROUTING_SUFFIX.test(out)) out = out.replace(ROUTING_SUFFIX, '');
  return out;
}

/** In-memory model catalog: lazy, refreshed at most once per TTL, stale copy kept on failure. */
export class Catalog {
  /** Keyed by lowercase id. A Map, so `constructor` or `__proto__` is never a model. */
  private byId = new Map<string, Model>();
  private sorted: Model[] = [];
  private loadedAt = 0;
  private retryAt = 0;
  private inflight: Promise<void> | null = null;
  /** True when the last refresh failed and an older copy is being served. */
  stale = false;

  constructor(
    private readonly or: OpenRouter,
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  get size(): number {
    return this.byId.size;
  }
  get ageMs(): number | null {
    return this.loadedAt ? this.now() - this.loadedAt : null;
  }

  private async refresh(): Promise<void> {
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
    if (models.length === 0 && this.byId.size > 0) return; // an empty answer never replaces real data
    this.byId = new Map(models.map((m) => [m.id.toLowerCase(), m]));
    this.sorted = [...this.byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Make sure a usable copy is loaded. Concurrent callers share one refresh. */
  async ensure(): Promise<void> {
    const now = this.now();
    if (this.loadedAt && now - this.loadedAt < this.ttlMs) return;
    if (this.loadedAt && now < this.retryAt) return; // a recent refresh failed; keep serving the old copy
    this.inflight ??= this.refresh()
      .then(() => {
        this.loadedAt = this.now();
        this.stale = false;
      })
      .catch((err: unknown) => {
        if (!this.loadedAt) throw err;
        this.stale = true;
        this.retryAt = this.now() + 60_000;
      })
      .finally(() => {
        this.inflight = null;
      });
    await this.inflight;
  }

  /** Output modalities of a model, loading the catalog first. Undefined when the model is unknown. */
  async outputs(id: string): Promise<string[] | undefined> {
    await this.ensure();
    return this.get(id)?.architecture?.output_modalities;
  }

  /** Exact, then case-insensitive, lookup with routing suffixes removed. */
  get(id: string): Model | undefined {
    return this.byId.get(catalogId(id).toLowerCase());
  }

  search(q: ModelQuery, offset = 0, limit = 10): { total: number; models: Model[] } {
    const text = q.query?.trim().toLowerCase();
    const terms = text ? [text, catalogId(text)] : [];
    const provider = q.provider?.trim().toLowerCase().replace(/\/+$/, '');
    const matches = this.sorted.filter((m) => {
      const id = m.id.toLowerCase();
      if (terms.length && !terms.some((t) => id.includes(t) || m.name?.toLowerCase().includes(t)))
        return false;
      if (provider && !id.startsWith(`${provider}/`)) return false;
      if (q.free && !id.endsWith(':free')) return false;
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
