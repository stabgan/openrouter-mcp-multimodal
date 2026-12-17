import { promises as fs } from 'node:fs';
import path from 'node:path';
import { ErrorCode, ToolError } from '../errors.ts';
import { writeAtomic } from '../io/sandbox.ts';
import { parseJson } from '../upstream/client.ts';
import { log } from '../errors.ts';

export const JOB_STATES = [
  'running',
  'completed',
  'failed',
  'cancelled',
  'outcome_unknown',
] as const;
export type JobState = (typeof JOB_STATES)[number];
const JOB_STATE_SET = new Set<string>(JOB_STATES);

export interface JobRecord {
  id: string;
  state: JobState;
  created_at: string;
  updated_at: string;
  /** The process running the job. Only the owner writes while the job is running. */
  owner: { pid: number; boot: string };
  /** The owner renews this while it is alive. Past it, a running job is presumed dead. */
  lease_until: number;
  /** What was asked, for the caller's reference (model, tool). Never the prompt. */
  request: Record<string, unknown>;
  result?: { text?: string; data?: Record<string, unknown>; meta?: Record<string, unknown> };
  error?: { code: string; message: string };
}

const ID = /^chat_[A-Za-z0-9_-]{1,128}$/;
const LEASE_MS = 60_000;
const HEARTBEAT_MS = 20_000;
const RETENTION_MS = 7 * 24 * 3600_000;
const MAX_RUNNING = 20;
const MAX_FILE_BYTES = 8 * 1024 * 1024;

/**
 * Async chat jobs, one JSON file per job in a per-user state directory.
 *
 * Disk is the source of truth, written by rename so a reader never sees a torn
 * file. A job whose owner died is reported as `outcome_unknown` and is never run
 * again: the request may have completed upstream and been billed.
 */
export class JobStore {
  private readonly boot = Bun.randomUUIDv7();
  private readonly running = new Map<string, { record: JobRecord; abort: AbortController }>();
  private readonly finishing = new Set<string>();
  private readonly writeQueues = new Map<string, Promise<void>>();
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private swept = false;
  private dirReady = false;

  constructor(
    private readonly dir: string,
    private readonly now: () => number = Date.now,
  ) {}

  private file(id: string): string {
    if (!ID.test(id)) throw new ToolError(ErrorCode.INVALID_INPUT, 'Invalid job_id.');
    return path.join(this.dir, `${id}.json`);
  }

  private writeNow(record: JobRecord): Promise<void> {
    record.updated_at = new Date(this.now()).toISOString();
    if (!this.dirReady) {
      return fs.mkdir(this.dir, { recursive: true, mode: 0o700 }).then(() => {
        this.dirReady = true;
        return writeAtomic(this.file(record.id), JSON.stringify(record));
      });
    }
    return writeAtomic(this.file(record.id), JSON.stringify(record));
  }

  /** Serialize writes per job so an older heartbeat snapshot cannot overwrite a final state. */
  private write(record: JobRecord): Promise<void> {
    const id = record.id;
    const previous = this.writeQueues.get(id) ?? Promise.resolve();
    const write = previous.catch(() => {}).then(() => this.writeNow(record));
    this.writeQueues.set(id, write);
    void write
      .finally(() => {
        if (this.writeQueues.get(id) === write) this.writeQueues.delete(id);
      })
      .catch(() => {});
    return write;
  }

  /** Delete finished jobs older than the retention period. Runs once per process. */
  private async sweep(): Promise<void> {
    if (this.swept) return;
    this.swept = true;
    const names = await fs.readdir(this.dir).catch(() => [] as string[]);
    await Promise.all(
      names.map(async (name) => {
        const full = path.join(this.dir, name);
        const stat = await fs.stat(full).catch(() => null);
        if (stat && this.now() - stat.mtimeMs > RETENTION_MS) await fs.rm(full, { force: true });
      }),
    );
  }

  /**
   * Start `work` in the background and return its job record at once.
   * `work` receives a signal that aborts when the job is cancelled.
   */
  async start(
    request: Record<string, unknown>,
    work: (signal: AbortSignal) => Promise<NonNullable<JobRecord['result']>>,
  ): Promise<JobRecord> {
    if (this.running.size >= MAX_RUNNING) {
      throw new ToolError(
        ErrorCode.RATE_LIMITED,
        `${MAX_RUNNING} jobs are already running in this session. Wait for one to finish.`,
        { retryable: true },
      );
    }
    void this.sweep().catch(() => {});
    const at = new Date(this.now()).toISOString();
    const record: JobRecord = {
      id: `chat_${Bun.randomUUIDv7()}`,
      state: 'running',
      created_at: at,
      updated_at: at,
      owner: { pid: process.pid, boot: this.boot },
      lease_until: this.now() + LEASE_MS,
      request,
    };
    const abort = new AbortController();
    // The cap check and reservation are one synchronous step, before any await.
    this.running.set(record.id, { record, abort });
    try {
      await this.write(record);
    } catch (err) {
      this.running.delete(record.id);
      this.stopHeartbeatIfIdle();
      throw err;
    }
    this.heartbeat ??= setInterval(() => void this.renew(), HEARTBEAT_MS);
    this.heartbeat.unref?.();

    void work(abort.signal)
      .then((result) => this.finish(record, { state: 'completed', result }))
      .catch((err: unknown) =>
        this.finish(record, {
          state: abort.signal.aborted ? 'cancelled' : 'failed',
          error: {
            code: err instanceof ToolError ? err.code : ErrorCode.INTERNAL,
            message: err instanceof Error ? err.message : String(err),
          },
        }),
      );
    return record;
  }

  private stopHeartbeatIfIdle(): void {
    if (this.running.size === 0 && this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
  }

  private async finish(record: JobRecord, patch: Partial<JobRecord>): Promise<void> {
    this.finishing.add(record.id);
    // Persist a final copy before making it visible in memory, so another process
    // never reads a stale running file after this one has reported the job finished.
    const final: JobRecord = { ...record, ...patch };
    try {
      await this.write(final).catch((err: unknown) =>
        log('error', 'job.persist_failed', { job_id: record.id, err: String(err) }),
      );
    } finally {
      Object.assign(record, final);
      this.running.delete(record.id);
      this.finishing.delete(record.id);
      this.stopHeartbeatIfIdle();
    }
  }

  private async renew(): Promise<void> {
    for (const [id, { record }] of this.running) {
      if (this.finishing.has(id)) continue;
      record.lease_until = this.now() + LEASE_MS;
      await this.write(record).catch(() => {});
    }
  }

  /** Read a job. A running job whose owner is gone becomes `outcome_unknown`. */
  async get(id: string): Promise<JobRecord | null> {
    const mine = this.running.get(id);
    if (mine) return mine.record;
    const file = Bun.file(this.file(id));
    if (!(await file.exists()) || file.size > MAX_FILE_BYTES) return null;
    let record: JobRecord;
    try {
      record = parseJson(await file.text()) as JobRecord;
    } catch {
      return null;
    }
    if (record?.id !== id || !record.state) return null;
    if (!JOB_STATE_SET.has(record.state)) return null;
    if (
      record.state === 'running' &&
      !(typeof record.lease_until === 'number' && record.lease_until >= this.now())
    ) {
      const latestFile = Bun.file(this.file(id));
      if ((await latestFile.exists()) && latestFile.size <= MAX_FILE_BYTES) {
        let latest: JobRecord | null = null;
        try {
          latest = parseJson(await latestFile.text()) as JobRecord;
        } catch {
          // A corrupt re-read leaves latest null and falls through to recovery.
        }
        if (
          latest &&
          latest.id === id &&
          JOB_STATE_SET.has(latest.state) &&
          (latest.state !== 'running' ||
            latest.updated_at !== record.updated_at ||
            latest.lease_until !== record.lease_until)
        ) {
          return latest;
        }
      }
      record.state = 'outcome_unknown';
      record.error = {
        code: ErrorCode.OUTCOME_UNKNOWN,
        message:
          'The server process running this job stopped before it finished. The request may have been billed. Start it again if you still need the result.',
      };
      await this.write(record).catch(() => {});
    }
    return record;
  }

  /** Abort a job this process is running. Upstream may still bill for it. */
  cancel(id: string): boolean {
    const mine = this.running.get(id);
    mine?.abort.abort();
    return Boolean(mine);
  }

  get runningCount(): number {
    return this.running.size;
  }
}
