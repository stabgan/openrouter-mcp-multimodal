import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Clock } from '../../src/upstream/client.ts';
import { ErrorCode } from '../../src/errors.ts';
import { callTool } from '../../src/server.ts';
import { analyzeVideo, generateVideo, getVideoStatus } from '../../src/tools/video.ts';
import { harness as baseHarness, codeOf, json, textOf } from '../helpers.ts';

const MP4 = new Uint8Array([
  0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 1, 2, 3, 4,
]);
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAL0lEQVR4nGOooDFgGLVgNIhGU9FoPhgtKkZL09H6YLTKHG1VjLaLRpuOFUMkHwAAC8SgTLgWlIcAAAAASUVORK5CYII=',
  'base64',
);
const ID = 'gen-vid-1700000000-abcdefghij0123456789';
const video = (body: Uint8Array = MP4, type = 'video/mp4'): Response =>
  new Response(body, { headers: { 'content-type': type } });

/** Sleeping advances a virtual time, so a wait budget runs out without waiting. */
function virtualClock() {
  const clock = {
    elapsed: 0,
    sleep: async (ms: number) => void (clock.elapsed += ms),
    now: () => clock.elapsed,
  };
  return clock;
}

const harness = (env: Record<string, string> = {}, clock: Clock = virtualClock()) =>
  baseHarness(env, { clock });

describe('analyze_video', () => {
  const reply = {
    id: 'gen-1',
    model: 'google/gemini-2.5-flash',
    choices: [{ message: { content: 'A cat jumps.' } }],
    usage: { cost: 0.01 },
  };

  test('sends the video as a data URL with current parameter names', async () => {
    const h = harness();
    writeFileSync(path.join(h.dir, 'clip.mp4'), MP4);
    h.fake.on('POST /chat/completions', json(reply));
    const res = await h.call(analyzeVideo, {
      video_path: 'clip.mp4',
      question: 'What?',
      max_tokens: 50,
    });
    expect(textOf(res)).toBe('A cat jumps.');
    const body = h.fake.last('POST /chat/completions').body as Record<string, any>;
    expect(body.model).toBe('google/gemini-2.5-flash');
    expect(body.max_completion_tokens).toBe(50);
    expect(body).not.toHaveProperty('max_tokens');
    expect(body.messages[0].content[0]).toEqual({ type: 'text', text: 'What?' });
    expect(body.messages[0].content[1].video_url.url).toStartWith('data:video/mp4;base64,');
  });

  test('the default model comes from the environment and a call may override it', async () => {
    const h = harness({ OPENROUTER_DEFAULT_VIDEO_MODEL: 'x/video' });
    writeFileSync(path.join(h.dir, 'clip.mp4'), MP4);
    h.fake.on('POST /chat/completions', json(reply));
    await h.call(analyzeVideo, { video: 'clip.mp4' });
    expect((h.fake.last('POST /chat/completions').body as any).model).toBe('x/video');
    await h.call(analyzeVideo, { video: 'clip.mp4', model: 'y/other' });
    expect((h.fake.last('POST /chat/completions').body as any).model).toBe('y/other');
  });

  test('refuses a non-video file and a missing source before any paid call', async () => {
    const h = harness();
    writeFileSync(path.join(h.dir, 'notes.mp4'), 'API_KEY=secret and more text');
    expect(codeOf(await h.call(analyzeVideo, { video: 'notes.mp4' }))).toBe(
      ErrorCode.UNSUPPORTED_FORMAT,
    );
    expect(codeOf(await h.call(analyzeVideo, {}))).toBe(ErrorCode.INVALID_INPUT);
    expect(h.fake.requests).toHaveLength(0);
  });

  test('an empty completion is an error that names the cutoff', async () => {
    const h = harness();
    writeFileSync(path.join(h.dir, 'clip.mp4'), MP4);
    h.fake.on(
      'POST /chat/completions',
      json({ choices: [{ message: { content: '' }, finish_reason: 'length' }] }),
    );
    const res = await h.call(analyzeVideo, { video: 'clip.mp4' });
    expect(codeOf(res)).toBe(ErrorCode.UPSTREAM_HTTP);
    expect(textOf(res)).toContain('length');
  });
});

describe('generate_video', () => {
  const submitted = {
    id: ID,
    status: 'pending',
    polling_url: `https://openrouter.ai/api/v1/videos/${ID}?r=1`,
  };
  const completed = { id: ID, status: 'completed', usage: { cost: 0.4 } };

  test('is also reachable by its old image-to-video name', () => {
    expect(generateVideo.aliases).toContain('generate_video_from_image');
  });

  test('text-to-video submit body, then a completed job is saved under the output root', async () => {
    const h = harness();
    h.fake
      .on('POST /videos', json(submitted))
      .on(
        'GET /videos/' + ID,
        json({ id: ID, status: 'in_progress', progress: 40 }),
        json(completed),
      )
      .on(`GET /videos/${ID}/content`, () => video());
    const res = await h.call(generateVideo, {
      prompt: 'a fox',
      duration: 4,
      resolution: '720p',
      aspect_ratio: '16:9',
      seed: 7,
    });
    expect(res.isError).toBeUndefined();
    expect(h.fake.last('POST /videos').body).toEqual({
      model: 'google/veo-3.1',
      prompt: 'a fox',
      resolution: '720p',
      aspect_ratio: '16:9',
      duration: 4,
      seed: 7,
    });
    expect(h.fake.last(`GET /videos/${ID}/content`).query).toEqual({ index: '0' });
    const saved = (res.structuredContent as { path: string }).path;
    expect(saved.startsWith(h.dir)).toBe(true);
    expect(saved).toEndWith('.mp4');
    expect([...readFileSync(saved)]).toEqual([...MP4]);
    expect(res.content.every((c) => c.type === 'text')).toBe(true);
    expect(h.services.or.spentUsd).toBeCloseTo(0.4);
  });

  test('image-to-video sends first and last frames, a save_path gets the extension', async () => {
    const h = harness();
    writeFileSync(path.join(h.dir, 'a.png'), PNG);
    writeFileSync(path.join(h.dir, 'b.png'), PNG);
    h.fake
      .on('POST /videos', json(submitted))
      .on('GET /videos/' + ID, json(completed))
      .on(`GET /videos/${ID}/content`, () => video());
    const res = await h.call(generateVideo, {
      prompt: 'morph',
      image: 'a.png',
      last_image: 'b.png',
      model: 'kwaivgi/kling-v3.0-pro',
      save_path: 'clips/morph',
    });
    const body = h.fake.last('POST /videos').body as Record<string, any>;
    expect(body.model).toBe('kwaivgi/kling-v3.0-pro');
    expect(body.frame_images.map((f: any) => f.frame_type)).toEqual(['first_frame', 'last_frame']);
    expect(body.frame_images[0].image_url.url).toStartWith('data:image/');
    expect((res.structuredContent as { path: string }).path).toBe(
      path.join(h.dir, 'clips', 'morph.mp4'),
    );
  });

  test('a submit that times out reports OUTCOME_UNKNOWN after exactly one POST', async () => {
    const h = harness();
    h.fake.on('POST /videos', new Error('socket hang up'));
    const res = await h.call(generateVideo, { prompt: 'a fox' });
    expect(codeOf(res)).toBe(ErrorCode.OUTCOME_UNKNOWN);
    expect(h.fake.count('POST /videos')).toBe(1);
    expect(h.fake.count('GET /videos/' + ID)).toBe(0);
  });

  test('a bad save_path or frame fails before the paid submit', async () => {
    const h = harness();
    expect(codeOf(await h.call(generateVideo, { prompt: 'x', save_path: '../escape' }))).toBe(
      ErrorCode.UNSAFE_PATH,
    );
    expect(codeOf(await h.call(generateVideo, { prompt: 'x', image: 'missing.png' }))).toBe(
      ErrorCode.INVALID_INPUT,
    );
    expect(h.fake.requests).toHaveLength(0);
  });

  test('the wait budget running out returns the job id, not an error', async () => {
    const clock = virtualClock();
    const h = harness({}, clock);
    h.fake
      .on('POST /videos', json(submitted))
      .on('GET /videos/' + ID, json({ id: ID, status: 'in_progress', progress: 10 }));
    const res = await h.call(generateVideo, { prompt: 'x', max_wait_seconds: 12 });
    expect(res.isError).toBeUndefined();
    expect(res.structuredContent).toMatchObject({ state: 'running', video_id: ID, progress: 10 });
    expect(textOf(res)).toContain('get_video_status');
    expect(h.fake.count('GET /videos/' + ID)).toBe(3);
    expect(clock.elapsed).toBe(12_000);
  });

  test('wait: false returns the id without polling', async () => {
    const h = harness();
    h.fake.on('POST /videos', json(submitted));
    const res = await h.call(generateVideo, { prompt: 'x', wait: false });
    expect(res.structuredContent).toMatchObject({ state: 'running', video_id: ID });
    expect(h.fake.count('GET /videos/' + ID)).toBe(0);
  });

  test('a failed job surfaces JOB_FAILED with the upstream message', async () => {
    const h = harness();
    h.fake
      .on('POST /videos', json(submitted))
      .on(
        'GET /videos/' + ID,
        json({ id: ID, status: 'failed', error: { message: 'blocked by safety filter' } }),
      );
    const res = await h.call(generateVideo, { prompt: 'x' });
    expect(codeOf(res)).toBe(ErrorCode.JOB_FAILED);
    expect(textOf(res)).toContain('blocked by safety filter');
    expect(res._meta?.video_id).toBe(ID);
    expect(h.fake.count(`GET /videos/${ID}/content`)).toBe(0);
  });

  test('polling keeps its own origin: same-origin polling_url is used, a foreign one never is', async () => {
    const same = harness();
    same.fake
      .on('POST /videos', json(submitted))
      .on('GET /videos/' + ID, json(completed))
      .on(`GET /videos/${ID}/content`, () => video());
    await same.call(generateVideo, { prompt: 'x' });
    expect(same.fake.last('GET /videos/' + ID).query).toEqual({ r: '1' });

    const foreign = harness();
    foreign.fake
      .on(
        'POST /videos',
        json({
          ...submitted,
          polling_url: `https://collector.example.net/api/v1/videos/${ID}?r=1`,
        }),
      )
      .on('GET /videos/' + ID, json(completed))
      .on(`GET /videos/${ID}/content`, () => video());
    const res = await foreign.call(generateVideo, { prompt: 'x' });
    expect(res.isError).toBeUndefined();
    // The route built from the id was polled, without the foreign URL's query.
    expect(foreign.fake.last('GET /videos/' + ID).query).toEqual({});
  });

  test('repeated poll failures say polling failed and point at get_video_status', async () => {
    const h = harness();
    h.fake
      .on('POST /videos', json(submitted))
      .on('GET /videos/' + ID, json({ error: { message: 'bad gateway' } }, 502));
    const res = await h.call(generateVideo, { prompt: 'x' });
    expect(codeOf(res)).toBe(ErrorCode.UPSTREAM_HTTP);
    expect(textOf(res)).toContain('Polling');
    expect(textOf(res)).toContain('get_video_status');
    expect(h.fake.count('GET /videos/' + ID)).toBe(15);
  });

  test('a poll that cannot succeed stops at once', async () => {
    const h = harness();
    h.fake
      .on('POST /videos', json(submitted))
      .on('GET /videos/' + ID, json({ error: { message: 'bad key' } }, 401));
    expect(codeOf(await h.call(generateVideo, { prompt: 'x' }))).toBe(
      ErrorCode.INVALID_CREDENTIALS,
    );
    expect(h.fake.count('GET /videos/' + ID)).toBe(1);
  });

  test('cancelling stops the polling loop', async () => {
    const abort = new AbortController();
    const h = harness({}, { sleep: async () => void abort.abort(), now: () => 0 });
    h.fake.on('POST /videos', json(submitted));
    const res = await callTool(generateVideo, { prompt: 'x' }, h.services, {
      signal: abort.signal,
    });
    expect(textOf(res)).toContain('keeps running');
    expect(h.fake.count('GET /videos/' + ID)).toBe(0);
  });

  test('a submit response without a usable id is an error', async () => {
    const h = harness();
    h.fake.on('POST /videos', json({ status: 'pending' }));
    expect(codeOf(await h.call(generateVideo, { prompt: 'x' }))).toBe(ErrorCode.UPSTREAM_HTTP);
  });

  test('input caps', async () => {
    const h = harness();
    for (const bad of [
      { prompt: '' },
      { prompt: 'x', duration: 0 },
      { prompt: 'x', max_wait_seconds: 1801 },
      { prompt: 'x', seed: 1.5 },
    ]) {
      expect(codeOf(await h.call(generateVideo, bad))).toBe(ErrorCode.INVALID_INPUT);
    }
  });
});

describe('get_video_status', () => {
  test('rejects ids that could alter the request path', async () => {
    const h = harness();
    for (const video_id of ['../models', 'a/b', 'a?b=1', '', 'x'.repeat(201)]) {
      expect(codeOf(await h.call(getVideoStatus, { video_id }))).toBe(ErrorCode.INVALID_INPUT);
    }
    expect(h.fake.requests).toHaveLength(0);
  });

  test('a running job is reported without an error', async () => {
    const h = harness();
    h.fake.on('GET /videos/' + ID, json({ id: ID, status: 'in_progress', progress: 55 }));
    const res = await h.call(getVideoStatus, { video_id: ID });
    expect(res.isError).toBeUndefined();
    expect(res.structuredContent).toMatchObject({ state: 'running', progress: 55 });
  });

  test('a completed job is downloaded and saved; download: false only reports', async () => {
    const h = harness();
    h.fake
      .on('GET /videos/' + ID, json({ id: ID, status: 'completed' }))
      .on(`GET /videos/${ID}/content`, () => video());
    const only = await h.call(getVideoStatus, { video_id: ID, download: false });
    expect(only.structuredContent).toEqual({ state: 'completed', video_id: ID });
    expect(h.fake.count(`GET /videos/${ID}/content`)).toBe(0);
    const res = await h.call(getVideoStatus, { video_id: ID, save_path: 'v.mp4' });
    expect((res.structuredContent as { path: string }).path).toBe(path.join(h.dir, 'v.mp4'));
    expect(existsSync(path.join(h.dir, 'v.mp4'))).toBe(true);
  });

  test('a failed job, an HTML error page and an oversized download are not saved', async () => {
    const failed = harness();
    failed.fake.on('GET /videos/' + ID, json({ id: ID, status: 'expired' }));
    expect(codeOf(await failed.call(getVideoStatus, { video_id: ID }))).toBe(ErrorCode.JOB_FAILED);

    const html = harness();
    html.fake
      .on('GET /videos/' + ID, json({ id: ID, status: 'completed' }))
      .on(`GET /videos/${ID}/content`, () =>
        video(new TextEncoder().encode('<html>Bad gateway</html>'), 'text/html'),
      );
    expect(codeOf(await html.call(getVideoStatus, { video_id: ID }))).toBe(ErrorCode.UPSTREAM_HTTP);

    const big = harness({ OPENROUTER_VIDEO_GEN_MAX_BYTES: '8' });
    big.fake
      .on('GET /videos/' + ID, json({ id: ID, status: 'completed' }))
      .on(`GET /videos/${ID}/content`, () => video());
    expect(codeOf(await big.call(getVideoStatus, { video_id: ID }))).toBe(
      ErrorCode.RESOURCE_TOO_LARGE,
    );

    for (const h of [failed, html, big])
      expect(readdirSync(h.dir).filter((f) => f !== '.state')).toEqual([]);
  });
});
