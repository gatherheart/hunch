import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { fetchPage, type FetchOptions } from '../src/fetcher.js';

let server: http.Server;
let base: string;
const opts: FetchOptions = { guard: false, maxBytes: 2_000_000, timeoutMs: 5000 };

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const u = req.url ?? '';
    if (u === '/page') {
      res.setHeader('content-type', 'Text/HTML; charset=utf-8');
      res.end('<html><head><title>Hello</title></head><body><p>hi</p></body></html>');
    } else if (u === '/r') {
      res.statusCode = 302;
      res.setHeader('location', '/page');
      res.end();
    } else if (u === '/loop') {
      res.statusCode = 302;
      res.setHeader('location', '/loop');
      res.end();
    } else if (u === '/ftp') {
      res.statusCode = 302;
      res.setHeader('location', 'ftp://x/y');
      res.end();
    } else if (u === '/big') {
      res.setHeader('content-type', 'text/plain');
      res.end('a'.repeat(100_000));
    } else if (u === '/doc.pdf') {
      res.setHeader('content-type', 'application/pdf');
      res.end('%PDF');
    } else if (u === '/slow') {
      setTimeout(() => {
        res.setHeader('content-type', 'text/plain');
        res.end('late');
      }, 2000);
    } else if (u === '/json') {
      res.setHeader('content-type', 'application/json');
      res.end('{"a":1}');
    } else {
      res.statusCode = 404;
      res.setHeader('content-type', 'text/plain');
      res.end('nope');
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

describe('fetchPage', () => {
  test('html → markdown with title', async () => {
    const r = await fetchPage(`${base}/page`, opts);
    expect(r.markdown).toContain('# Hello');
    expect(r.status).toBe(200);
  });
  test('follows redirect, records finalUrl', async () => {
    const r = await fetchPage(`${base}/r`, opts);
    expect(r.finalUrl).toBe(`${base}/page`);
    expect(r.requestedUrl).toBe(`${base}/r`);
  });
  test('too many redirects', async () => {
    await expect(fetchPage(`${base}/loop`, opts)).rejects.toThrow('too many redirects');
  });
  test('non-http redirect rejected', async () => {
    await expect(fetchPage(`${base}/ftp`, opts)).rejects.toThrow();
  });
  test('stops at maxBytes', async () => {
    const r = await fetchPage(`${base}/big`, { ...opts, maxBytes: 1000 });
    expect(r.truncated).toBe(true);
    expect(r.bytes).toBeLessThanOrEqual(1000);
  });
  test('json returned raw', async () => {
    expect((await fetchPage(`${base}/json`, opts)).markdown).toBe('{"a":1}');
  });
  test('pdf → unsupported content type', async () =>
    await expect(fetchPage(`${base}/doc.pdf`, opts)).rejects.toThrow('unsupported content type: application/pdf'));
  test('timeout aborts', async () => await expect(fetchPage(`${base}/slow`, { ...opts, timeoutMs: 100 })).rejects.toThrow());
  test('guard blocks local server', async () =>
    await expect(fetchPage(`${base}/page`, { ...opts, guard: true })).rejects.toMatchObject({ code: 'EHUNCH_PRIVATE' }));
  test('404 resolves with status', async () => expect((await fetchPage(`${base}/missing`, opts)).status).toBe(404));
});
