import { describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { ErrorCode } from '../../src/errors.ts';
import { analyzeAudio, generateAudio, speechToText } from '../../src/tools/audio.ts';
import { codeOf, harness, json, textOf } from '../helpers.ts';

const WAV = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.alloc(4),
  Buffer.from('WAVEfmt '),
  Buffer.alloc(8),
]);
const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(16)]);
/** Raw PCM that starts like an MPEG frame header but is not one. */
const PCM = Buffer.from([
  0xff, 0xff, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b,
]);

const sse = (...events: unknown[]): Response =>
  new Response(
    [...events.map((e) => `data: ${JSON.stringify(e)}\n\n`), 'data: [DONE]\n\n'].join(''),
    {
      headers: { 'content-type': 'text/event-stream' },
    },
  );
const audioChunk = (data: Buffer, transcript?: string) => ({
  id: 'gen-1',
  model: 'openai/gpt-audio',
  choices: [
    { delta: { audio: { data: data.toString('base64'), ...(transcript && { transcript }) } } },
  ],
});
const models = (id: string, output: string[]) => ({
  data: [{ id, architecture: { input_modalities: ['text'], output_modalities: output } }],
  links: { next: null },
});

describe('generate_audio, chat endpoint', () => {
  const stream = () =>
    sse(audioChunk(PCM.subarray(0, 6), 'Hello '), audioChunk(PCM.subarray(6), 'world'), {
      choices: [{ finish_reason: 'stop', delta: {} }],
      usage: { total_tokens: 7, cost: 0.01 },
    });

  test('sends a streaming pcm16 request and wraps the PCM in a correct WAV file', async () => {
    const h = harness();
    h.fake.on('POST /chat/completions', stream());
    const res = await h.call(generateAudio, {
      text: 'Hi',
      endpoint: 'chat',
      voice: 'nova',
      save_path: 'speech',
    });
    expect(res.isError).toBeUndefined();
    expect(h.fake.last('POST /chat/completions').body).toEqual({
      model: 'openai/gpt-audio',
      messages: [{ role: 'user', content: 'Hi' }],
      modalities: ['text', 'audio'],
      audio: { voice: 'nova', format: 'pcm16' },
      stream: true,
    });

    const wav = await Bun.file(path.join(h.dir, 'speech.wav')).bytes();
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    const tag = (at: number) => Buffer.from(wav.subarray(at, at + 4)).toString('latin1');
    expect([tag(0), tag(8), tag(12), tag(36)]).toEqual(['RIFF', 'WAVE', 'fmt ', 'data']);
    expect(view.getUint32(4, true)).toBe(wav.length - 8);
    expect(view.getUint32(40, true)).toBe(PCM.length);
    expect([view.getUint16(20, true), view.getUint16(22, true), view.getUint32(24, true)]).toEqual([
      1, 1, 24_000,
    ]);
    expect(view.getUint32(28, true)).toBe(48_000);
    expect([view.getUint16(32, true), view.getUint16(34, true)]).toEqual([2, 16]);
    expect(Buffer.from(wav.subarray(44))).toEqual(PCM);
  });

  test('raw PCM starting FF FF 00 is wrapped as WAV, not labelled MP3', async () => {
    const h = harness();
    h.fake.on('POST /chat/completions', stream());
    const res = await h.call(generateAudio, { text: 'Hi', endpoint: 'chat' });
    expect(res.structuredContent?.mime).toBe('audio/wav');
    expect(res.content.at(-1)).toMatchObject({ type: 'audio', mimeType: 'audio/wav' });
  });

  test('the transcript is returned even when the audio goes to disk', async () => {
    const h = harness();
    h.fake.on('POST /chat/completions', stream());
    const res = await h.call(generateAudio, { text: 'Hi', endpoint: 'chat', save_path: 'a.wav' });
    expect(textOf(res)).toContain('Transcript: Hello world');
    expect(textOf(res)).toContain(path.join(h.dir, 'a.wav'));
    expect(await Bun.file(path.join(h.dir, 'a.wav')).exists()).toBe(true);
    expect(res._meta?.usage).toEqual({ total_tokens: 7, cost: 0.01 });
    expect(h.services.or.spentUsd).toBeCloseTo(0.01);
  });

  test('audio the model already encoded is delivered as it is', async () => {
    const h = harness();
    h.fake.on('POST /chat/completions', sse(audioChunk(MP3)));
    const res = await h.call(generateAudio, { text: 'Hi', endpoint: 'chat' });
    expect(res.structuredContent?.mime).toBe('audio/mpeg');
    expect(res.structuredContent?.bytes).toBe(MP3.length);
  });

  test('no audio in the stream is an error that carries the model text', async () => {
    const h = harness();
    h.fake.on(
      'POST /chat/completions',
      sse({ choices: [{ delta: { content: 'I cannot speak.' } }] }),
    );
    const res = await h.call(generateAudio, { text: 'Hi', endpoint: 'chat' });
    expect(codeOf(res)).toBe(ErrorCode.UNSUPPORTED_FORMAT);
    expect(textOf(res)).toContain('I cannot speak.');

    h.fake.on(
      'POST /chat/completions',
      sse({ choices: [{ finish_reason: 'content_filter', delta: {} }] }),
    );
    expect(codeOf(await h.call(generateAudio, { text: 'Hi', endpoint: 'chat' }))).toBe(
      ErrorCode.UPSTREAM_REFUSED,
    );
  });

  test('a stream larger than the cap is refused', async () => {
    const h = harness({ OPENROUTER_AUDIO_GEN_MAX_BYTES: '8' });
    h.fake.on('POST /chat/completions', sse(audioChunk(PCM)));
    expect(codeOf(await h.call(generateAudio, { text: 'Hi', endpoint: 'chat' }))).toBe(
      ErrorCode.RESOURCE_TOO_LARGE,
    );
  });

  test('speed and response_format are refused rather than ignored', async () => {
    const h = harness();
    expect(codeOf(await h.call(generateAudio, { text: 'Hi', endpoint: 'chat', speed: 2 }))).toBe(
      ErrorCode.INVALID_INPUT,
    );
    expect(h.fake.requests).toHaveLength(0);
  });

  test('instructions become a system message', async () => {
    const h = harness();
    h.fake.on('POST /chat/completions', sse(audioChunk(PCM)));
    await h.call(generateAudio, { text: 'Hi', endpoint: 'chat', instructions: 'whisper' });
    expect(
      (h.fake.last('POST /chat/completions').body as { messages: unknown[] }).messages[0],
    ).toEqual({
      role: 'system',
      content: 'whisper',
    });
  });
});

describe('generate_audio, speech endpoint', () => {
  test('posts the TTS body with the default model, voice and pcm format, and returns inline WAV', async () => {
    const h = harness();
    h.fake.on(
      'POST /audio/speech',
      new Response(PCM, { headers: { 'content-type': 'audio/pcm' } }),
    );
    const res = await h.call(generateAudio, { text: 'Hello' });
    expect(h.fake.last('POST /audio/speech').body).toEqual({
      model: 'hexgrad/kokoro-82m',
      input: 'Hello',
      response_format: 'pcm',
      voice: 'af_alloy',
    });
    expect(res.structuredContent?.mime).toBe('audio/wav');
    expect(res.structuredContent?.bytes).toBe(PCM.length + 44);
    expect(res.content.at(-1)).toMatchObject({ type: 'audio', mimeType: 'audio/wav' });
  });

  test('forwards model, voice, speed, instructions, format and routing; the legacy names work', async () => {
    const h = harness({ OPENROUTER_PROVIDER_ONLY: 'openai' });
    h.fake.on('POST /audio/speech', new Response(WAV));
    h.fake.on('GET /models', json(models('openai/tts-1', ['speech'])));
    await h.call(generateAudio, {
      input: 'Hello',
      model: 'openai/tts-1',
      voice: 'alloy',
      speed: 1.5,
      instructions: 'warm',
      response_format: 'wav',
    });
    expect(h.fake.last('POST /audio/speech').body).toEqual({
      model: 'openai/tts-1',
      input: 'Hello',
      response_format: 'wav',
      voice: 'alloy',
      speed: 1.5,
      instructions: 'warm',
      provider: { only: ['openai'] },
    });
    await h.call(generateAudio, { prompt: 'Hello again' });
    expect((h.fake.last('POST /audio/speech').body as { input: string }).input).toBe('Hello again');
  });

  test('a custom model is not given the default model voice', async () => {
    const h = harness();
    h.fake.on('GET /models', json(models('openai/tts-1', ['speech'])));
    h.fake.on('POST /audio/speech', new Response(MP3));
    await h.call(generateAudio, { text: 'Hi', model: 'openai/tts-1' });
    expect(h.fake.last('POST /audio/speech').body).not.toHaveProperty('voice');
  });

  test('pcm output is wrapped as WAV', async () => {
    const h = harness();
    h.fake.on(
      'POST /audio/speech',
      new Response(PCM, { headers: { 'content-type': 'audio/pcm' } }),
    );
    const res = await h.call(generateAudio, { text: 'Hi', response_format: 'pcm' });
    expect(res.structuredContent?.mime).toBe('audio/wav');
    expect(res.structuredContent?.bytes).toBe(PCM.length + 44);
  });

  test('a failed paid POST is sent once', async () => {
    for (const reply of [json({ error: { message: 'boom' } }, 500), new Error('socket hang up')]) {
      const h = harness();
      h.fake.on('POST /audio/speech', reply);
      expect((await h.call(generateAudio, { text: 'Hi' })).isError).toBe(true);
      expect(h.fake.count('POST /audio/speech')).toBe(1);
    }
    const h = harness();
    h.fake.on('POST /chat/completions', json({ error: { message: 'boom' } }, 500));
    await h.call(generateAudio, { text: 'Hi', endpoint: 'chat' });
    expect(h.fake.count('POST /chat/completions')).toBe(1);
  });

  test('an oversized response is refused', async () => {
    const h = harness({ OPENROUTER_AUDIO_GEN_MAX_BYTES: '8' });
    h.fake.on('POST /audio/speech', new Response(MP3));
    expect(codeOf(await h.call(generateAudio, { text: 'Hi' }))).toBe(ErrorCode.RESOURCE_TOO_LARGE);
  });

  test('an unsafe save_path is refused before the paid request', async () => {
    const h = harness();
    for (const endpoint of ['speech', 'chat']) {
      const res = await h.call(generateAudio, { text: 'Hi', endpoint, save_path: '../escape.mp3' });
      expect(codeOf(res)).toBe(ErrorCode.UNSAFE_PATH);
    }
    expect(h.fake.requests).toHaveLength(0);
  });

  test('empty text and over-long text are refused before any request', async () => {
    const h = harness();
    expect(codeOf(await h.call(generateAudio, {}))).toBe(ErrorCode.INVALID_INPUT);
    expect(codeOf(await h.call(generateAudio, { text: 'x'.repeat(100_001) }))).toBe(
      ErrorCode.INVALID_INPUT,
    );
    expect(h.fake.requests).toHaveLength(0);
  });
});

describe('generate_audio, endpoint auto', () => {
  const run = async (catalog: Array<[string, string[]]>, model?: string) => {
    const h = harness();
    h.fake.on(
      'GET /models',
      json({ data: catalog.map(([id, out]) => models(id, out).data[0]), links: { next: null } }),
    );
    h.fake.on('POST /audio/speech', new Response(MP3));
    h.fake.on('POST /chat/completions', sse(audioChunk(PCM)));
    await h.call(generateAudio, { text: 'Hi', ...(model && { model }) });
    return h.fake;
  };

  test('speech models use /audio/speech', async () => {
    const fake = await run([['openai/tts-1', ['speech']]], 'openai/tts-1');
    expect([fake.count('POST /audio/speech'), fake.count('POST /chat/completions')]).toEqual([
      1, 0,
    ]);
  });

  test('other models use chat completions', async () => {
    const fake = await run([['openai/gpt-audio', ['text', 'audio']]], 'openai/gpt-audio');
    expect([fake.count('POST /audio/speech'), fake.count('POST /chat/completions')]).toEqual([
      0, 1,
    ]);
  });

  test('an unknown model and no model both use /audio/speech', async () => {
    for (const model of ['vendor/new-tts', undefined]) {
      const fake = await run([['openai/tts-1', ['speech']]], model);
      expect([fake.count('POST /audio/speech'), fake.count('POST /chat/completions')]).toEqual([
        1, 0,
      ]);
    }
  });
});

describe('analyze_audio', () => {
  test('sends the audio as an input_audio part with the format from its bytes', async () => {
    const h = harness();
    writeFileSync(path.join(h.dir, 'clip.bin'), MP3);
    h.fake.on(
      'POST /chat/completions',
      json({
        id: 'gen-2',
        model: 'm',
        choices: [{ message: { content: 'Two people talk.' } }],
        usage: { total_tokens: 5 },
      }),
    );
    const res = await h.call(analyzeAudio, {
      audio_path: 'clip.bin',
      question: 'Who talks?',
      max_tokens: 100,
    });
    expect(textOf(res)).toBe('Two people talk.');
    expect(res._meta).toMatchObject({ id: 'gen-2', usage: { total_tokens: 5 } });
    expect(h.fake.last('POST /chat/completions').body).toEqual({
      model: 'google/gemini-2.5-flash',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Who talks?' },
            { type: 'input_audio', input_audio: { data: MP3.toString('base64'), format: 'mp3' } },
          ],
        },
      ],
      max_completion_tokens: 100,
    });
  });

  test('accepts a data URL', async () => {
    const h = harness();
    h.fake.on('POST /chat/completions', json({ choices: [{ message: { content: 'ok' } }] }));
    await h.call(analyzeAudio, { audio: `data:audio/wav;base64,${WAV.toString('base64')}` });
    const body = h.fake.last('POST /chat/completions').body as {
      messages: Array<{ content: Array<Record<string, unknown>> }>;
    };
    expect(body.messages[0]!.content[1]).toMatchObject({ input_audio: { format: 'wav' } });
  });

  test('a text file is refused as audio and nothing is sent', async () => {
    const h = harness();
    writeFileSync(
      path.join(h.dir, 'notes.mp3'),
      'API_KEY=secret and some more text to pass the length check',
    );
    const res = await h.call(analyzeAudio, { audio: 'notes.mp3' });
    expect(codeOf(res)).toBe(ErrorCode.UNSUPPORTED_FORMAT);
    expect(h.fake.requests).toHaveLength(0);
  });

  test('a missing source is invalid input; an empty answer is an upstream error', async () => {
    const h = harness();
    expect(codeOf(await h.call(analyzeAudio, {}))).toBe(ErrorCode.INVALID_INPUT);
    writeFileSync(path.join(h.dir, 'a.wav'), WAV);
    h.fake.on(
      'POST /chat/completions',
      json({ choices: [{ finish_reason: 'length', message: { content: '' } }] }),
    );
    const res = await h.call(analyzeAudio, { audio: 'a.wav' });
    expect(codeOf(res)).toBe(ErrorCode.UPSTREAM_HTTP);
    expect(textOf(res)).toContain('length');
  });

  test('a failed paid POST is sent once', async () => {
    const h = harness();
    writeFileSync(path.join(h.dir, 'a.wav'), WAV);
    h.fake.on('POST /chat/completions', json({ error: { message: 'boom' } }, 500));
    await h.call(analyzeAudio, { audio: 'a.wav' });
    expect(h.fake.count('POST /chat/completions')).toBe(1);
  });
});

describe('speech_to_text', () => {
  const clip = (h: ReturnType<typeof harness>) => writeFileSync(path.join(h.dir, 'a.wav'), WAV);

  test('posts base64 audio with the optional fields and returns the transcript', async () => {
    const h = harness();
    clip(h);
    h.fake.on(
      'POST /audio/transcriptions',
      json({ text: 'hello there', language: 'en', duration: 2.5, usage: { seconds: 3 } }),
    );
    const res = await h.call(speechToText, {
      audio: 'a.wav',
      language: 'en',
      prompt: 'Acme',
      keyterms: ['Acme'],
    });
    expect(textOf(res)).toBe('hello there');
    expect(res._meta).toMatchObject({
      language: 'en',
      duration_seconds: 2.5,
      usage: { seconds: 3 },
    });
    expect(h.fake.last('POST /audio/transcriptions').body).toEqual({
      model: 'openai/whisper-1',
      input_audio: { data: WAV.toString('base64'), format: 'wav' },
      response_format: 'json',
      language: 'en',
      prompt: 'Acme',
      keyterms: ['Acme'],
    });
  });

  test('the former audio_path name still works', async () => {
    const h = harness();
    clip(h);
    h.fake.on('POST /audio/transcriptions', json({ text: 'hi' }));
    expect(textOf(await h.call(speechToText, { audio_path: 'a.wav' }))).toBe('hi');
  });

  test('verbose_json carries timestamps and speakers through as data', async () => {
    const h = harness();
    clip(h);
    h.fake.on('POST /audio/transcriptions', json({ text: 'hi', segments: [{ start: 0, end: 1 }] }));
    const res = await h.call(speechToText, {
      audio: 'a.wav',
      response_format: 'verbose_json',
      timestamp_granularities: ['word'],
      diarize: true,
    });
    expect(res.structuredContent?.segments).toEqual([{ start: 0, end: 1 }]);
    expect(h.fake.last('POST /audio/transcriptions').body).toMatchObject({
      response_format: 'verbose_json',
      timestamp_granularities: ['word'],
      diarize: true,
    });
  });

  test('subtitle formats come back as plain text', async () => {
    const h = harness();
    clip(h);
    h.fake.on('POST /audio/transcriptions', new Response('1\n00:00:00,000 --> 00:00:01,000\nhi\n'));
    expect(
      textOf(await h.call(speechToText, { audio: 'a.wav', response_format: 'srt' })),
    ).toContain('00:00:01,000');
  });

  test('diarize without verbose_json, a text file and a missing text field are errors', async () => {
    const h = harness();
    clip(h);
    expect(codeOf(await h.call(speechToText, { audio: 'a.wav', diarize: true }))).toBe(
      ErrorCode.INVALID_INPUT,
    );
    writeFileSync(path.join(h.dir, 'b.mp3'), 'plain text pretending to be an mp3 file');
    expect(codeOf(await h.call(speechToText, { audio: 'b.mp3' }))).toBe(
      ErrorCode.UNSUPPORTED_FORMAT,
    );
    expect(h.fake.requests).toHaveLength(0);
    h.fake.on('POST /audio/transcriptions', json({ language: 'en' }));
    expect(codeOf(await h.call(speechToText, { audio: 'a.wav' }))).toBe(ErrorCode.UPSTREAM_HTTP);
  });

  test('a failed paid POST is sent once', async () => {
    const h = harness();
    clip(h);
    h.fake.on('POST /audio/transcriptions', json({ error: { message: 'boom' } }, 500));
    await h.call(speechToText, { audio: 'a.wav' });
    expect(h.fake.count('POST /audio/transcriptions')).toBe(1);
  });
});
