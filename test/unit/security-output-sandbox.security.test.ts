import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { generateAudio } from '../../src/tools/audio.ts';
import { harness } from '../helpers.ts';

// bun test test/unit/security-output-sandbox.security.test.ts
const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(16)]);

test('security: save_path cannot enter the state directory through a symlink', async () => {
  const h = harness();
  const stateDir = path.join(h.dir, '.state');
  mkdirSync(stateDir, { recursive: true });
  symlinkSync(stateDir, path.join(h.dir, 'link'));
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
