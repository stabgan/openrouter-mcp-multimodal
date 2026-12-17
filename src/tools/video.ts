import { z } from 'zod';
import { ErrorCode, ToolError } from '../errors.ts';
import { imagePart, loadMedia, optimizeImage, sniff, videoPart } from '../io/media.ts';
import { defineTool, type Ctx, type ToolOutput } from '../registry.ts';
import { deliver, outputPath, usageMeta } from '../results.ts';
import {
  chatComplete,
  mediaSource,
  modelId,
  provider,
  responseMeta,
  routing,
  savePath,
} from './shared.ts';

/** Polls that fail in a row before giving up. Each poll is already retried by the client. */
const MAX_POLL_FAILURES = 5;
/** Failures that say nothing about the job itself, so the next poll may succeed. */
const TRANSIENT = new Set<string>([
  ErrorCode.UPSTREAM_TIMEOUT,
  ErrorCode.UPSTREAM_HTTP,
  ErrorCode.RATE_LIMITED,
]);
const FAILED = new Set(['failed', 'cancelled', 'canceled', 'expired']);

interface VideoJob {
  id?: string;
  status?: string;
  polling_url?: string;
  progress?: number;
  error?: { message?: string } | string;
  usage?: unknown;
}

const jobPath = (id: string): string => `/videos/${encodeURIComponent(id)}`;

/** Count a completed job's cost. `charge` is idempotent per video id. */
function chargeJob(ctx: Ctx, id: string, job: VideoJob): void {
  ctx.or.charge(id, (job.usage as { cost?: unknown } | undefined)?.cost);
}

/** Keep a poll failure's code, message and meta, and attach the paid job id. */
function pollError(id: string, err: unknown): ToolError {
  if (err instanceof ToolError) {
    return new ToolError(err.code, err.message, { ...err.meta, video_id: id }, { cause: err });
  }
  return new ToolError(
    ErrorCode.INTERNAL,
    err instanceof Error ? err.message : String(err),
    { video_id: id },
    { cause: err },
  );
}

export const analyzeVideo = defineTool({
  name: 'analyze_video',
  title: 'Analyze video',
  icon: 'video',
  fieldAliases: { video_path: 'video' },
  description:
    'Answer a question about a video with a video-capable model. Use for scene/action understanding, description and Q&A; video accepts a sandboxed path, http(s) URL or data URL. Use generate_video to create video.',
  input: z.object({
    video: mediaSource(150_000_000).describe('Path, URL or data URL.'),
    question: z.string().max(100_000).optional(),
    model: modelId.optional(),
    max_tokens: z.number().int().min(1).max(200_000).optional(),
    provider,
  }),
  async handler(args, ctx) {
    const media = await loadMedia(args.video, 'video', ctx);
    const model = args.model ?? ctx.cfg.models.video;
    const { res, text } = await chatComplete(ctx, {
      model,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: args.question || 'Describe what happens in this video, step by step.',
            },
            videoPart(media),
          ],
        },
      ],
      max_tokens: args.max_tokens,
      provider: args.provider,
      requireText: true,
    });
    return {
      text,
      meta: responseMeta(res, model),
    };
  },
});

const videoId = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9_-]+$/, 'Letters, digits, "_" and "-" only.');

const running = (id: string, job: VideoJob, why: string): ToolOutput => {
  const status = String(job.status ?? 'pending').slice(0, 64);
  const progress =
    typeof job.progress === 'number' && Number.isFinite(job.progress) ? job.progress : undefined;
  return {
    text: `Video job ${id} is still running (${status}${progress !== undefined ? `, ${progress}%` : ''}). ${why} It is billed whether or not you collect it: call get_video_status with video_id "${id}" later to download it.`,
    data: { state: 'running', video_id: id, status, ...(progress !== undefined && { progress }) },
    meta: { id },
  };
};

/** Poll once. A foreign-host `polling_url` is ignored: the key is only sent to OpenRouter. */
function pollOnce(ctx: Ctx, id: string, pollingUrl?: string): Promise<VideoJob> {
  const sameOrigin = pollingUrl !== undefined && ctx.or.sameOrigin(pollingUrl);
  return ctx.or.json<VideoJob>('read', sameOrigin ? pollingUrl : jobPath(id), {
    signal: ctx.signal,
    allowErrorField: true,
  });
}

/** Throws for a failed job, returns whether the job is completed. */
function isDone(job: VideoJob, id: string, ctx?: Pick<Ctx, 'or'>): boolean {
  const status = String(job.status ?? '').toLowerCase();
  if (status === 'completed') return true;
  if (FAILED.has(status)) {
    ctx?.or.charge(id, (job.usage as { cost?: unknown } | undefined)?.cost);
    const reason = typeof job.error === 'string' ? job.error : job.error?.message;
    throw new ToolError(
      ErrorCode.JOB_FAILED,
      `Video job ${id} ${status}: ${reason ?? 'no reason given'}`,
      {
        video_id: id,
      },
    );
  }
  return false;
}

/** Poll until the job completes or the budget runs out. Returns the last status seen. */
async function waitForJob(ctx: Ctx, id: string, pollingUrl: string | undefined, budgetMs: number) {
  const interval = ctx.cfg.videoPollMs;
  const started = ctx.clock.now();
  let job: VideoJob = { id, status: 'pending' };
  let failures = 0;
  while (ctx.clock.now() - started < budgetMs) {
    await ctx.clock.sleep(Math.min(interval, budgetMs - (ctx.clock.now() - started)));
    if (ctx.signal.aborted) {
      throw new ToolError(
        ErrorCode.UPSTREAM_TIMEOUT,
        `Cancelled while waiting. Video job ${id} keeps running upstream; use get_video_status.`,
        { video_id: id },
      );
    }
    try {
      job = await pollOnce(ctx, id, pollingUrl);
      failures = 0;
    } catch (err) {
      // Auth, 404 and the like say the job cannot be polled at all: stop at once,
      // keeping the paid job id so the caller can still recover it.
      if (!(err instanceof ToolError) || !TRANSIENT.has(err.code) || ctx.signal.aborted) {
        ctx.or.clearPending(id);
        throw pollError(id, err);
      }
      if (++failures < MAX_POLL_FAILURES) continue;
      throw new ToolError(
        err.code,
        `Polling video job ${id} failed ${failures} times in a row (${err.message}). The job may still be running and billed; try get_video_status.`,
        { ...err.meta, video_id: id, retryable: true },
        { cause: err },
      );
    }
    ctx.progress(
      `Video ${id}: ${job.status}`,
      typeof job.progress === 'number' ? job.progress : undefined,
    );
    if (isDone(job, id, ctx)) {
      chargeJob(ctx, id, job);
      return { job, done: true };
    }
  }
  return { job, done: false };
}

async function collect(ctx: Ctx, id: string, job: VideoJob, save?: string): Promise<ToolOutput> {
  // A completed job is billed upstream whether or not its download or save succeeds.
  chargeJob(ctx, id, job);
  const maxBytes = ctx.cfg.limits.generatedVideoBytes;
  const { bytes, contentType } = await ctx.or.bytes('download', `${jobPath(id)}/content`, {
    query: { index: 0 },
    maxBytes,
    signal: ctx.signal,
  });
  // A CDN error page can arrive as 200 text/html; never save it as a video.
  const declared = contentType?.split(';')[0]?.trim().toLowerCase();
  const mime = sniff(bytes) ?? (declared?.startsWith('video/') ? declared : undefined);
  if (!mime) {
    throw new ToolError(
      ErrorCode.UPSTREAM_HTTP,
      `Video ${id} download was not a video (${declared ?? 'unknown type'}, ${bytes.length} bytes). Try get_video_status again shortly.`,
      { video_id: id, retryable: true },
    );
  }
  const out = await deliver(bytes, mime, 'video', ctx.cfg, save);
  return {
    text: `Video saved to ${out.path} (${out.bytes} bytes, ${out.mime}).`,
    data: { state: 'completed', video_id: id, path: out.path, bytes: out.bytes, mime: out.mime },
    meta: { id, usage: usageMeta((job.usage as Record<string, unknown> | undefined) ?? undefined) },
  };
}

export const generateVideo = defineTool({
  name: 'generate_video',
  aliases: ['generate_video_from_image'],
  title: 'Generate video',
  icon: 'video',
  writesFiles: true,
  fieldAliases: { first_frame_image: 'image', last_frame_image: 'last_image' },
  description:
    'Submit a text-to-video or image-to-video job (billed on submission). Waits up to max_wait_seconds then returns video_id for get_video_status if still running; wait=false returns immediately. Use save_path to save the final file.',
  input: z.object({
    prompt: z.string().min(1).max(100_000),
    model: modelId.optional(),
    image: mediaSource(150_000_000).optional().describe('First frame: path, URL or data URL.'),
    last_image: mediaSource(150_000_000).optional().describe('Last frame.'),
    duration: z.number().int().min(1).max(300).optional().describe('Seconds.'),
    resolution: z.string().max(32).optional().describe('For example "720p" or "1080p".'),
    aspect_ratio: z.string().max(32).optional().describe('For example "16:9".'),
    seed: z.number().int().optional(),
    wait: z
      .boolean()
      .default(true)
      .describe('Wait for the result. If false, return the job id at once.'),
    max_wait_seconds: z.number().int().min(1).max(1800).default(600),
    provider,
    save_path: savePath,
  }),
  async handler(args, ctx) {
    const save = await outputPath(args.save_path, ctx.cfg);
    const frames: Array<ReturnType<typeof imagePart> & { frame_type: string }> = [];
    for (const [frame_type, src] of [
      ['first_frame', args.image],
      ['last_frame', args.last_image],
    ] as const) {
      if (!src) continue;
      const img = await optimizeImage(await loadMedia(src, 'image', ctx), ctx.cfg);
      frames.push({ ...imagePart(img), frame_type });
    }
    const model = args.model ?? ctx.cfg.models.videoGen;
    // A failed or ambiguous submit surfaces as is: the client never resubmits a billed job.
    const job = await ctx.or.json<VideoJob>('submit', '/videos', {
      signal: ctx.signal,
      body: {
        model,
        prompt: args.prompt,
        ...(args.resolution && { resolution: args.resolution }),
        ...(args.aspect_ratio && { aspect_ratio: args.aspect_ratio }),
        ...(args.duration && { duration: args.duration }),
        ...(args.seed !== undefined && { seed: args.seed }),
        ...(frames.length && { frame_images: frames }),
        ...routing(args.provider, ctx.cfg),
      },
    });
    const id = job.id;
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(id)) {
      throw new ToolError(
        ErrorCode.UPSTREAM_HTTP,
        'OpenRouter accepted the video request but returned no usable job id.',
      );
    }
    // Submit accounting and the pending-cost reservation are done inside the
    // client's budget critical section before the response is returned.
    if (!args.wait) return running(id, job, 'Not waiting, as requested.');

    const { job: last, done } = await waitForJob(
      ctx,
      id,
      job.polling_url,
      args.max_wait_seconds * 1000,
    );
    if (!done) return running(id, last, `Not finished after ${args.max_wait_seconds} s.`);
    return collect(ctx, id, last, save);
  },
});

export const getVideoStatus = defineTool({
  name: 'get_video_status',
  title: 'Get video status',
  icon: 'poll',
  writesFiles: true,
  description:
    'Check a video generation job by video_id and, once completed, download and save it. Set download=false to inspect status only; use save_path to choose the file location.',
  input: z.object({
    video_id: videoId,
    download: z.boolean().default(true).describe('Save the video if the job has completed.'),
    abandon: z
      .boolean()
      .optional()
      .describe('Drop the local pending budget reservation when a job can no longer be polled.'),
    save_path: savePath,
  }),
  async handler(args, ctx) {
    const id = args.video_id;
    if (args.abandon) {
      ctx.or.clearPending(id);
      return {
        text: `Stopped tracking ${id} locally. The provider may still bill for it.`,
        data: { video_id: id, state: 'abandoned' },
        meta: { id },
      };
    }
    let job: VideoJob;
    try {
      job = await pollOnce(ctx, id);
    } catch (err) {
      if (err instanceof ToolError && !TRANSIENT.has(err.code)) ctx.or.clearPending(id);
      throw err;
    }
    if (!isDone(job, id, ctx)) return running(id, job, 'Not finished yet.');
    // A completed job is billed upstream; count it before any output or return can fail.
    chargeJob(ctx, id, job);
    if (!args.download) {
      return {
        text: `Video job ${id} has completed. Call again with download true to save it.`,
        data: { state: 'completed', video_id: id },
        meta: { id },
      };
    }
    return collect(ctx, id, job, await outputPath(args.save_path, ctx.cfg));
  },
});
