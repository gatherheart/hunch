import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { fetchPage, USER_AGENT } from '../src/fetcher.js';
import { htmlToMarkdown } from '../src/extract.js';

let server: http.Server;
let base: string;
let port: number;
let seen: http.IncomingHttpHeaders[] = [];
let seenEcho: http.IncomingHttpHeaders = {};
const o = { guard: false, maxBytes: 1e6, timeoutMs: 5000 };

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const u = req.url ?? '';
    seen.push(req.headers);
    if (u === '/r') {
      res.statusCode = 302;
      res.setHeader('location', '/page');
      res.end();
    } else if (u === '/set') {
      res.statusCode = 302;
      res.setHeader('set-cookie', 's=1');
      res.setHeader('location', '/echo');
      res.end();
    } else if (u === '/echo') {
      seenEcho = req.headers;
      res.setHeader('content-type', 'text/plain');
      res.end('ok');
    } else {
      res.setHeader('content-type', 'text/html');
      res.end('<html><body><p>hi</p></body></html>');
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe('request hygiene', () => {
  test('sends only allowed headers, on every hop', async () => {
    seen = [];
    await fetchPage(`${base}/r`, o);
    expect(seen.length).toBe(2);
    for (const h of seen) {
      expect(h['user-agent']).toBe(USER_AGENT);
      expect(h.cookie).toBeUndefined();
      expect(h.authorization).toBeUndefined();
      expect(h.referer).toBeUndefined();
    }
  });
  test('Set-Cookie is not replayed', async () => {
    await fetchPage(`${base}/set`, o);
    expect(seenEcho.cookie).toBeUndefined();
  });
  test('speculative URL with credentials is rejected', async () =>
    await expect(fetchPage('https://user:pass@example.com/', { ...o, guard: true })).rejects.toMatchObject({
      code: 'EHUNCH_CREDENTIALS',
    }));
  test('real fetch strips credentials', async () => {
    seen = [];
    await fetchPage(`http://u:p@127.0.0.1:${port}/page`, o);
    expect(seen.at(-1)!.authorization).toBeUndefined();
  });
});

describe('extraction hardening', () => {
  test('scripts are not executed and not in output', () => {
    (globalThis as any).__pwned = undefined;
    const md = htmlToMarkdown(
      '<html><head><title>T</title><script>globalThis.__pwned=1</script></head><body onload="globalThis.__pwned=2"><article><p>' +
        'safe text '.repeat(60) +
        '</p><a href="javascript:globalThis.__pwned=3">click</a><style>.x{}</style></article></body></html>',
      'https://x.com/',
    );
    expect((globalThis as any).__pwned).toBeUndefined();
    expect(md).not.toContain('__pwned');
    expect(md).not.toContain('javascript:');
    expect(md).not.toContain('.x{}');
    expect(md).toContain('click');
  });
  test('huge tag count falls back to bounded plain text', () => {
    const html = '<html><body>' + '<span>a</span>'.repeat(60000) + '<script>bad()</script></body></html>';
    const t = performance.now();
    const md = htmlToMarkdown(html, 'https://x.com/');
    expect(performance.now() - t).toBeLessThan(2000);
    expect(md.startsWith('a a a')).toBe(true);
    expect(md).not.toContain('bad()');
  });
  test('case-folding length changes do not drift script detection', () => {
    const html = 'İ'.repeat(20) + '<span>a</span>'.repeat(60000) + '<script>bad()</script><style>.evil{}</style>TAIL';
    const md = htmlToMarkdown(html, 'https://x.com/');
    expect(md).toContain('TAIL');
    expect(md).not.toContain('bad()');
    expect(md).not.toContain('.evil');
  });
  test('bare < keeps following text; <script-x> is not script', () => {
    const md = htmlToMarkdown('<span>a</span>'.repeat(60000) + '1 < 2 and more text <script-x>kept</script-x>', 'https://x.com/');
    expect(md).toContain('1 < 2 and more text');
    expect(md).toContain('kept');
  });
  test.each(['<script>', '<a', '<style>', '<!--'])('unclosed %s x60000 is linear', (frag) => {
    const t = performance.now();
    htmlToMarkdown('<html><body>' + frag.repeat(60000), 'https://x.com/');
    expect(performance.now() - t).toBeLessThan(500);
  });
  test.each(['data:text/html,x', 'vbscript:x', 'file:///etc/passwd', 'JaVaScript:x'])('link scheme %s dropped, text kept', (href) => {
    const md = htmlToMarkdown(`<html><body><article><p>${'word '.repeat(80)}<a href="${href}">linktext</a></p></article></body></html>`, 'https://x.com/');
    expect(md).toContain('linktext');
    expect(md).not.toMatch(/data:|vbscript:|file:|javascript:/i);
  });
  test('lazy image with javascript: src is dropped', () => {
    const md = htmlToMarkdown(`<html><body><article><p>${'word '.repeat(80)}</p><img data-src="javascript:x//.png"><img src="data:image/png;base64,AA"></article></body></html>`, 'https://x.com/');
    expect(md).not.toMatch(/javascript:|data:/i);
  });
});
