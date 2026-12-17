import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { ErrorCode } from '../../src/errors.ts';
import { sniff } from '../../src/io/media.ts';
import { analyzeImage, generateImage } from '../../src/tools/image.ts';
import { codeOf, harness, json, textOf } from '../helpers.ts';

/** A valid PNG of flat colour, built from raw chunks because Bun.Image cannot take raw pixels. */
function makePng(width = 32, height = 32, shade = 120): Uint8Array {
  const chunk = (type: string, data: Uint8Array): Buffer => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(Bun.hash.crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8-bit RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, shade)]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', new Uint8Array()),
  ]);
}

/** Request bodies are inspected loosely: the tests assert shape, not types. */
type Body = Record<string, any>;

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');
const PNG = makePng();
const PNG_DATA_URL = `data:image/png;base64,${b64(PNG)}`;
const chatReply = (images: unknown[], content = 'here you go') =>
  json({
    id: 'gen-1',
    model: 'm/img',
    usage: { cost: 0.04, total_tokens: 9 },
    choices: [{ message: { content, images } }],
  });

describe('test fixture', () => {
  test('makePng produces a PNG that sniffs and decodes', async () => {
    expect(sniff(PNG)).toBe('image/png');
    expect((await new Bun.Image(PNG).metadata()).width).toBe(32);
  });
});

describe('analyze_image', () => {
  const answer = {
    id: 'gen-a',
    model: 'v/m',
    usage: { cost: 0.001 },
    choices: [{ message: { content: 'a flat grey square' } }],
  };

  test('sends text then each small image unchanged as a data URL, with current field names', async () => {
    const h = harness({ OPENROUTER_DEFAULT_MODEL: 'v/default' });
    writeFileSync(path.join(h.dir, 'a.png'), PNG);
    h.fake.on('POST /chat/completions', json(answer));
    const res = await h.call(analyzeImage, {
      image_path: 'a.png',
      images: [PNG_DATA_URL],
      question: 'What colour?',
      max_tokens: 50,
      provider: { only: ['acme'] },
    });
    expect(textOf(res)).toBe('a flat grey square');
    expect(res._meta).toMatchObject({ id: 'gen-a', model: 'v/m', usage: { cost: 0.001 } });
    const body = h.fake.last('POST /chat/completions').body as Body;
    expect(body.model).toBe('v/default');
    expect(body.max_completion_tokens).toBe(50);
    expect(body.max_tokens).toBeUndefined();
    expect(body.provider).toEqual({ only: ['acme'] });
    const content = body.messages[0].content;
    expect(content[0]).toEqual({ type: 'text', text: 'What colour?' });
    expect(content).toHaveLength(3);
    for (const part of content.slice(1)) {
      expect(part.type).toBe('image_url');
      expect(part.image_url.url).toStartWith('data:image/png;base64,');
    }
  });

  test('a text file renamed .png is refused before any request', async () => {
    const h = harness();
    writeFileSync(path.join(h.dir, 'notes.png'), 'this is definitely not an image, just text');
    const res = await h.call(analyzeImage, { image: 'notes.png' });
    expect(codeOf(res)).toBe(ErrorCode.UNSUPPORTED_FORMAT);
    expect(h.fake.requests).toHaveLength(0);
  });

  test('.env is refused before any request, even with image bytes inside', async () => {
    const h = harness();
    writeFileSync(path.join(h.dir, '.env'), PNG);
    const res = await h.call(analyzeImage, { image: '.env' });
    expect(codeOf(res)).toBe(ErrorCode.UNSAFE_PATH);
    expect(h.fake.requests).toHaveLength(0);
  });

  test('one bad image among several stops the whole call before it is billed', async () => {
    const h = harness();
    const res = await h.call(analyzeImage, {
      image: PNG_DATA_URL,
      images: ['data:image/png;base64,AAAA'],
    });
    expect(res.isError).toBe(true);
    expect(h.fake.requests).toHaveLength(0);
  });

  test('input caps and the missing image never reach the network', async () => {
    const h = harness();
    expect(codeOf(await h.call(analyzeImage, { question: 'hi' }))).toBe(ErrorCode.INVALID_INPUT);
    expect(
      codeOf(
        await h.call(analyzeImage, { image: PNG_DATA_URL, images: Array(9).fill(PNG_DATA_URL) }),
      ),
    ).toBe(ErrorCode.INVALID_INPUT);
    expect(
      codeOf(await h.call(analyzeImage, { image: PNG_DATA_URL, question: 'x'.repeat(20_001) })),
    ).toBe(ErrorCode.INVALID_INPUT);
    expect(h.fake.requests).toHaveLength(0);
  });

  test('a failed paid request is sent once; an empty answer is an error', async () => {
    const h = harness();
    h.fake.on('POST /chat/completions', json({ error: { message: 'boom' } }, 500));
    expect(codeOf(await h.call(analyzeImage, { image: PNG_DATA_URL }))).toBe(
      ErrorCode.UPSTREAM_HTTP,
    );
    expect(h.fake.count('POST /chat/completions')).toBe(1);

    const h2 = harness();
    h2.fake.on('POST /chat/completions', json({ choices: [{ message: { content: '  ' } }] }));
    expect(codeOf(await h2.call(analyzeImage, { image: PNG_DATA_URL }))).toBe(
      ErrorCode.UPSTREAM_HTTP,
    );
  });

  test('text parts are joined when the model answers with a part list', async () => {
    const h = harness();
    const content = [
      { type: 'text', text: 'one ' },
      { type: 'text', text: 'two' },
    ];
    h.fake.on('POST /chat/completions', json({ choices: [{ message: { content } }] }));
    expect(textOf(await h.call(analyzeImage, { image: PNG_DATA_URL }))).toBe('one two');
  });
});

describe('generate_image on the chat endpoint', () => {
  test('request body asks for image and text and carries references and image_config', async () => {
    const h = harness();
    writeFileSync(path.join(h.dir, 'ref.png'), PNG);
    h.fake.on('POST /chat/completions', chatReply([{ image_url: { url: PNG_DATA_URL } }]));
    const res = await h.call(generateImage, {
      prompt: 'a cat',
      model: 'g/img',
      endpoint: 'chat',
      input_images: ['ref.png'],
      aspect_ratio: '16:9',
      image_config: { image_size: '2K' },
      provider: { order: ['acme'] },
      save_path: 'out/cat.png',
    });
    expect(res.isError).toBeUndefined();
    const body = h.fake.last('POST /chat/completions').body as Body;
    expect(body.model).toBe('g/img');
    expect(body.modalities).toEqual(['image', 'text']);
    expect(body.image_config).toEqual({ aspect_ratio: '16:9', image_size: '2K' });
    expect(body.provider).toEqual({ order: ['acme'] });
    expect(body.messages[0].content[0]).toEqual({ type: 'text', text: 'a cat' });
    expect(body.messages[0].content[1].image_url.url).toStartWith('data:image/png;base64,');
    expect(h.fake.requests.map((r) => r.path)).toEqual(['/chat/completions']);

    const saved = path.join(h.dir, 'out', 'cat.png');
    expect(readFileSync(saved).equals(Buffer.from(PNG))).toBe(true);
    expect(textOf(res)).toContain(saved);
    expect(res.structuredContent?.images).toEqual([
      { path: saved, mime: 'image/png', bytes: PNG.length },
    ]);
    // A named file is not also echoed inline.
    expect(res.content.some((c) => c.type === 'image')).toBe(false);
    expect(res._meta).toMatchObject({ id: 'gen-1', endpoint: 'chat', usage: { cost: 0.04 } });
  });

  test('a plain prompt is sent as a string and without image_config', async () => {
    const h = harness();
    h.fake.on('POST /chat/completions', chatReply([{ image_url: { url: PNG_DATA_URL } }]));
    await h.call(generateImage, { prompt: 'a cat', endpoint: 'chat' });
    const body = h.fake.last('POST /chat/completions').body as Body;
    expect(body.model).toBe('google/gemini-2.5-flash-image');
    expect(body.messages[0].content).toBe('a cat');
    expect(body.image_config).toBeUndefined();
  });

  test('a model that answers without an image is an error that quotes its text', async () => {
    const h = harness();
    h.fake.on('POST /chat/completions', chatReply([], 'I cannot draw that'));
    const res = await h.call(generateImage, { prompt: 'x', endpoint: 'chat' });
    expect(codeOf(res)).toBe(ErrorCode.UPSTREAM_REFUSED);
    expect(textOf(res)).toContain('I cannot draw that');
  });

  test('bytes that are not an image are refused, whatever the data URL claims', async () => {
    const h = harness();
    const html = `data:image/png;base64,${b64(Buffer.from('<html>error page from a proxy</html>'))}`;
    h.fake.on('POST /chat/completions', chatReply([{ image_url: { url: html } }]));
    const res = await h.call(generateImage, { prompt: 'x', endpoint: 'chat' });
    expect(codeOf(res)).toBe(ErrorCode.UPSTREAM_HTTP);
    expect(readdirSync(h.dir).filter((f) => f !== '.state')).toEqual([]);
  });

  test('a failed paid request is sent once', async () => {
    const h = harness();
    h.fake.on('POST /chat/completions', json({ error: { message: 'boom' } }, 500));
    expect(codeOf(await h.call(generateImage, { prompt: 'x', endpoint: 'chat' }))).toBe(
      ErrorCode.UPSTREAM_HTTP,
    );
    expect(h.fake.count('POST /chat/completions')).toBe(1);
  });
});

describe('generate_image on the images endpoint', () => {
  test('request body for a typical call, and a b64_json answer', async () => {
    const h = harness();
    h.fake.on('POST /images', json({ data: [{ b64_json: b64(PNG) }], usage: { cost: 0.02 } }));
    const res = await h.call(generateImage, {
      prompt: 'a dog',
      model: 'bfl/flux',
      endpoint: 'images',
      n: 1,
      aspect_ratio: '1:1',
      quality: 'high',
      output_format: 'png',
      resolution: '2K',
      input_images: [PNG_DATA_URL],
    });
    expect(res.isError).toBeUndefined();
    const body = h.fake.last('POST /images').body as Body;
    expect(body).toMatchObject({
      model: 'bfl/flux',
      prompt: 'a dog',
      n: 1,
      aspect_ratio: '1:1',
      quality: 'high',
      output_format: 'png',
      resolution: '2K',
    });
    expect(body.input_references[0].type).toBe('image_url');
    expect(body.modalities).toBeUndefined();
    expect(res.structuredContent?.images).toHaveLength(1);
    expect(res._meta?.usage).toEqual({ cost: 0.02 });
  });

  test('a url answer on the OpenRouter host is downloaded through the client', async () => {
    const h = harness();
    h.fake.on(
      'POST /images',
      json({ data: [{ url: 'https://openrouter.ai/api/v1/files/img.png' }] }),
    );
    h.fake.on(
      'GET /files/img.png',
      () => new Response(PNG, { headers: { 'content-type': 'image/png' } }),
    );
    const res = await h.call(generateImage, {
      prompt: 'x',
      endpoint: 'images',
      save_path: 'u.png',
    });
    expect(res.isError).toBeUndefined();
    expect(readFileSync(path.join(h.dir, 'u.png')).equals(Buffer.from(PNG))).toBe(true);
  });

  describe('a url answer on another host', () => {
    let server: ReturnType<typeof Bun.serve>;
    const seen: Array<string | null> = [];
    beforeAll(() => {
      server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: (req) => {
          seen.push(req.headers.get('authorization'));
          return req.url.endsWith('/page.html')
            ? new Response('<html>nope</html>', { headers: { 'content-type': 'text/html' } })
            : new Response(PNG, { headers: { 'content-type': 'image/png' } });
        },
      });
    });
    afterAll(() => {
      void server.stop(true);
    });

    test('is fetched without the API key and saved', async () => {
      const h = harness({}, { net: { allowLoopback: true } });
      h.fake.on('POST /images', json({ data: [{ url: `http://127.0.0.1:${server.port}/a.png` }] }));
      const res = await h.call(generateImage, {
        prompt: 'x',
        endpoint: 'images',
        save_path: 'far.png',
      });
      expect(res.isError).toBeUndefined();
      expect(readFileSync(path.join(h.dir, 'far.png')).equals(Buffer.from(PNG))).toBe(true);
      expect(seen).toEqual([null]);
    });

    test('one bad item does not discard the paid good one', async () => {
      const h = harness({}, { net: { allowLoopback: true } });
      h.fake.on(
        'POST /images',
        json({
          data: [{ b64_json: b64(PNG) }, { url: `http://127.0.0.1:${server.port}/page.html` }],
        }),
      );
      const res = await h.call(generateImage, {
        prompt: 'x',
        endpoint: 'images',
        n: 2,
        save_path: 'pair.png',
      });
      expect(res.isError).toBeUndefined();
      expect(res.structuredContent?.images).toHaveLength(1);
      expect(res.structuredContent?.failures).toHaveLength(1);
      expect(textOf(res)).toContain('Image 2 failed');
      expect(existsSync(path.join(h.dir, 'pair-1.png'))).toBe(true);
    });
  });

  test('several images get -1, -2 suffixes and the real extension', async () => {
    const h = harness();
    const jpeg = await new Bun.Image(PNG).jpeg().bytes();
    h.fake.on('POST /images', json({ data: [{ b64_json: b64(PNG) }, { b64_json: b64(jpeg) }] }));
    const res = await h.call(generateImage, {
      prompt: 'x',
      endpoint: 'images',
      n: 2,
      save_path: 'sub/pic.jpg',
    });
    const names = (res.structuredContent?.images as Array<{ path: string }>).map((i) =>
      path.basename(i.path),
    );
    expect(names).toEqual(['pic-1.png', 'pic-2.jpg']);
    expect(readdirSync(path.join(h.dir, 'sub')).sort()).toEqual(['pic-1.png', 'pic-2.jpg']);
  });

  test('an image above the inline cap is saved under openrouter-output, not dropped', async () => {
    const h = harness({ OPENROUTER_MAX_INLINE_IMAGE_BYTES: '100' });
    h.fake.on('POST /images', json({ data: [{ b64_json: b64(PNG) }] }));
    const res = await h.call(generateImage, { prompt: 'x', endpoint: 'images' });
    const [image] = res.structuredContent?.images as Array<{ path: string }>;
    expect(image!.path).toStartWith(path.join(h.dir, 'openrouter-output'));
    expect(readFileSync(image!.path).equals(Buffer.from(PNG))).toBe(true);
    expect(res.content.some((c) => c.type === 'image')).toBe(false);
    expect(textOf(res)).toContain(image!.path);
  });

  test('a small image with no save_path comes back inline only', async () => {
    const h = harness();
    h.fake.on('POST /images', json({ data: [{ b64_json: b64(PNG) }] }));
    const res = await h.call(generateImage, { prompt: 'x', endpoint: 'images' });
    expect(res.content.some((c) => c.type === 'image')).toBe(true);
    expect((res.structuredContent?.images as Array<{ path?: string }>)[0]!.path).toBeUndefined();
    expect(existsSync(path.join(h.dir, 'openrouter-output'))).toBe(false);
  });

  test('a failed paid request is sent once', async () => {
    const h = harness();
    h.fake.on('POST /images', json({ error: { message: 'boom' } }, 500));
    const res = await h.call(generateImage, { prompt: 'x', endpoint: 'images' });
    expect(codeOf(res)).toBe(ErrorCode.UPSTREAM_HTTP);
    expect(h.fake.count('POST /images')).toBe(1);
  });
});

describe('endpoint selection and guards', () => {
  const catalog = {
    data: [
      { id: 'bfl/flux', architecture: { output_modalities: ['image'] } },
      {
        id: 'google/gemini-2.5-flash-image',
        architecture: { output_modalities: ['image', 'text'] },
      },
    ],
    links: { next: null },
  };

  test('auto uses /images for models that cannot output text, and /chat/completions otherwise', async () => {
    const h = harness();
    h.fake.on('GET /models', json(catalog));
    h.fake.on('POST /images', json({ data: [{ b64_json: b64(PNG) }] }));
    h.fake.on('POST /chat/completions', chatReply([{ image_url: { url: PNG_DATA_URL } }]));
    await h.call(generateImage, { prompt: 'x', model: 'bfl/flux:nitro' });
    expect(h.fake.count('POST /images')).toBe(1);
    await h.call(generateImage, { prompt: 'x' });
    await h.call(generateImage, { prompt: 'x', model: 'not/in-catalog' });
    expect(h.fake.count('POST /chat/completions')).toBe(2);
    expect(h.fake.count('GET /models')).toBe(1);
  });

  test('an explicit endpoint never consults the catalog', async () => {
    const h = harness();
    h.fake.on('POST /images', json({ data: [{ b64_json: b64(PNG) }] }));
    await h.call(generateImage, { prompt: 'x', endpoint: 'images' });
    expect(h.fake.count('GET /models')).toBe(0);
  });

  test('unsafe save_path, bad reference and oversized input fail before the paid request', async () => {
    const h = harness();
    writeFileSync(path.join(h.dir, 'notes.png'), 'plain text pretending to be a picture');
    const cases = [
      { prompt: 'x', endpoint: 'chat', save_path: '../escape.png' },
      { prompt: 'x', endpoint: 'chat', input_images: ['notes.png'] },
      { prompt: 'x', endpoint: 'chat', input_images: ['.env'] },
      { prompt: 'x', endpoint: 'images', n: 11 },
      { prompt: 'x', endpoint: 'images', aspect_ratio: 'wide' },
      { prompt: 'x', endpoint: 'images', input_images: Array(17).fill(PNG_DATA_URL) },
      { prompt: '' },
    ];
    for (const args of cases) expect((await h.call(generateImage, args)).isError).toBe(true);
    expect(codeOf(await h.call(generateImage, cases[0]))).toBe(ErrorCode.UNSAFE_PATH);
    expect(h.fake.requests).toHaveLength(0);
  });

  test('the former dedicated tool name still resolves', () => {
    expect(generateImage.aliases).toContain('generate_image_dedicated');
    expect(generateImage.writesFiles).toBe(true);
  });
});
