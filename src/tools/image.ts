import path from 'node:path';
import { z } from 'zod';
import { ErrorCode, ToolError } from '../errors.ts';
import { parseBase64DataUrl } from '../io/fetch-guard.ts';
import {
  IMAGE_EXTENSIONS,
  extensionFor,
  fetchRemote,
  imagePart,
  loadMedia,
  optimizeImage,
  sniff,
  validateImage,
} from '../io/media.ts';
import { defineTool, type Ctx } from '../registry.ts';
import { deliverMany, outputPath, usageMeta } from '../results.ts';
import {
  chatComplete,
  mediaSource,
  modelId,
  provider,
  responseMeta,
  routing,
  savePath,
} from './shared.ts';

/** Data URLs for a 20 MiB file are about 28M characters; the byte cap is enforced by loadMedia. */
const source = mediaSource(64_000_000);
const DEFAULT_IMAGE_MODEL = 'google/gemini-2.5-flash-image';
/** Generated images are not user input, so they get their own, larger download cap. */
const MAX_GENERATED_BYTES = 64 * 1024 * 1024;

interface ImagesResponse {
  data?: Array<{ b64_json?: string; url?: string }>;
  usage?: Record<string, unknown>;
}

export const analyzeImage = defineTool({
  name: 'analyze_image',
  title: 'Analyze image',
  icon: 'image',
  fieldAliases: { image_path: 'image' },
  description:
    'Answer a question about one or more images with a vision model. Use for OCR, captioning, comparison and visual Q&A; `image` accepts a sandboxed path, http(s) URL or data URL and `images` adds up to 8. Use generate_image to create images.',
  input: z.object({
    image: source.describe('Path, http(s) URL or data URL.'),
    images: z.array(source).max(8).optional().describe('Further images to compare against.'),
    question: z.string().min(1).max(20_000).default('Describe this image.'),
    model: modelId.optional().describe('A vision-capable model. Defaults to the server default.'),
    max_tokens: z.number().int().min(1).max(128_000).optional(),
    provider,
  }),
  async handler(args, ctx) {
    const parts: ReturnType<typeof imagePart>[] = [];
    for (const src of [args.image, ...(args.images ?? [])]) {
      const media = await loadMedia(src, 'image', ctx);
      parts.push(imagePart(await optimizeImage(media, ctx.cfg)));
    }
    const model = args.model ?? ctx.cfg.defaultModel;
    const { res, text } = await chatComplete(ctx, {
      model,
      messages: [{ role: 'user', content: [{ type: 'text', text: args.question }, ...parts] }],
      max_tokens: args.max_tokens,
      provider: args.provider,
      requireText: true,
    });
    return {
      text: text.trim(),
      meta: responseMeta(res, model),
    };
  },
});

/** Pick the endpoint for `auto`: models that cannot output text only work on /images. */
async function pickEndpoint(model: string, ctx: Ctx): Promise<'chat' | 'images'> {
  const outputs = await ctx.catalog.outputs(model);
  return outputs?.includes('image') && !outputs.includes('text') ? 'images' : 'chat';
}

async function download(url: string, ctx: Ctx): Promise<Uint8Array> {
  if (!URL.canParse(url))
    throw new ToolError(ErrorCode.UPSTREAM_HTTP, 'Model returned an invalid image URL.');
  if (ctx.or.sameOrigin(url)) {
    return (
      await ctx.or.bytes('download', url, { maxBytes: MAX_GENERATED_BYTES, signal: ctx.signal })
    ).bytes;
  }
  return fetchRemote(
    url,
    { timeoutMs: 30_000, maxBytes: MAX_GENERATED_BYTES, maxRedirects: 3 },
    'Could not download the generated image',
    ErrorCode.UPSTREAM_HTTP,
    ctx.net,
  );
}

/** `out.png` for one image; `out-1.png`, `out-2.png`… for several. */
function targetFor(save: string | undefined, index: number, total: number): string | undefined {
  if (!save || total === 1) return save;
  const { dir, name, ext } = path.parse(save);
  return path.join(dir, `${name}-${index + 1}${ext}`);
}

/** A `.jpg` name must not hold PNG bytes, so a known image extension is corrected to the real one. */
function matchExtension(target: string | undefined, mime: string): string | undefined {
  const ext = target ? path.extname(target).slice(1).toLowerCase() : '';
  const real = extensionFor(mime);
  if (!target || !IMAGE_EXTENSIONS.has(ext) || ext === real || (real === 'jpg' && ext === 'jpeg'))
    return target;
  return `${target.slice(0, -ext.length)}${real}`;
}

export const generateImage = defineTool({
  name: 'generate_image',
  aliases: ['generate_image_dedicated'],
  title: 'Generate image',
  icon: 'image',
  writesFiles: true,
  fieldAliases: { input_references: 'input_images' },
  description:
    'Create images from a prompt, optionally guided by reference `input_images`. endpoint auto picks chat for text+image models and /images for image-only models; set endpoint explicitly to override. Save with save_path for large outputs. Billed per request.',
  input: z.object({
    prompt: z.string().min(1).max(100_000),
    model: modelId.default(DEFAULT_IMAGE_MODEL),
    endpoint: z
      .enum(['auto', 'chat', 'images'])
      .default('auto')
      .describe('auto picks from the model catalog. "images" is the dedicated image API.'),
    input_images: z
      .array(source)
      .max(16)
      .optional()
      .describe('Reference images: paths, URLs or data URLs.'),
    aspect_ratio: z
      .string()
      .regex(/^\d+(\.\d+)?:\d+$/)
      .max(12)
      .optional()
      .describe('For example "16:9".'),
    quality: z.enum(['auto', 'low', 'medium', 'high']).optional(),
    output_format: z.enum(['png', 'jpeg', 'webp']).optional(),
    resolution: z.string().max(8).optional().describe('images endpoint only, for example "2K".'),
    n: z
      .number()
      .int()
      .min(1)
      .max(10)
      .optional()
      .describe('images endpoint only: how many images.'),
    image_config: z
      .record(
        z.string().max(64),
        z.union([z.string().max(256), z.number(), z.array(z.string().max(64)).max(16)]),
      )
      .optional()
      .describe('chat endpoint only: model-specific image options.'),
    save_path: savePath,
    provider,
  }),
  async handler(args, ctx) {
    const save = await outputPath(args.save_path, ctx.cfg);
    const refsPromise = (async () => {
      const refs: ReturnType<typeof imagePart>[] = [];
      for (const src of args.input_images ?? []) {
        refs.push(imagePart(await validateImage(await loadMedia(src, 'image', ctx))));
      }
      return refs;
    })();
    const endpointPromise =
      args.endpoint === 'auto' ? pickEndpoint(args.model, ctx) : Promise.resolve(args.endpoint);
    const [refs, endpoint] = await Promise.all([refsPromise, endpointPromise]);
    const shared = {
      ...(args.aspect_ratio && { aspect_ratio: args.aspect_ratio }),
      ...(args.quality && { quality: args.quality }),
      ...(args.output_format && { output_format: args.output_format }),
    };

    let id: string | undefined;
    let model = args.model;
    let usage: unknown;
    let caption = '';
    const found: Array<{ b64?: string; url?: string }> = [];

    if (endpoint === 'images') {
      const res = await ctx.or.json<ImagesResponse>('paid', '/images', {
        signal: ctx.signal,
        body: {
          model: args.model,
          prompt: args.prompt,
          ...shared,
          ...(args.resolution && { resolution: args.resolution }),
          ...(args.n && { n: args.n }),
          ...(refs.length && { input_references: refs }),
          ...routing(args.provider, ctx.cfg),
        },
      });
      usage = res.usage;
      for (const item of res.data ?? []) found.push({ b64: item.b64_json, url: item.url });
    } else {
      const imageConfig = { ...shared, ...args.image_config };
      const { res, text } = await chatComplete(ctx, {
        model: args.model,
        messages: [
          {
            role: 'user',
            content: refs.length ? [{ type: 'text', text: args.prompt }, ...refs] : args.prompt,
          },
        ],
        provider: args.provider,
        extra: {
          modalities: ['image', 'text'],
          ...(Object.keys(imageConfig).length && { image_config: imageConfig }),
        },
      });
      ({ id, usage } = res);
      model = res.model ?? model;
      const message = res.choices?.[0]?.message;
      caption = text.trim();
      for (const img of message?.images ?? []) {
        const url = img.image_url?.url;
        if (!url) continue;
        found.push(url.startsWith('data:') ? { b64: parseBase64DataUrl(url)?.base64 } : { url });
      }
    }

    const items = found.filter((f) => f.b64 || f.url);
    if (!items.length) {
      throw new ToolError(
        ErrorCode.UPSTREAM_REFUSED,
        `The model returned no image${caption ? `: ${caption.slice(0, 300)}` : '.'}`,
      );
    }

    // The images are already paid for: one bad item must not discard the others.
    const { delivered, failures, firstFailure } = await deliverMany(
      items.map((item) => async () => {
        const bytes = item.b64 ? Buffer.from(item.b64, 'base64') : await download(item.url!, ctx);
        const mime = sniff(bytes);
        if (!mime?.startsWith('image/')) {
          throw new ToolError(
            ErrorCode.UPSTREAM_HTTP,
            'The model returned data that is not a recognised image.',
          );
        }
        return { bytes, mime };
      }),
      'image',
      ctx.cfg,
      (i, mime) => matchExtension(targetFor(save, i, items.length), mime),
    );
    if (!delivered.length) throw firstFailure!;

    const lines = delivered.map(
      (d, i) =>
        `Image ${i + 1}: ${d.path ? `saved to ${d.path}` : 'returned inline'} (${d.mime}, ${d.bytes} bytes)`,
    );
    return {
      text: [...lines, ...failures, ...(caption ? [`Model note: ${caption}`] : [])].join('\n'),
      data: {
        images: delivered.map((d) => ({ path: d.path, mime: d.mime, bytes: d.bytes })),
        ...(failures.length && { failures }),
      },
      blocks: delivered.flatMap((d) => (d.block ? [d.block] : [])),
      meta: { id, model, endpoint, usage: usageMeta(usage) },
    };
  },
});
