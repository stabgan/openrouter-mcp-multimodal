import { z } from 'zod';
import { ErrorCode, ToolError, invalid } from '../errors.ts';
import { audioPart, loadMedia, sniff } from '../io/media.ts';
import { defineTool, type Ctx } from '../registry.ts';
import { deliver, outputPath, usageMeta } from '../results.ts';
import {
  cacheHeaders,
  cacheOptions,
  chatComplete,
  mediaSource,
  modelId,
  responseMeta,
  provider,
  routing,
  savePath,
} from './shared.ts';

const TTS_MODEL = 'hexgrad/kokoro-82m';
const TTS_VOICE = 'af_alloy';
/** PCM is accepted by every Kokoro provider and is wrapped in a WAV header on return. */
const TTS_FORMAT = 'pcm';
const CHAT_MODEL = 'openai/gpt-audio';
const CHAT_VOICE = 'alloy';
const ANALYZE_MODEL = 'google/gemini-2.5-flash';
const STT_MODEL = 'openai/whisper-1';
/** OpenRouter streams chat audio as 24 kHz mono 16-bit PCM. */
const PCM_RATE = 24_000;
const MAX_STREAM_TEXT = 512_000;

const audio = mediaSource(40_000_000).describe('File path, http(s) URL or data URL.');

export const analyzeAudio = defineTool({
  name: 'analyze_audio',
  title: 'Analyze audio',
  icon: 'audio',
  fieldAliases: { audio_path: 'audio' },
  description:
    'Answer a question about an audio clip with an audio-capable chat model. Use for summaries, sound understanding and audio Q&A; for a verbatim transcript use speech_to_text, and to create speech use generate_audio.',
  input: z.object({
    audio,
    question: z.string().max(100_000).optional(),
    model: modelId.default(ANALYZE_MODEL),
    max_tokens: z
      .number()
      .int()
      .min(1)
      .max(200_000)
      .optional()
      .describe('Upper bound on the answer length.'),
    provider,
    ...cacheOptions,
  }),
  async handler(args, ctx) {
    const part = audioPart(await loadMedia(args.audio, 'audio', ctx));
    const { res, text } = await chatComplete(ctx, {
      model: args.model,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: args.question ?? 'Transcribe and summarize this audio.' },
            part,
          ],
        },
      ],
      max_tokens: args.max_tokens,
      provider: args.provider,
      headers: cacheHeaders(args, ctx.cfg),
      requireText: true,
    });
    return {
      text,
      meta: {
        ...responseMeta(res, args.model),
        finish_reason: res.choices?.[0]?.finish_reason,
      },
    };
  },
});

/** Write a 44-byte WAV header into the first 44 bytes of `wav`; the 16-bit mono PCM follows it. */
function writeWavHeader(wav: Uint8Array, rate = PCM_RATE): Uint8Array {
  const pcmLength = wav.length - 44;
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const tag = (offset: number, s: string) => wav.set(new TextEncoder().encode(s), offset);
  tag(0, 'RIFF');
  view.setUint32(4, 36 + pcmLength, true);
  tag(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, 'data');
  view.setUint32(40, pcmLength, true);
  return wav;
}

/** Wrap raw PCM in a WAV header so any player can open it. */
function wavFromPcm16(pcm: Uint8Array): Uint8Array {
  const out = new Uint8Array(44 + pcm.length);
  out.set(pcm, 44);
  return writeWavHeader(out);
}

/** Keep recognised audio as it is; wrap raw PCM; never discard paid output. */
function playable(raw: Uint8Array, pcmExpected: boolean, contentType?: string | null) {
  const mime = sniff(raw);
  if (mime?.startsWith('audio/')) return { bytes: raw, mime };
  if (pcmExpected) return { bytes: wavFromPcm16(raw), mime: 'audio/wav' };
  const declared = contentType?.split(';')[0]?.trim();
  return {
    bytes: raw,
    mime: declared?.startsWith('audio/') ? declared : 'application/octet-stream',
  };
}

interface StreamChunk {
  id?: string;
  model?: string;
  usage?: Record<string, unknown>;
  choices?: Array<{
    finish_reason?: string | null;
    delta?: { content?: unknown; audio?: { data?: unknown; transcript?: unknown } };
  }>;
}

/** Collect a streamed chat audio answer: PCM chunks, transcript, and why it ended. */
async function streamChatAudio(body: Record<string, unknown>, maxBytes: number, ctx: Ctx) {
  const parts: Buffer[] = [];
  let bytes = 0;
  let transcript = '';
  let said = '';
  let finish: string | undefined;
  let usage: Record<string, unknown> | undefined;
  let id: string | undefined;
  let model: string | undefined;
  for await (const event of ctx.or.sse('/chat/completions', { signal: ctx.signal, body })) {
    const chunk = event as StreamChunk;
    id ??= chunk.id;
    model ??= chunk.model;
    usage = chunk.usage ?? usage;
    const choice = chunk.choices?.[0];
    finish = choice?.finish_reason ?? finish;
    const delta = choice?.delta;
    if (typeof delta?.content === 'string' && said.length < MAX_STREAM_TEXT) said += delta.content;
    if (typeof delta?.audio?.transcript === 'string' && transcript.length < MAX_STREAM_TEXT) {
      transcript += delta.audio.transcript;
    }
    if (typeof delta?.audio?.data === 'string') {
      const part = Buffer.from(delta.audio.data, 'base64');
      bytes += part.length;
      if (bytes > maxBytes) {
        throw new ToolError(
          ErrorCode.RESOURCE_TOO_LARGE,
          `Streamed audio exceeded ${maxBytes} bytes. Shorten the text or raise OPENROUTER_AUDIO_GEN_MAX_BYTES.`,
        );
      }
      parts.push(part);
    }
  }
  // A compliant model sends raw PCM, which is wrapped in a WAV header; an already
  // encoded stream (MP3, WAV, ...) is delivered as the model returned it.
  const audio = bytes ? playable(Buffer.concat(parts), true) : undefined;
  return { audio, transcript, said, finish, usage, id, model };
}

export const generateAudio = defineTool({
  name: 'generate_audio',
  aliases: ['text_to_speech'],
  title: 'Generate audio',
  icon: 'audio',
  writesFiles: true,
  fieldAliases: { input: 'text', prompt: 'text' },
  description:
    'Speak text aloud with text-to-speech or chat audio output. Defaults to hexgrad/kokoro-82m, voice af_alloy and pcm output wrapped as WAV; endpoint auto selects speech or chat. Returns the audio and, for chat models, its transcript. Find voices with search_models(output: ["speech"]); use speech_to_text for transcription.',
  input: z.object({
    text: z.string().min(1).max(100_000),
    model: modelId.optional(),
    endpoint: z
      .enum(['auto', 'speech', 'chat'])
      .default('auto')
      .describe(
        'speech = /audio/speech (mp3, wav, ...); chat = chat completions with audio output. auto picks from the model catalog.',
      ),
    voice: z.string().min(1).max(256).optional(),
    response_format: z
      .enum(['mp3', 'wav', 'opus', 'flac', 'aac', 'pcm'])
      .optional()
      .describe('speech endpoint only. Default pcm, returned as WAV.'),
    speed: z.number().min(0.25).max(4).optional().describe('speech endpoint only.'),
    instructions: z.string().max(10_000).optional().describe('Delivery style, e.g. "calm, slow".'),
    save_path: savePath,
    provider,
  }),
  async handler(args, ctx) {
    const text = args.text;
    const save = await outputPath(args.save_path, ctx.cfg);
    const maxBytes = ctx.cfg.limits.generatedAudioBytes;

    let kind = args.endpoint;
    if (kind === 'auto') {
      kind = 'speech';
      if (args.model) {
        const out = await ctx.catalog.outputs(args.model);
        if (out && !out.includes('speech')) kind = 'chat';
      }
    }

    let audio: { bytes: Uint8Array; mime: string };
    let transcript = '';
    let meta: Record<string, unknown>;
    if (kind === 'speech') {
      const model = args.model ?? TTS_MODEL;
      const voice = args.voice ?? (model === TTS_MODEL ? TTS_VOICE : undefined);
      const format = args.response_format ?? TTS_FORMAT;
      const res = await ctx.or.bytes('paid', '/audio/speech', {
        method: 'POST',
        signal: ctx.signal,
        maxBytes,
        body: {
          model,
          input: text,
          response_format: format,
          ...(voice && { voice }),
          ...(args.speed && { speed: args.speed }),
          ...(args.instructions && { instructions: args.instructions }),
          ...routing(args.provider, ctx.cfg),
        },
      });
      audio = playable(res.bytes, format === 'pcm', res.contentType);
      meta = { model };
    } else {
      if (args.speed !== undefined || args.response_format !== undefined) {
        throw invalid('speed and response_format apply only to endpoint "speech".');
      }
      const model = args.model ?? CHAT_MODEL;
      const got = await streamChatAudio(
        {
          model,
          messages: [
            ...(args.instructions ? [{ role: 'system', content: args.instructions }] : []),
            { role: 'user', content: text },
          ],
          modalities: ['text', 'audio'],
          audio: { voice: args.voice ?? CHAT_VOICE, format: 'pcm16' },
          stream: true,
          ...routing(args.provider, ctx.cfg),
        },
        maxBytes,
        ctx,
      );
      if (!got.audio) {
        const refused = got.finish === 'content_filter';
        throw new ToolError(
          refused ? ErrorCode.UPSTREAM_REFUSED : ErrorCode.UNSUPPORTED_FORMAT,
          `No audio returned (finish_reason: ${got.finish ?? 'unknown'})${got.transcript || got.said ? `: ${(got.transcript || got.said).slice(0, 300)}` : '.'}`,
          { suggestions: ['Try another model or voice; not every model can output audio'] },
        );
      }
      audio = got.audio;
      transcript = got.transcript;
      meta = {
        id: got.id,
        model: got.model ?? model,
        finish_reason: got.finish,
        usage: usageMeta(got.usage),
      };
    }

    const out = await deliver(audio.bytes, audio.mime, 'audio', ctx.cfg, save);
    const head = out.path
      ? `Audio saved to ${out.path} (${out.mime}, ${out.bytes} bytes).`
      : `Audio generated (${out.mime}, ${out.bytes} bytes).`;
    return {
      text: transcript ? `${head}\nTranscript: ${transcript}` : head,
      data: {
        ...(out.path && { path: out.path }),
        mime: out.mime,
        bytes: out.bytes,
        endpoint: kind,
      },
      blocks: out.block ? [out.block] : undefined,
      meta,
    };
  },
});

interface TranscriptionResponse {
  text?: unknown;
  language?: unknown;
  duration?: unknown;
  usage?: Record<string, unknown>;
}

export const speechToText = defineTool({
  name: 'speech_to_text',
  title: 'Speech to text',
  icon: 'audio',
  fieldAliases: { audio_path: 'audio' },
  description:
    'Transcribe speech from an audio file with a dedicated transcription model (Whisper and similar). Use analyze_audio for semantic questions, verbose_json for timestamps/dialogue and diarization, and keyterms for names.',
  input: z.object({
    audio,
    model: modelId.default(STT_MODEL),
    language: z.string().max(64).optional().describe('ISO-639-1 code, e.g. "en".'),
    prompt: z
      .string()
      .max(10_000)
      .optional()
      .describe('Context or spelling hints for the transcript.'),
    response_format: z.enum(['json', 'text', 'srt', 'vtt', 'verbose_json']).default('json'),
    temperature: z.number().min(0).max(1).optional(),
    timestamp_granularities: z
      .array(z.enum(['word', 'segment']))
      .max(2)
      .optional()
      .describe('Needs verbose_json.'),
    diarize: z.boolean().optional().describe('Label speakers. Needs verbose_json.'),
    keyterms: z
      .array(z.string().min(1).max(200))
      .max(100)
      .optional()
      .describe('Names or terms to recognise.'),
    provider,
    ...cacheOptions,
  }),
  async handler(args, ctx) {
    const format = args.response_format;
    if ((args.diarize || args.timestamp_granularities) && format !== 'verbose_json') {
      throw invalid('diarize and timestamp_granularities need response_format "verbose_json".');
    }
    const request = {
      method: 'POST' as const,
      signal: ctx.signal,
      headers: cacheHeaders(args, ctx.cfg),
      body: {
        model: args.model,
        input_audio: audioPart(await loadMedia(args.audio, 'audio', ctx)).input_audio,
        response_format: format,
        ...(args.language && { language: args.language }),
        ...(args.prompt && { prompt: args.prompt }),
        ...(args.temperature !== undefined && { temperature: args.temperature }),
        ...(args.timestamp_granularities && {
          timestamp_granularities: args.timestamp_granularities,
        }),
        ...(args.diarize && { diarize: true }),
        ...(args.keyterms && { keyterms: args.keyterms }),
        ...routing(args.provider, ctx.cfg),
      },
    };
    if (format === 'text' || format === 'srt' || format === 'vtt') {
      return {
        text: await ctx.or.text('paid', '/audio/transcriptions', request),
        meta: { model: args.model },
      };
    }
    const res = await ctx.or.json<TranscriptionResponse>('paid', '/audio/transcriptions', request);
    if (typeof res.text !== 'string') {
      throw new ToolError(ErrorCode.UPSTREAM_HTTP, 'Transcription response had no text.');
    }
    return {
      text: res.text,
      ...(format === 'verbose_json' && { data: res as Record<string, unknown> }),
      meta: {
        model: args.model,
        ...(typeof res.language === 'string' && { language: res.language.slice(0, 64) }),
        ...(typeof res.duration === 'number' &&
          Number.isFinite(res.duration) && { duration_seconds: res.duration }),
        usage: usageMeta(res.usage),
      },
    };
  },
});
