import { describe, expect, test } from 'bun:test';
import { symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { definedInDotenv, loadConfig } from '../../src/config.ts';
import { ErrorCode, sanitize } from '../../src/errors.ts';
import { loadMedia, sniff } from '../../src/io/media.ts';
import { resolveInputPath, resolveOutputPath } from '../../src/io/sandbox.ts';
import { deliver } from '../../src/results.ts';
import { catalogId } from '../../src/upstream/catalog.ts';
import { embedText } from '../../src/tools/embed.ts';
import { getModelInfo, searchModels, validateModel } from '../../src/tools/catalog.ts';
import { codeOf, harness, json } from '../helpers.ts';

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const models = {
  data: [
    {
      id: 'openai/gpt-4o',
      architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
    },
    {
      id: 'meta/llama:free',
      architecture: { input_modalities: ['text'], output_modalities: ['text'] },
    },
    {
      id: 'openai/tts-1',
      architecture: { input_modalities: ['text'], output_modalities: ['speech'] },
    },
  ],
  links: { next: null },
};

describe('client', () => {
  const ok = { data: [{ index: 0, embedding: [0.1, 0.2] }], model: 'm', usage: { cost: 0.002 } };

  test('sends the key, the new title header and tracks spend', async () => {
    const h = harness();
    h.fake.on('POST /embeddings', json(ok));
    const res = await h.call(embedText, { input: 'hi' });
    expect(res.isError).toBeUndefined();
    const req = h.fake.last('POST /embeddings');
    expect(req.headers.authorization).toBe('Bearer sk-or-v1-test');
    expect(req.headers['x-openrouter-title']).toBe('openrouter-mcp-multimodal');
    expect(h.services.or.spentUsd).toBeCloseTo(0.002);
  });

  test('a paid POST is not retried after a timeout or a 500', async () => {
    for (const reply of [new Error('socket hang up'), json({ error: { message: 'boom' } }, 500)]) {
      const h = harness();
      h.fake.on('POST /embeddings', reply);
      const res = await h.call(embedText, { input: 'hi' });
      expect(res.isError).toBe(true);
      expect(h.fake.count('POST /embeddings')).toBe(1);
    }
  });

  test('a paid POST is retried on 429 and reports retry_after when it gives up', async () => {
    const h = harness();
    h.fake.on(
      'POST /embeddings',
      json({ error: { message: 'slow down' } }, 429, { 'retry-after': '2' }),
    );
    const res = await h.call(embedText, { input: 'hi' });
    expect(codeOf(res)).toBe(ErrorCode.RATE_LIMITED);
    expect(res._meta?.retry_after_seconds).toBe(2);
    expect(h.fake.count('POST /embeddings')).toBe(3);
  });

  test('reads are retried on 5xx', async () => {
    const h = harness();
    h.fake.on('GET /models', json({}, 502), json(models));
    expect(codeOf(await h.call(validateModel, { model: 'openai/gpt-4o' }))).toBeUndefined();
    expect(h.fake.count('GET /models')).toBe(2);
  });

  test('status maps to stable codes', async () => {
    const cases: Array<[number, string, string]> = [
      [401, 'bad key', ErrorCode.INVALID_CREDENTIALS],
      [402, 'no credit', ErrorCode.CREDITS_EXHAUSTED],
      [404, 'No endpoints found for model x', ErrorCode.MODEL_NOT_FOUND],
      [404, 'route missing', ErrorCode.NOT_FOUND],
      [524, 'edge timeout', ErrorCode.UPSTREAM_TIMEOUT],
    ];
    for (const [status, message, code] of cases) {
      const h = harness();
      h.fake.on('POST /embeddings', json({ error: { message } }, status));
      expect(codeOf(await h.call(embedText, { input: 'hi' }))).toBe(code);
    }
  });

  test('session budget blocks further paid calls', async () => {
    const h = harness({ OPENROUTER_SESSION_BUDGET_USD: '0.001' });
    h.fake.on('POST /embeddings', json(ok));
    await h.call(embedText, { input: 'hi' });
    expect(codeOf(await h.call(embedText, { input: 'again' }))).toBe(ErrorCode.CREDITS_EXHAUSTED);
    expect(h.fake.count('POST /embeddings')).toBe(1);
  });

  test('invalid arguments never reach the network', async () => {
    const h = harness();
    expect(codeOf(await h.call(embedText, { input: '' }))).toBe(ErrorCode.INVALID_INPUT);
    expect(h.fake.requests).toHaveLength(0);
  });
});

describe('catalog', () => {
  test('concurrent first lookups share the fresh disk cache without fetching', async () => {
    const h = harness();
    await Bun.write(
      path.join(h.cfg.stateDir, 'catalog.json'),
      JSON.stringify({
        savedAt: Date.now(),
        models: models.data,
      }),
    );
    const results = await Promise.all(
      Array.from({ length: 8 }, () => h.call(validateModel, { model: 'openai/gpt-4o:tee' })),
    );
    expect(h.fake.requests).toHaveLength(0);
    for (const res of results) expect(res.structuredContent?.valid).toBe(true);
  });

  test('prefers real TEE records and intersects capability filters before pagination', async () => {
    const h = harness();
    const variant = {
      id: 'acme/m:tee',
      context_length: 128000,
      is_open_weight: true,
      supported_parameters: ['tools', 'structured_outputs'],
      pricing: { prompt: '0.01' },
    };
    h.fake.on(
      'GET /models',
      json({
        data: [
          { id: 'acme/m' },
          variant,
          { ...variant, id: 'b/y', context_length: 1000 },
          { ...variant, id: 'c/y', supported_parameters: ['tools'] },
          { ...variant, id: 'd/y', is_open_weight: false },
        ],
      }),
    );
    const info = await h.call(getModelInfo, { model: 'ACME/M:TEE:nitro' });
    expect(info.structuredContent).toMatchObject(variant);
    const res = await h.call(searchModels, {
      min_context_length: 128000,
      is_open_weight: true,
      supported_parameters: variant.supported_parameters,
      limit: 1,
    });
    expect(res.structuredContent).toMatchObject({ total: 1, models: [{ id: variant.id }] });
    expect((await h.call(searchModels, { query: ':tee' })).structuredContent?.total).toBe(1);
    expect(h.fake.count('GET /models')).toBe(1);
  });

  test('object-prototype names are not models', async () => {
    const h = harness();
    h.fake.on('GET /models', json(models));
    for (const model of ['constructor', 'toString', '__proto__']) {
      const res = await h.call(validateModel, { model });
      expect(res.structuredContent?.valid).toBe(false);
    }
  });

  test('asks for every modality and loads once', async () => {
    const h = harness();
    h.fake.on('GET /models', json(models));
    await h.call(validateModel, { model: 'openai/gpt-4o' });
    await h.call(searchModels, { output: ['speech'] });
    expect(h.fake.count('GET /models')).toBe(1);
    expect(h.fake.last('GET /models').query.output_modalities).toBe('all');
  });

  test(':free is a catalog variant; routing suffixes are not', async () => {
    expect(catalogId('a/b:batch:TEE:floor')).toBe('a/b:batch');
    expect(catalogId('meta/llama:free:nitro')).toBe('meta/llama:free');
    expect(catalogId('openai/gpt-4o:floor:online')).toBe('openai/gpt-4o');
    const h = harness();
    h.fake.on('GET /models', json(models));
    const free = await h.call(getModelInfo, { model: 'META/llama:free:nitro' });
    expect(free.structuredContent?.id).toBe('meta/llama:free');
    expect(codeOf(await h.call(getModelInfo, { model: 'meta/llama' }))).toBe(
      ErrorCode.MODEL_NOT_FOUND,
    );
  });

  test('serves the old copy when a refresh fails', async () => {
    const h = harness({ OPENROUTER_MODEL_CACHE_TTL_MS: '1' });
    h.fake.on('GET /models', json(models), json({ error: { message: 'down' } }, 503));
    await h.call(validateModel, { model: 'openai/gpt-4o' });
    await Bun.sleep(5);
    const res = await h.call(validateModel, { model: 'openai/gpt-4o' });
    expect(res.structuredContent?.valid).toBe(true);
    expect(res._meta?.catalog).toMatchObject({ stale: true });
  });
});

describe('sandbox and media', () => {
  test('refuses media under a credential directory even when it is the input root', async () => {
    const h = harness();
    const inputRoot = path.join(h.dir, '.ssh');
    await Bun.write(path.join(inputRoot, 'photo.png'), PNG);
    await expect(resolveInputPath('photo.png', { ...h.cfg, inputRoot })).rejects.toMatchObject({
      code: ErrorCode.UNSAFE_PATH,
    });
  });

  test('refuses paths outside the root, through symlinks, and secrets inside it', async () => {
    const h = harness();
    writeFileSync(path.join(h.dir, '.env'), 'SECRET=1');
    const outside = harness().dir;
    writeFileSync(path.join(outside, 'hosts'), 'outside');
    symlinkSync(outside, path.join(h.dir, 'link'), 'junction');
    for (const p of [
      '../outside.png',
      '/etc/hosts',
      'link/hosts',
      '.env',
      '.git/config',
      'id_rsa',
    ]) {
      await expect(resolveInputPath(p, h.cfg)).rejects.toMatchObject({
        code: ErrorCode.UNSAFE_PATH,
      });
    }
    await expect(resolveOutputPath('../x.png', h.cfg)).rejects.toMatchObject({
      code: ErrorCode.UNSAFE_PATH,
    });
    await expect(resolveOutputPath('link/x.png', h.cfg)).rejects.toMatchObject({
      code: ErrorCode.UNSAFE_PATH,
    });
    expect(await resolveOutputPath('new/dir/x.png', h.cfg)).toBe(path.join(h.dir, 'new/dir/x.png'));
  });

  test('a text file is never accepted as media, whatever it is called', async () => {
    const h = harness();
    writeFileSync(path.join(h.dir, 'notes.png'), 'API_KEY=sk-or-v1-abcdef');
    await expect(loadMedia('notes.png', 'image', h.services)).rejects.toMatchObject({
      code: ErrorCode.UNSUPPORTED_FORMAT,
    });
    writeFileSync(path.join(h.dir, 'real.png'), PNG);
    expect((await loadMedia('real.png', 'image', h.services)).mime).toBe('image/png');
    await expect(loadMedia('real.png', 'audio', h.services)).rejects.toMatchObject({
      code: ErrorCode.UNSUPPORTED_FORMAT,
    });
  });

  test('oversize files are refused before reading', async () => {
    const h = harness({ OPENROUTER_MAX_IMAGE_BYTES: '8' });
    writeFileSync(path.join(h.dir, 'big.png'), PNG);
    await expect(loadMedia('big.png', 'image', h.services)).rejects.toMatchObject({
      code: ErrorCode.RESOURCE_TOO_LARGE,
    });
  });

  test('raw PCM is not mistaken for MP3', () => {
    expect(sniff(new Uint8Array([0xff, 0xff, 0x00, 0, 0, 0, 0, 0, 0, 0, 0, 0]))).toBeUndefined();
    expect(sniff(new Uint8Array([0xff, 0xfb, 0x90, 0x64, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe(
      'audio/mpeg',
    );
  });

  test('large output is saved, never dropped', async () => {
    const h = harness({ OPENROUTER_MAX_INLINE_IMAGE_BYTES: '4' });
    const out = await deliver(PNG, 'image/png', 'image', h.cfg);
    expect(out.block).toBeUndefined();
    expect(out.path).toStartWith(path.join(h.dir, 'openrouter-output', 'image-'));
    expect(await Bun.file(out.path!).bytes()).toEqual(PNG);
  });
});

describe('config and redaction', () => {
  test('a .env file cannot switch the sandbox off', () => {
    const h = harness();
    writeFileSync(path.join(h.dir, '.env'), 'OPENROUTER_ALLOW_UNSAFE_PATHS=1\n');
    expect(definedInDotenv('OPENROUTER_ALLOW_UNSAFE_PATHS', h.dir)).toBe(true);
    const env = { OPENROUTER_API_KEY: 'k', OPENROUTER_ALLOW_UNSAFE_PATHS: '1' };
    expect(loadConfig(env, h.dir).unsafePaths).toBe(false);
    expect(loadConfig(env, path.join(h.dir, '..')).unsafePaths).toBe(true);
  });

  test('keys and inline payloads are scrubbed from messages', () => {
    const out = sanitize(`Bearer abc sk-or-v1-deadbeef data:image/png;base64,${'A'.repeat(100)}`);
    expect(out).not.toContain('deadbeef');
    expect(out).not.toContain('AAAA');
  });
});
