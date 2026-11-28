import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { fetchPage, redirectPolicy, type FetchOptions } from '../src/fetcher.js';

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
    } else if (u === '/euckr') {
      res.setHeader('content-type', 'text/plain; charset=euc-kr');
      res.end(Buffer.from([0xbe, 0xc8, 0xb3, 0xe7]));
    } else if (u === '/euckr-meta') {
      res.setHeader('content-type', 'text/html');
      res.end(Buffer.concat([Buffer.from('<html><head><meta http-equiv="Content-Type" content="text/html; charset=EUC-KR"><title>t</title></head><body><p>'), Buffer.from([0xbe, 0xc8, 0xb3, 0xe7]), Buffer.from('</p></body></html>')]));
    } else if (u === '/meta5') {
      res.setHeader('content-type', 'text/html');
      res.end(Buffer.concat([Buffer.from('<html><head><meta charset="euc-kr"><title>t</title></head><body><p>'), Buffer.from([0xbe, 0xc8, 0xb3, 0xe7]), Buffer.from('</p></body></html>')]));
    } else if (u === '/badlabel') {
      res.setHeader('content-type', 'text/plain; charset=nonsense-9');
      res.end('héllo');
    } else if (u === '/xhtml') {
      res.setHeader('content-type', 'application/xhtml+xml');
      res.end('<html xmlns="http://www.w3.org/1999/xhtml"><head><title>X</title></head><body><p>hi</p></body></html>');
    } else if (u === '/r2') {
      res.statusCode = 302;
      res.setHeader('location', `http://localhost:${(server.address() as AddressInfo).port}/page`);
      res.end();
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
  test('euc-kr from content-type header', async () => {
    expect((await fetchPage(`${base}/euckr`, opts)).markdown).toContain('안녕');
  });
  test('euc-kr from meta http-equiv', async () => {
    expect((await fetchPage(`${base}/euckr-meta`, opts)).markdown).toContain('안녕');
  });
  test('euc-kr from meta charset', async () => {
    expect((await fetchPage(`${base}/meta5`, opts)).markdown).toContain('안녕');
  });
  test('unknown charset label falls back to utf-8', async () => {
    expect((await fetchPage(`${base}/badlabel`, opts)).markdown).toBe('héllo');
  });
  test('xhtml goes through html extraction', async () => {
    const r = await fetchPage(`${base}/xhtml`, opts);
    expect(r.markdown).toContain('# X');
    expect(r.markdown).not.toContain('<html');
  });
  test('private first hop: later private hops are allowed (free)', async () => {
    const r = await fetchPage(`${base}/r2`, opts);
    expect(r.status).toBe(200);
    expect(r.finalUrl).toContain('localhost');
  });
  test('redirectPolicy', () => {
    expect(redirectPolicy(true, false)).toBe('check');
    expect(redirectPolicy(false, false)).toBe('free');
    expect(redirectPolicy(true, true)).toBe('check');
    expect(redirectPolicy(false, true)).toBe('check');
  });
  test('404 resolves with status', async () => expect((await fetchPage(`${base}/missing`, opts)).status).toBe(404));
});
