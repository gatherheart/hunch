import { describe, expect, test } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fetch } from 'undici';
import { assertHopAllowed, guardedDispatcher, isPublicAddress, raceAbort } from '../src/netguard.js';

describe('netguard', () => {
  test.each(['10.1.2.3', '127.0.0.1', '169.254.169.254', '192.168.0.1', '172.20.0.1', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '198.18.0.1', '192.0.0.1', '::', '::1', 'fe80::1', 'fd00::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a00:1', '::127.0.0.1', '64:ff9b::7f00:1', '::ffff:0:7f00:1', '64:ff9b:1::7f00:1', '64:ff9b:1::a00:1'])(
    '%s is private',
    (ip) => expect(isPublicAddress(ip)).toBe(false),
  );
  test.each(['8.8.8.8', '1.1.1.1', '172.32.0.1', '100.128.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8', '64:ff9b::808:808', '64:ff9b:1::808:808'])('%s is public', (ip) =>
    expect(isPublicAddress(ip)).toBe(true),
  );
  test('garbage is not public', () => expect(isPublicAddress('nope')).toBe(false));
  test('literal private host rejected', async () =>
    await expect(assertHopAllowed(new URL('http://127.0.0.1/'))).rejects.toMatchObject({ code: 'EHUNCH_PRIVATE' }));
  test('bracketed v6 literal rejected', async () =>
    await expect(assertHopAllowed(new URL('http://[::1]/'))).rejects.toMatchObject({ code: 'EHUNCH_PRIVATE' }));
  test('name resolving to loopback rejected', async () =>
    await expect(assertHopAllowed(new URL('http://localhost/'))).rejects.toMatchObject({ code: 'EHUNCH_PRIVATE' }));
  test('public literal allowed', async () => await expect(assertHopAllowed(new URL('http://8.8.8.8/'))).resolves.toBeUndefined());
  test('raceAbort rejects fast on a never-resolving promise', async () => {
    const t = Date.now();
    await expect(raceAbort(new Promise(() => {}), AbortSignal.timeout(50))).rejects.toThrow();
    expect(Date.now() - t).toBeLessThan(1000);
  });
  test('assertHopAllowed honors an aborted signal', async () => {
    await expect(assertHopAllowed(new URL('http://example.invalid/'), AbortSignal.abort())).rejects.toThrow();
  });
  test('connect-time guard blocks name resolving to loopback', async () => {
    const server = http.createServer((_, res) => res.end('x'));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const port = (server.address() as AddressInfo).port;
      const err: any = await fetch(`http://localhost:${port}/`, { dispatcher: guardedDispatcher() }).catch((e) => e);
      expect(err?.code ?? err?.cause?.code).toBe('EHUNCH_PRIVATE');
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
