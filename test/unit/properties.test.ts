import { describe, expect, test } from 'bun:test';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isBlockedIPv4, isBlockedIPv6, parseBase64DataUrl } from '../../src/io/fetch-guard.ts';
import { sniff } from '../../src/io/media.ts';
import { resolveInputPath, resolveOutputPath } from '../../src/io/sandbox.ts';
import { ErrorCode } from '../../src/errors.ts';
import { harness } from '../helpers.ts';

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

const int = (rand: () => number, max: number): number => Math.floor(rand() * max);
const pick = <T>(rand: () => number, values: readonly T[]): T => values[int(rand, values.length)]!;

function isPathError(err: unknown): boolean {
  const code = (err as { code?: string }).code;
  return code === ErrorCode.UNSAFE_PATH || code === ErrorCode.INVALID_INPUT;
}

function compressIPv6(groups: number[]): string {
  let bestStart = -1;
  let bestLength = 0;
  for (let i = 0; i < groups.length;) {
    if (groups[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < groups.length && groups[j] === 0) j++;
    if (j - i > bestLength) {
      bestStart = i;
      bestLength = j - i;
    }
    i = j;
  }
  const hex = groups.map((g) => g.toString(16));
  if (bestLength < 2) return hex.join(':');
  const left = hex.slice(0, bestStart).join(':');
  const right = hex.slice(bestStart + bestLength).join(':');
  if (bestStart === 0 && bestLength === groups.length) return '::';
  if (bestStart === 0) return `::${right}`;
  if (bestStart + bestLength === groups.length) return `${left}::`;
  return `${left}::${right}`;
}

describe('property: path sandbox', () => {
  const SECRETS = new Set([
    '.env',
    '.env.local',
    '.git',
    '.ssh',
    '.npmrc',
    '.netrc',
    '.pgpass',
    'id_rsa',
    'id_ed25519',
    'cert.pem',
    'api.key',
    'credentials.json',
    'store.p12',
    'release.pfx',
    'app.keystore',
  ]);

  test('random paths either fail or stay inside the root without secrets', async () => {
    const h = harness();
    writeFileSync(path.join(h.dir, '.env'), 'TOKEN=secret');
    symlinkSync(harness().dir, path.join(h.dir, 'link'), 'junction');
    mkdirSync(path.join(h.dir, '.git'));
    mkdirSync(path.join(h.dir, '.state'), { recursive: true });
    const rand = random(0x51a7d0);
    const parts = [
      '..',
      '.',
      'safe',
      'sub',
      'deep',
      '.env',
      '.git',
      '.ssh',
      '.npmrc',
      'link',
      '...',
    ];
    for (let i = 0; i < 80; i++) {
      const count = 1 + int(rand, 4);
      const chunks = Array.from({ length: count }, () => pick(rand, parts));
      const candidate = pick(rand, ['', './', '../', '/tmp/', 'link/']) + chunks.join('/');
      let resolved: string;
      try {
        resolved = await resolveInputPath(candidate, h.cfg);
      } catch (err) {
        if (!isPathError(err))
          throw new Error(`unexpected error for ${candidate}: ${String(err)}`, { cause: err });
        continue;
      }
      expect(resolved === h.dir || resolved.startsWith(`${h.dir}${path.sep}`)).toBe(true);
      const segments = path.relative(h.dir, resolved).split(path.sep);
      expect(segments.filter((s) => SECRETS.has(s))).toEqual([]);
    }
    for (const secret of SECRETS) {
      await expect(resolveInputPath(secret, h.cfg)).rejects.toMatchObject({
        code: ErrorCode.UNSAFE_PATH,
      });
      await expect(resolveInputPath(`safe/${secret}`, h.cfg)).rejects.toMatchObject({
        code: ErrorCode.UNSAFE_PATH,
      });
    }
    for (const bad of ['a\0b', 'x'.repeat(5000)]) {
      await expect(resolveInputPath(bad, h.cfg)).rejects.toMatchObject({
        code: ErrorCode.UNSAFE_PATH,
      });
    }
  });

  test('random output paths either fail or stay inside the root and outside job state', async () => {
    const h = harness();
    const rand = random(0x0a7b0c);
    const parts = ['..', '.', 'safe', 'sub', '.state', '.env', 'x', 'y'];
    for (let i = 0; i < 30; i++) {
      const count = 1 + int(rand, 4);
      const candidate =
        pick(rand, ['', './', '../', '/tmp/']) +
        Array.from({ length: count }, () => pick(rand, parts)).join('/') +
        '.png';
      let resolved: string;
      try {
        resolved = await resolveOutputPath(candidate, h.cfg);
      } catch (err) {
        expect(isPathError(err)).toBe(true);
        continue;
      }
      expect(resolved.startsWith(`${h.dir}${path.sep}`)).toBe(true);
      expect(resolved.startsWith(`${h.cfg.stateDir}${path.sep}`)).toBe(false);
    }
  });
});

describe('property: SSRF address parsing', () => {
  const blockedOctets: Array<[string, (r: () => number) => number[]]> = [
    ['10/8', (r) => [10, int(r, 256), int(r, 256), int(r, 256)]],
    ['127/8', (r) => [127, int(r, 256), int(r, 256), int(r, 256)]],
    ['172.16/12', (r) => [172, 16 + int(r, 16), int(r, 256), int(r, 256)]],
    ['192.168/16', (r) => [192, 168, int(r, 256), int(r, 256)]],
    ['169.254/16', (r) => [169, 254, int(r, 256), int(r, 256)]],
    ['100.64/10', (r) => [100, 64 + int(r, 64), int(r, 256), int(r, 256)]],
    ['198.18/15', (r) => [198, 18 + int(r, 2), int(r, 256), int(r, 256)]],
    ['224/4', (r) => [224 + int(r, 16), int(r, 256), int(r, 256), int(r, 256)]],
    ['240/4', (r) => [240 + int(r, 16), int(r, 256), int(r, 256), int(r, 256)]],
  ];

  const asUint = (o: number[]): number =>
    ((o[0]! << 24) | (o[1]! << 16) | (o[2]! << 8) | o[3]!) >>> 0;

  test('blocked IPv4 ranges stay blocked in decimal, octal, hex and integer forms', () => {
    const rand = random(0x551f);
    for (let i = 0; i < 120; i++) {
      const octets = pick(rand, blockedOctets)[1](rand);
      const n = asUint(octets);
      const decimal = octets.join('.');
      const octal = octets.map((o) => `0${o.toString(8)}`).join('.');
      const hex = octets.map((o) => `0x${o.toString(16)}`).join('.');
      const packed = n.toString();
      const packedHex = `0x${n.toString(16)}`;
      for (const form of [decimal, octal, hex, packed, packedHex]) {
        expect([form, isBlockedIPv4(form)]).toEqual([form, true]);
      }
    }
  });

  test('public IPv4 addresses stay unblocked', () => {
    const rand = random(0x8a8a);
    const first = [1, 8, 9, 45, 64, 93, 104, 142, 151];
    for (let i = 0; i < 60; i++) {
      const octets = [pick(rand, first), int(rand, 256), int(rand, 256), int(rand, 256)];
      const form = octets.join('.');
      expect([form, isBlockedIPv4(form)]).toEqual([form, false]);
    }
  });

  test('blocked IPv6 forms stay blocked under full, compressed and mixed-case spelling', () => {
    const rand = random(0x1f6);
    const v4 = (): [number, number, number, number] => {
      const o = pick(rand, blockedOctets)[1](rand);
      return [o[0]!, o[1]!, o[2]!, o[3]!];
    };
    const pairs = (o: number[]): [number, number] => [
      ((o[0]! << 8) | o[1]!) & 0xffff,
      ((o[2]! << 8) | o[3]!) & 0xffff,
    ];
    for (let i = 0; i < 120; i++) {
      const octets = Array.from(v4());
      const [hi, lo] = pairs(octets);
      const suffix = () => Array.from({ length: 3 }, () => int(rand, 0x10000));
      let groups: number[];
      switch (int(rand, 10)) {
        case 0:
          groups = [0, 0, 0, 0, 0, 0, 0, 1];
          break;
        case 1:
          groups = [0, 0, 0, 0, 0, 0xffff, hi, lo];
          break;
        case 2:
          groups = [0, 0, 0, 0, 0xffff, 0, hi, lo];
          break;
        case 3:
          groups = [0x64, 0xff9b, 0, 0, 0, 0, hi, lo];
          break;
        case 4:
          groups = [0x64, 0xff9b, 1, ...suffix(), hi, lo];
          break;
        case 5:
          groups = [0x2002, hi, lo, ...suffix().slice(0, 2), 0, 0, 0];
          break;
        case 6:
          groups = [0xfc00 + int(rand, 0x200), int(rand, 0x10000), ...suffix(), 0, 0, 0];
          break;
        case 7:
          groups = [0xfe80 + int(rand, 0x40), int(rand, 0x10000), ...suffix(), 0, 0, 0];
          break;
        case 8:
          groups = [0xff00 + int(rand, 0x100), int(rand, 0x10000), ...suffix(), 0, 0, 0];
          break;
        default:
          groups = [0x2001, 0xdb8, int(rand, 0x10000), ...suffix().slice(0, 2), 0, 0, 0];
      }
      const full = groups.map((g) => g.toString(16).padStart(4, '0')).join(':');
      for (const form of [full, full.toUpperCase(), compressIPv6(groups)]) {
        expect([form, isBlockedIPv6(form)]).toEqual([form, true]);
      }
      if ([1, 2, 3].includes(i % 4)) expect(isBlockedIPv6(`::ffff:${octets.join('.')}`)).toBe(true);
    }
  });

  test('public IPv6 addresses stay unblocked and malformed input never throws', () => {
    const rand = random(0x777);
    const publicAddresses = [
      '::ffff:8.8.8.8',
      '2606:4700::1111',
      '2001:4860:4860::8888',
      '2a00:1450:4001:81b::200e',
    ];
    for (let i = 0; i < 40; i++) {
      const addr = pick(rand, publicAddresses);
      expect([addr, isBlockedIPv6(addr)]).toEqual([addr, false]);
    }
    for (let i = 0; i < 100; i++) {
      const junk = Array.from({ length: 20 }, () => pick(rand, [...'0123456789abcdef:.g%[]xyz']));
      expect(() => isBlockedIPv6(junk.join(''))).not.toThrow();
    }
  });
});

describe('property: media sniffers and data URLs', () => {
  const randomBytes = (rand: () => number, n: number): number[] =>
    Array.from({ length: n }, () => int(rand, 256));
  const ascii = (s: string): number[] => [...Buffer.from(s, 'latin1')];
  const signatures: Array<[string, () => number[]]> = [
    ['image/jpeg', () => [0xff, 0xd8, 0xff]],
    ['image/png', () => [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
    ['image/gif', () => ascii('GIF89a')],
    ['image/bmp', () => ascii('BM')],
    ['image/tiff', () => ascii('II*\0')],
    ['audio/flac', () => ascii('fLaC')],
    ['audio/ogg', () => ascii('OggS')],
    ['audio/mpeg', () => ascii('ID3')],
    ['video/webm', () => [0x1a, 0x45, 0xdf, 0xa3]],
    ['video/mp4', () => [...[0, 0, 0, 0x18], ...ascii('ftypmp42')]],
    ['audio/mp4', () => [...[0, 0, 0, 0x18], ...ascii('ftypM4A ')]],
    ['video/quicktime', () => [...[0, 0, 0, 0x14], ...ascii('ftypqt  ')]],
    ['image/webp', () => [...ascii('RIFF'), 0, 0, 0, 0, ...ascii('WEBP')]],
    ['audio/wav', () => [...ascii('RIFF'), 0, 0, 0, 0, ...ascii('WAVE')]],
    ['video/x-msvideo', () => [...ascii('RIFF'), 0, 0, 0, 0, ...ascii('AVI ')]],
    ['audio/aac', () => [0xff, 0xf1, 0x50, 0x80]],
    ['video/mpeg', () => [0, 0, 1, 0xba]],
  ];

  test('recognised signatures survive arbitrary trailing bytes', () => {
    const rand = random(0x5a1f);
    for (let i = 0; i < 200; i++) {
      const [mime, make] = pick(rand, signatures);
      const head = make();
      const candidate = [...head, ...randomBytes(rand, 12 + int(rand, 40))];
      // Pad short GIF/BMP etc. so the 12-byte minimum still holds.
      while (candidate.length < 12) candidate.push(0);
      const bytes = new Uint8Array(candidate);
      expect([mime, sniff(bytes)]).toEqual([mime, mime]);
      expect(sniff(new Uint8Array([...bytes, ...randomBytes(rand, 16)]))).toBe(mime);
    }
  });

  test('arbitrary bytes and short prefixes never throw', () => {
    const rand = random(0x1a2b3c);
    for (let i = 0; i < 500; i++) {
      const bytes = new Uint8Array(randomBytes(rand, int(rand, 80)));
      expect(() => sniff(bytes)).not.toThrow();
      const result = sniff(bytes);
      expect(result === undefined || typeof result === 'string').toBe(true);
    }
  });

  test('data URL parser is total and normalises valid base64 input', () => {
    const rand = random(0xda7a);
    const alphabet =
      'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/=:;, \t\n!?%#[]';
    for (let i = 0; i < 300; i++) {
      const len = int(rand, 80);
      const junk = Array.from({ length: len }, () => pick(rand, [...alphabet])).join('');
      expect(() => parseBase64DataUrl(junk)).not.toThrow();
    }
    const mediaTypes = ['image/png', 'audio/wav', 'video/mp4', ''];
    for (let i = 0; i < 100; i++) {
      const mediaType = pick(rand, mediaTypes);
      const base64 = Array.from({ length: 4 * (1 + int(rand, 20)) }, () =>
        pick(rand, [...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/']),
      ).join('');
      const parsed = parseBase64DataUrl(`data:${mediaType};charset=binary;base64,${base64}`);
      expect(parsed).toEqual({
        mediaType: mediaType || 'application/octet-stream',
        base64,
      });
      const spaced = `${base64.slice(0, 4)}\n\t ${base64.slice(4)}`;
      expect(parseBase64DataUrl(`data:${mediaType};base64,${spaced}`)?.base64).toBe(base64);
    }
    for (const bad of ['data:image/png,abc', 'data:;base64,', 'data:;base64,===', 'https://x'])
      expect(parseBase64DataUrl(bad)).toBeNull();
  });
});
