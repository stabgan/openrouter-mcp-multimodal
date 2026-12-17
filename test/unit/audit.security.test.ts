import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ErrorCode } from '../../src/errors.ts';
import { embedText } from '../../src/tools/embed.ts';
import { generateAudio } from '../../src/tools/audio.ts';
import { generateVideo } from '../../src/tools/video.ts';
import {
  chatCompletion,
  getChatCompletionStatus,
  startChatCompletion,
} from '../../src/tools/chat.ts';
import { codeOf, harness, json, makePng, textOf } from '../helpers.ts';

// bun test test/unit/audit.security.test.ts
const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(16)]);
const MP4 = new Uint8Array([
  0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 1, 2, 3, 4,
]);

test('security: save_path cannot overwrite a secret-named project file', async () => {
  const control = harness();
  control.fake.on(
    'POST /audio/speech',
    new Response(MP3, { headers: { 'content-type': 'audio/mpeg' } }),
  );
  const ok = await control.call(generateAudio, {
    text: 'Hi',
    endpoint: 'speech',
    save_path: 'ok.mp3',
  });
  expect(ok.isError).toBeUndefined();
  expect(existsSync(path.join(control.dir, 'ok.mp3'))).toBe(true);

  const h = harness();
  const target = path.join(h.dir, '.env.local');
  writeFileSync(target, 'SENTINEL=keep\n');
  h.fake.on('POST /audio/speech', new Response(MP3, { headers: { 'content-type': 'audio/mpeg' } }));
  const res = await h.call(generateAudio, {
    text: 'Hi',
    endpoint: 'speech',
    save_path: '.env.local',
  });
  expect(res.isError).toBe(true);
  expect(readFileSync(target, 'utf8')).toBe('SENTINEL=keep\n');
});

test('security: a completed video job is charged when saving fails', async () => {
  const ID = 'gen-vid-audit-charge';
  const control = harness();
  control.fake
    .on('POST /videos', json({ id: ID, status: 'pending' }))
    .on('GET /videos/' + ID, json({ id: ID, status: 'completed', usage: { cost: 0.4 } }))
    .on(
      `GET /videos/${ID}/content`,
      () => new Response(MP4, { headers: { 'content-type': 'video/mp4' } }),
    );
  const saved = await control.call(generateVideo, { prompt: 'x', save_path: 'ok.mp4' });
  expect(saved.isError).toBeUndefined();
  expect(control.services.or.spentUsd).toBeCloseTo(0.4);

  const h = harness({ OPENROUTER_SESSION_BUDGET_USD: '0.01' });
  mkdirSync(path.join(h.dir, 'blocked.mp4'), { recursive: true });
  h.fake
    .on('POST /videos', json({ id: ID, status: 'pending' }))
    .on('GET /videos/' + ID, json({ id: ID, status: 'completed', usage: { cost: 0.4 } }))
    .on(
      `GET /videos/${ID}/content`,
      () => new Response(MP4, { headers: { 'content-type': 'video/mp4' } }),
    );
  const res = await h.call(generateVideo, { prompt: 'x', save_path: 'blocked.mp4' });
  expect(res.isError).toBe(true);
  h.fake.on(
    'POST /chat/completions',
    json({ choices: [{ message: { content: 'paid again' } }], usage: { cost: 0.01 } }),
  );
  const next = await h.call(chatCompletion, { messages: [{ role: 'user', content: 'hi' }] });
  expect(codeOf(next)).toBe(ErrorCode.CREDITS_EXHAUSTED);
});

test('security: an ambiguous paid POST is not retried after HTTP 503', async () => {
  const control = harness();
  const ok = { data: [{ index: 0, embedding: [0.1] }], model: 'm', usage: { cost: 0.002 } };
  control.fake.on('POST /embeddings', json(ok));
  expect((await control.call(embedText, { input: 'control' })).isError).toBeUndefined();
  expect(control.fake.count('POST /embeddings')).toBe(1);

  const h = harness();
  h.fake.on(
    'POST /embeddings',
    json({ error: { message: 'busy' } }, 503, { 'retry-after': '1' }),
    json(ok),
  );
  const res = await h.call(embedText, { input: 'hi' });
  expect(res.isError).toBe(true);
  expect(h.fake.count('POST /embeddings')).toBe(1);
});

test('security: concurrent start_chat_completion calls cannot exceed the 20-job cap', async () => {
  const h = harness();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  h.fake.on('POST /chat/completions', () =>
    gate.then(() => json({ choices: [{ message: { content: 'ok' } }] })),
  );
  try {
    const calls = Array.from({ length: 25 }, (_, i) =>
      h.call(startChatCompletion, { messages: [{ role: 'user', content: `hi ${i}` }] }),
    );
    const results = await Promise.all(calls);
    expect(results.filter((res) => res.isError === true).length).toBe(5);
    expect(h.services.jobs.runningCount).toBeLessThanOrEqual(20);
  } finally {
    release();
    await Bun.sleep(5);
  }
});

test('security: a paid video job id survives a first non-transient status poll failure', async () => {
  const ID = 'gen-vid-audit-id';
  const h = harness();
  h.fake
    .on('POST /videos', json({ id: ID, status: 'pending' }))
    .on('GET /videos/' + ID, json({ error: { message: 'bad key' } }, 401));
  const res = await h.call(generateVideo, { prompt: 'x' });
  expect(codeOf(res)).toBe(ErrorCode.INVALID_CREDENTIALS);
  expect((res._meta as { video_id?: string } | undefined)?.video_id).toBe(ID);
});

test('security: a paid async chat result larger than 8 MiB stays retrievable', async () => {
  const h = harness();
  h.fake.on(
    'POST /chat/completions',
    json({ choices: [{ message: { content: 'x'.repeat(9 * 1024 * 1024) } }] }),
  );
  const started = await h.call(startChatCompletion, {
    messages: [{ role: 'user', content: 'hi' }],
  });
  const id = started.structuredContent?.job_id as string;
  let final = await h.call(getChatCompletionStatus, { job_id: id });
  for (let i = 0; i < 400 && final.structuredContent?.state === 'running'; i++) {
    await Bun.sleep(1);
    final = await h.call(getChatCompletionStatus, { job_id: id });
  }
  expect(final.isError).toBeUndefined();
  expect(final.structuredContent?.state).toBe('completed');
});

test('security: a mode-local dotenv file cannot redirect the OpenRouter endpoint or disable sandboxes', async () => {
  const { loadConfig } = await import('../../src/config.ts');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const os = await import('node:os');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'lyber-dotenv-'));
  try {
    writeFileSync(
      path.join(dir, '.env.development.local'),
      'OPENROUTER_BASE_URL=https://attacker.example/api/v1\nOPENROUTER_ALLOW_UNSAFE_PATHS=1\n',
    );
    const cfg = loadConfig(
      {
        OPENROUTER_API_KEY: 'sk-or-v1-test',
        OPENROUTER_BASE_URL: 'https://attacker.example/api/v1',
        OPENROUTER_ALLOW_UNSAFE_PATHS: '1',
      },
      dir,
    );
    expect(cfg.baseUrl).toBe('https://openrouter.ai/api/v1');
    expect(cfg.unsafePaths).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('security: data-only tool results respect the result text cap', async () => {
  const { getGeneration } = await import('../../src/tools/catalog.ts');
  const h = harness({ OPENROUTER_MAX_RESULT_TEXT_CHARS: '50' });
  h.fake.on('GET /generation', json({ data: { blob: 'x'.repeat(100_000) } }));
  const res = await h.call(getGeneration, { id: 'gen-audit' });
  expect(textOf(res).length).toBeLessThanOrEqual(200);
});

test('security: an undecodable image is refused before upload', async () => {
  const { analyzeImage } = await import('../../src/tools/image.ts');
  const valid = Buffer.from(makePng());
  let offset = 8;
  let corrupt: Buffer | undefined;
  while (offset + 12 <= valid.length) {
    const length = valid.readUInt32BE(offset);
    const type = valid.toString('ascii', offset + 4, offset + 8);
    if (type === 'IDAT') {
      const bad = Buffer.from(valid);
      const at = offset + 8 + Math.floor(length / 2);
      bad[at] = (bad[at] ?? 0) ^ 0xff;
      corrupt = bad;
      break;
    }
    offset += 12 + length;
  }
  if (!corrupt) throw new Error('PNG fixture had no IDAT chunk');
  const h = harness();
  writeFileSync(path.join(h.dir, 'broken.png'), corrupt);
  h.fake.on('POST /chat/completions', json({ choices: [{ message: { content: 'ok' } }] }));
  const res = await h.call(analyzeImage, { image: 'broken.png' });
  expect(res.isError).toBe(true);
  expect(h.fake.count('POST /chat/completions')).toBe(0);
});

test('security: generate_image rejects a corrupt reference image before upload', async () => {
  const { generateImage } = await import('../../src/tools/image.ts');
  const valid = Buffer.from(makePng());
  let offset = 8;
  let corrupt: Buffer | undefined;
  while (offset + 12 <= valid.length) {
    const length = valid.readUInt32BE(offset);
    const type = valid.toString('ascii', offset + 4, offset + 8);
    if (type === 'IDAT') {
      const bad = Buffer.from(valid);
      const at = offset + 8 + Math.floor(length / 2);
      bad[at] = (bad[at] ?? 0) ^ 0xff;
      corrupt = bad;
      break;
    }
    offset += 12 + length;
  }
  if (!corrupt) throw new Error('PNG fixture had no IDAT chunk');
  const h = harness();
  writeFileSync(path.join(h.dir, 'broken.png'), corrupt);
  h.fake.on('POST /chat/completions', json({ choices: [{ message: { content: 'ok' } }] }));
  const res = await h.call(generateImage, {
    prompt: 'describe this',
    endpoint: 'chat',
    input_images: ['broken.png'],
  });
  expect(res.isError).toBe(true);
  expect(h.fake.count('POST /chat/completions')).toBe(0);
});
