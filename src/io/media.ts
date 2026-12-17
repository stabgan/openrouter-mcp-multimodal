import type { Config } from '../config.ts';
import { ErrorCode, ToolError } from '../errors.ts';
import type { Services } from '../registry.ts';
import { fetchHttpResource, parseBase64DataUrl, type NetOptions } from './fetch-guard.ts';
import { readInputFile } from './sandbox.ts';

export type MediaKind = 'image' | 'audio' | 'video';
export interface Media {
  bytes: Uint8Array;
  /** MIME type sniffed from the bytes, never taken from a file name or header. */
  mime: string;
  /** The caller's own base64, kept when the source was a data URL so it is not encoded again. */
  base64?: string;
}

const ascii = (b: Uint8Array, start: number, end: number): string =>
  String.fromCharCode(...b.subarray(start, end));

/** Identify a media type from magic bytes. Returns undefined for anything unrecognised, including text. */
export function sniff(b: Uint8Array): string | undefined {
  if (b.length < 12) return undefined;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x89 && ascii(b, 1, 4) === 'PNG') return 'image/png';
  if (ascii(b, 0, 4) === 'GIF8') return 'image/gif';
  if (ascii(b, 0, 2) === 'BM') return 'image/bmp';
  if (ascii(b, 0, 4) === 'II*\0' || ascii(b, 0, 4) === 'MM\0*') return 'image/tiff';
  if (ascii(b, 0, 4) === 'RIFF') {
    const form = ascii(b, 8, 12);
    if (form === 'WEBP') return 'image/webp';
    if (form === 'WAVE') return 'audio/wav';
    if (form === 'AVI ') return 'video/x-msvideo';
  }
  if (ascii(b, 4, 8) === 'ftyp') {
    const brand = ascii(b, 8, 12);
    if (/^(avif|avis)/.test(brand)) return 'image/avif';
    if (/^(heic|heix|hevc|mif1|msf1)/.test(brand)) return 'image/heic';
    if (/^(M4A |M4B )/.test(brand)) return 'audio/mp4';
    if (brand.startsWith('qt')) return 'video/quicktime';
    return 'video/mp4';
  }
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'video/webm';
  if (ascii(b, 0, 4) === 'fLaC') return 'audio/flac';
  if (ascii(b, 0, 4) === 'OggS') return 'audio/ogg';
  if (ascii(b, 0, 3) === 'ID3') return 'audio/mpeg';
  if (b[0] === 0xff && (b[1]! & 0xe0) === 0xe0) {
    const layer = (b[1]! >> 1) & 3;
    // ADTS AAC: 12-bit sync with layer 00.
    if (layer === 0) return (b[1]! & 0xf6) === 0xf0 ? 'audio/aac' : undefined;
    // MPEG audio frame: bitrate index must be neither free (0000) nor invalid (1111), and the
    // sample-rate index must not be reserved (11). This rejects raw PCM that starts FF FF 00.
    const bitrate = b[2]! >> 4;
    if (bitrate !== 0 && bitrate !== 0xf && (b[2]! & 0x0c) !== 0x0c) return 'audio/mpeg';
    return undefined;
  }
  if (b[0] === 0 && b[1] === 0 && b[2] === 1 && (b[3] === 0xba || b[3] === 0xb3))
    return 'video/mpeg';
  return undefined;
}

const EXTENSION: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/flac': 'flac',
  'audio/ogg': 'ogg',
  'audio/aac': 'aac',
  'audio/mp4': 'm4a',
  'audio/pcm': 'pcm',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
};

export const extensionFor = (mime: string): string =>
  EXTENSION[mime.split(';')[0]!.trim().toLowerCase()] ?? 'bin';

/** File extensions of the image types in the table, plus the common `jpeg` spelling. */
export const IMAGE_EXTENSIONS = new Set([
  'jpeg',
  ...Object.entries(EXTENSION)
    .filter(([mime]) => mime.startsWith('image/'))
    .map(([, ext]) => ext),
]);

/** Containers that can hold either audio or video. */
const AMBIGUOUS = new Set(['video/mp4', 'video/webm', 'audio/mp4', 'audio/ogg']);

function assertKind(mime: string | undefined, kind: MediaKind): string {
  if (mime && (mime.startsWith(`${kind}/`) || (kind !== 'image' && AMBIGUOUS.has(mime))))
    return mime;
  throw new ToolError(
    ErrorCode.UNSUPPORTED_FORMAT,
    `Input is not a recognised ${kind} file${mime ? ` (detected ${mime})` : ''}.`,
  );
}

/**
 * Fetch a remote resource through the SSRF guard and map its failures to tool errors.
 * `fallback` is the code for failures that are neither a size nor a host problem.
 */
export async function fetchRemote(
  url: string,
  opts: { timeoutMs: number; maxBytes: number; maxRedirects: number },
  prefix: string,
  fallback: ErrorCode,
  net: NetOptions,
): Promise<Uint8Array> {
  try {
    return (await fetchHttpResource(url, opts, net)).buffer;
  } catch (err) {
    const message = err instanceof Error ? err.message : 'fetch failed';
    const code =
      message === 'Response too large'
        ? ErrorCode.RESOURCE_TOO_LARGE
        : message === 'Blocked host'
          ? ErrorCode.UNSAFE_PATH
          : fallback;
    throw new ToolError(code, `${prefix}: ${message}`, {}, { cause: err });
  }
}

/**
 * Load media from a `data:` URL, an http(s) URL or a sandboxed path. Every source
 * gets the same size cap and the same magic-byte check, so a text file such as
 * `.env` can never be uploaded as an "image".
 */
export async function loadMedia(
  source: string,
  kind: MediaKind,
  { cfg, net }: Pick<Services, 'cfg' | 'net'>,
): Promise<Media> {
  if (typeof source !== 'string' || !source) {
    throw new ToolError(ErrorCode.INVALID_INPUT, `${kind} source must be a non-empty string.`);
  }
  const maxBytes = cfg.maxInput[kind];
  if (source.startsWith('data:')) {
    const parsed = parseBase64DataUrl(source);
    if (!parsed) throw new ToolError(ErrorCode.INVALID_INPUT, `Invalid ${kind} data URL.`);
    if (Math.ceil((parsed.base64.length * 3) / 4) > maxBytes) {
      throw new ToolError(ErrorCode.RESOURCE_TOO_LARGE, `Data URL exceeds ${maxBytes} bytes.`);
    }
    const prefix = Buffer.from(parsed.base64.slice(0, 64), 'base64');
    if (prefix.length === 0)
      throw new ToolError(ErrorCode.INVALID_INPUT, `${kind} input is empty.`);
    const mime = assertKind(sniff(prefix), kind);
    let decoded: Uint8Array | undefined;
    // Decode the full payload only when a path actually needs the bytes; data URLs
    // for audio/video and pass-through media are sent as their original base64.
    return {
      get bytes() {
        return (decoded ??= Buffer.from(parsed.base64, 'base64'));
      },
      mime,
      base64: parsed.base64,
    };
  }
  const bytes = /^https?:\/\//i.test(source)
    ? await fetchRemote(
        source,
        { timeoutMs: 15_000, maxBytes, maxRedirects: 5 },
        `Could not fetch ${kind} URL`,
        ErrorCode.INVALID_INPUT,
        net,
      )
    : await readInputFile(source, cfg, maxBytes);
  if (bytes.length === 0) throw new ToolError(ErrorCode.INVALID_INPUT, `${kind} input is empty.`);
  return { bytes, mime: assertKind(sniff(bytes), kind) };
}

/** Base64 of a byte view, without copying the bytes first. */
export const toBase64 = (b: Uint8Array): string =>
  Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('base64');

export const toDataUrl = (m: Media): string =>
  `data:${m.mime};base64,${m.base64 ?? toBase64(m.bytes)}`;

export const imagePart = (m: Media) => ({ type: 'image_url', image_url: { url: toDataUrl(m) } });
export const videoPart = (m: Media) => ({ type: 'video_url', video_url: { url: toDataUrl(m) } });

/** `input_audio.format` is the file extension, except that an MP4 container is sent as `m4a`. */
export const audioPart = (m: Media) => ({
  type: 'input_audio',
  input_audio: {
    data: m.base64 ?? toBase64(m.bytes),
    format: m.mime === 'video/mp4' ? 'm4a' : extensionFor(m.mime),
  },
});

const MiB = 1024 * 1024;
const MAX_IMAGE_PIXELS = 40_000_000;

/** Formats vision models accept as-is when re-encoding is not possible. */
const PASSTHROUGH = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

/**
 * Check that an image actually decodes; a forged magic header alone is not enough.
 * Used for inputs that are forwarded unchanged (reference images).
 */
export async function validateImage(media: Media): Promise<Media> {
  try {
    const image = new Bun.Image(media.bytes);
    const { width, height } = await image.metadata();
    if (!(width > 0) || !(height > 0) || width * height > MAX_IMAGE_PIXELS) {
      throw new ToolError(
        ErrorCode.RESOURCE_TOO_LARGE,
        `Image is ${width}x${height}; the pixel limit is ${MAX_IMAGE_PIXELS}.`,
      );
    }
    // `metadata()` only parses the header; force a full decode so a valid IHDR with a
    // corrupt IDAT (or any other forged image) is refused.
    await image.resize(1, 1).png().bytes();
    return media;
  } catch (err) {
    if (err instanceof ToolError) throw err;
    throw new ToolError(
      ErrorCode.UNSUPPORTED_FORMAT,
      `Could not decode ${media.mime} image.`,
      {},
      { cause: err },
    );
  }
}

/**
 * Shrink an image to the configured maximum dimension and re-encode it as JPEG; a small, in-bounds
 * JPEG/PNG/WebP/GIF is returned as it is.
 * If decoding fails, the image is refused; no undecodable bytes are sent upstream.
 */
export async function optimizeImage(media: Media, cfg: Config): Promise<Media> {
  try {
    const image = new Bun.Image(media.bytes);
    const { width, height } = await image.metadata();
    if (!(width > 0) || !(height > 0) || width * height > MAX_IMAGE_PIXELS) {
      throw new ToolError(
        ErrorCode.RESOURCE_TOO_LARGE,
        `Image is ${width}x${height}; the pixel limit is ${MAX_IMAGE_PIXELS}.`,
      );
    }
    const max = cfg.maxImageDimension;
    // Already a common format, small and within bounds: nothing to gain from re-encoding.
    if (PASSTHROUGH.has(media.mime) && Math.max(width, height) <= max && media.bytes.length < MiB) {
      // `metadata()` only parses the header; decode the pixels before passing the
      // original bytes through, so corrupt bodies are never uploaded.
      await image.resize(1, 1).png().bytes();
      return media;
    }
    const sized =
      Math.max(width, height) > max
        ? image.resize(max, max, { fit: 'inside', withoutEnlargement: true })
        : image;
    return { bytes: await sized.jpeg({ quality: cfg.jpegQuality }).bytes(), mime: 'image/jpeg' };
  } catch (err) {
    if (err instanceof ToolError) throw err;
    throw new ToolError(
      ErrorCode.UNSUPPORTED_FORMAT,
      `Could not decode ${media.mime} image.`,
      {},
      { cause: err },
    );
  }
}
