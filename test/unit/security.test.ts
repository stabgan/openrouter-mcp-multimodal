import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { generateAudio } from '../../src/tools/audio.ts';
import { chatCompletion } from '../../src/tools/chat.ts';
import { analyzeImage } from '../../src/tools/image.ts';
import { harness, json, makePng } from '../helpers.ts';

const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(16)]);

test('security: concurrent paid calls cannot exceed the session spend budget', async () => {
  const h = harness({ OPENROUTER_SESSION_BUDGET_USD: '0.01' });
  const route = 'POST /chat/completions';
  const reply = (cost: number) =>
    json({
      id: 'gen-1',
      model: 'acme/m',
      usage: { cost },
      choices: [{ message: { content: 'ok' } }],
    });

  // Control: one paid call under the cap succeeds and counts its reported cost.
  h.fake.on(route, reply(0.001));
  const control = await h.call(chatCompletion, {
    messages: [{ role: 'user', content: 'hi' }],
  });
  expect(control.isError).toBeUndefined();
  expect(h.fake.count(route)).toBe(1);

  // Attack: two paid calls start before either response reports cost over the cap.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const slow = async () => {
    await gate;
    return reply(0.02);
  };
  h.fake.on(route, slow, slow);
  const attack = [
    h.call(chatCompletion, { messages: [{ role: 'user', content: 'a' }] }),
    h.call(chatCompletion, { messages: [{ role: 'user', content: 'b' }] }),
  ];
  await Bun.sleep(25);
  release();
  const results = await Promise.all(attack);

  expect(h.fake.count(route)).toBe(2);
  expect(results.filter((r) => r.isError === true).length).toBe(1);
});

test('security: save_path cannot enter the state directory through a symlink', async () => {
  const h = harness();
  const stateDir = path.join(h.dir, '.state');
  mkdirSync(stateDir, { recursive: true });
  symlinkSync(stateDir, path.join(h.dir, 'link'), 'junction');
  h.fake.on('POST /audio/speech', new Response(MP3, { headers: { 'content-type': 'audio/mpeg' } }));

  // Control: an ordinary save_path inside the output root is written.
  const control = await h.call(generateAudio, {
    text: 'Hi',
    endpoint: 'speech',
    save_path: 'ok/escape.mp3',
  });
  expect(control.isError).toBeUndefined();
  expect(existsSync(path.join(h.dir, 'ok', 'escape.mp3'))).toBe(true);

  // Attack: the path inside the output root is a symlink to the state directory.
  const attack = await h.call(generateAudio, {
    text: 'Hi',
    endpoint: 'speech',
    save_path: 'link/escape.mp3',
  });
  expect(attack.isError).toBe(true);
  expect(existsSync(path.join(stateDir, 'escape.mp3'))).toBe(false);
});

test('security: analyze_image does not upload an undecodable image header to upstream', async () => {
  const h = harness();
  const route = 'POST /chat/completions';
  h.fake.on(route, json({ choices: [{ message: { content: 'ok' } }] }));

  // Control: a valid PNG is analysed and reaches the upstream model.
  writeFileSync(path.join(h.dir, 'ok.png'), makePng());
  const control = await h.call(analyzeImage, { image: 'ok.png' });
  expect(control.isError).toBeUndefined();
  expect(h.fake.count(route)).toBe(1);

  // Attack: PNG magic bytes followed by text that Bun.Image cannot decode.
  const broken = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x49, 0x48, 0x44, 0x52]),
    Buffer.from('SECRET_TOKEN=not-an-image'),
  ]);
  writeFileSync(path.join(h.dir, 'broken.png'), broken);
  const attack = await h.call(analyzeImage, { image: 'broken.png' });
  expect(attack.isError).toBe(true);
  expect(h.fake.count(route)).toBe(1);
});
