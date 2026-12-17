import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { fetchHttpResource, isBlockedIPv4, isBlockedIPv6 } from '../../src/io/fetch-guard.ts';

const opts = { timeoutMs: 2000, maxBytes: 100, maxRedirects: 2 };

describe('address ranges', () => {
  test('private, loopback, link-local, reserved and embedded-IPv4 addresses are blocked', () => {
    const v4 = [
      '127.0.0.1',
      '10.0.0.1',
      '172.16.0.1',
      '192.168.1.1',
      '169.254.169.254',
      '0.0.0.0',
      '100.64.0.1',
      '198.18.0.1',
      '224.0.0.1',
      '255.255.255.255',
      '012.0.0.1', // octal: 10.0.0.1
      '0x7f.0.0.1',
      '2130706433',
    ];
    const v6 = [
      '::',
      '::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::127.0.0.1',
      'fc00::1',
      'fe80::1',
      'ff02::1',
      '2001:db8::1',
      '2002:7f00:1::',
      '64:ff9b::7f00:1',
      '64:ff9b:1::a00:1',
    ];
    for (const ip of v4) expect([ip, isBlockedIPv4(ip)]).toEqual([ip, true]);
    for (const ip of v6) expect([ip, isBlockedIPv6(ip)]).toEqual([ip, true]);
  });

  test('public addresses are not blocked', () => {
    for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '100.128.0.1'])
      expect([ip, isBlockedIPv4(ip)]).toEqual([ip, false]);
    for (const ip of ['::ffff:8.8.8.8', '2606:4700::1111', '2001:4860:4860::8888'])
      expect([ip, isBlockedIPv6(ip)]).toEqual([ip, false]);
  });
});

describe('url checks', () => {
  test('bad schemes, credentials and private hosts are refused before any connection', async () => {
    const cases: Array<[string, string]> = [
      ['not a url', 'Invalid URL'],
      ['file:///etc/passwd', 'Only HTTP(S) URLs are allowed'],
      ['http://user:pw@example.com/', 'URL with credentials is not allowed'],
      ['http://localhost/', 'Blocked host'],
      ['http://foo.localhost/', 'Blocked host'],
      ['http://127.1/', 'Blocked host'],
      ['http://2130706433/', 'Blocked host'],
      ['http://169.254.169.254/latest/meta-data', 'Blocked host'],
      ['http://[::1]/', 'Blocked host'],
      ['http://[::ffff:7f00:1]/', 'Blocked host'],
      ['http://[fd00::1]/', 'Blocked host'],
    ];
    for (const [url, message] of cases)
      await expect(fetchHttpResource(url, opts)).rejects.toThrow(message);
  });

  test('a hostname that resolves to a private address is refused', async () => {
    const lookup = async () => [{ address: '10.0.0.5', family: 4 as const }];
    await expect(fetchHttpResource('http://svc.test/', opts, { lookup })).rejects.toThrow(
      'Blocked host',
    );
  });
});

describe('allowLoopback', () => {
  let server: ReturnType<typeof Bun.serve>;
  beforeAll(() => {
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (req) =>
        req.url.endsWith('/hop')
          ? new Response(null, { status: 302, headers: { location: 'http://10.0.0.1/' } })
          : new Response('hello'),
    });
  });
  afterAll(() => void server.stop(true));

  test('admits 127.0.0.1 by literal and by lookup, and nothing else private', async () => {
    const net = { allowLoopback: true };
    const url = `http://127.0.0.1:${server.port}/`;
    expect((await fetchHttpResource(url, opts, net)).buffer.toString()).toBe('hello');
    const lookup = async () => [{ address: '127.0.0.1', family: 4 as const }];
    const named = `http://svc.test:${server.port}/`;
    expect((await fetchHttpResource(named, opts, { ...net, lookup })).buffer.toString()).toBe(
      'hello',
    );
    await expect(fetchHttpResource(url, opts)).rejects.toThrow('Blocked host');
    await expect(fetchHttpResource('http://10.0.0.1/', opts, net)).rejects.toThrow('Blocked host');
    const privateLookup = async () => [{ address: '192.168.0.9', family: 4 as const }];
    await expect(
      fetchHttpResource('http://svc.test/', opts, { ...net, lookup: privateLookup }),
    ).rejects.toThrow('Blocked host');
  });

  test('a redirect from an allowed host to a private one is refused', async () => {
    await expect(
      fetchHttpResource(`http://127.0.0.1:${server.port}/hop`, opts, { allowLoopback: true }),
    ).rejects.toThrow('Blocked host');
  });
});
