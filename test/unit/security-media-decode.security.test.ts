import { expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { analyzeImage } from '../../src/tools/image.ts';
import { harness, json, makePng } from '../helpers.ts';

// bun test test/unit/security-media-decode.security.test.ts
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
