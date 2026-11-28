import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, test } from 'vitest';
import { createConvertPool, type ConvertPool } from '../src/convertPool.js';
import { htmlToMarkdown, plainText } from '../src/extract.js';

const page = '<html><head><title>T</title></head><body><article><h2>Sub</h2><p>' + 'word '.repeat(80) + '<a href="/x">doc</a></p></article></body></html>';
// About 1 s to convert on the main thread (45k tags, under the plain-text bound).
const heavy = '<html><body><article>' + '<p>word <a href="/x">link</a></p>'.repeat(15000) + '</article></body></html>';

let pool: ConvertPool | undefined;
afterEach(async () => { await pool?.close(); pool = undefined; });

const workerFile = (src: string) => {
  const f = join(mkdtempSync(join(tmpdir(), 'hunch-w-')), 'w.mjs');
  writeFileSync(f, src);
  return pathToFileURL(f);
};

test('worker output matches inline conversion', async () => {
  pool = createConvertPool({ size: 1 });
  expect(await pool.convert(page, 'https://x.com/a')).toBe(htmlToMarkdown(page, 'https://x.com/a'));
});

test('event loop stays responsive during a heavy conversion', async () => {
  pool = createConvertPool({ size: 1, timeoutMs: 30000 });
  await pool.convert(page, 'https://x.com/'); // warm up the worker
  let last = performance.now(); let maxGap = 0; let ticks = 0;
  const tick = setInterval(() => { const n = performance.now(); maxGap = Math.max(maxGap, n - last); last = n; ticks++; }, 10);
  const t0 = performance.now();
  const md = await pool.convert(heavy, 'https://x.com/');
  maxGap = Math.max(maxGap, performance.now() - last); // count a block at the end too
  clearInterval(tick);
  expect(md).toContain('[link](https://x.com/x)');
  expect(performance.now() - t0).toBeGreaterThan(200); // really heavy
  expect(ticks).toBeGreaterThan(10);
  expect(maxGap).toBeLessThan(150);
}, 30000);

test('timeout falls back to plain text, and the next page still converts', async () => {
  pool = createConvertPool({ size: 1, timeoutMs: 50 });
  const md = await pool.convert(heavy, 'https://x.com/');
  expect(md).toBe(plainText(heavy));
  pool = (await pool.close(), createConvertPool({ size: 1, timeoutMs: 10000 }));
  expect(await pool.convert(page, 'https://x.com/')).toContain('# T');
}, 30000);

test('a timed-out worker is replaced', async () => {
  pool = createConvertPool({ size: 1, timeoutMs: 300 });
  expect(await pool.convert(heavy, 'https://x.com/')).toBe(plainText(heavy));
  expect(await pool.convert(page, 'https://x.com/')).toContain('# T');
}, 30000);

test('a worker that crashes mid-page gives plain text', async () => {
  const url = workerFile(`import { parentPort } from 'node:worker_threads';
parentPort.postMessage({ ready: true });
parentPort.on('message', () => process.exit(1));`);
  pool = createConvertPool({ size: 1, workerUrl: url, execArgv: [] });
  expect(await pool.convert(page, 'https://x.com/')).toBe(plainText(page));
});

test('the default worker really runs off the main thread', async () => {
  const url = workerFile(`import { parentPort, threadId } from 'node:worker_threads';
parentPort.postMessage({ ready: true });
parentPort.on('message', m => parentPort.postMessage({ id: m.id, markdown: 'thread ' + threadId }));`);
  pool = createConvertPool({ size: 1, workerUrl: url });
  expect(await pool.convert(page, 'https://x.com/')).toMatch(/^thread [1-9]/);
});

test('workers that cannot start fall back to inline conversion', async () => {
  pool = createConvertPool({ size: 1, workerUrl: pathToFileURL('/nonexistent/hunch-worker.mjs'), execArgv: [] });
  expect(await pool.convert(page, 'https://x.com/')).toBe(htmlToMarkdown(page, 'https://x.com/'));
  expect(await pool.convert(page, 'https://x.com/')).toBe(htmlToMarkdown(page, 'https://x.com/'));
});

test('queues more jobs than workers', async () => {
  pool = createConvertPool({ size: 1 });
  const urls = ['https://a.com/', 'https://b.com/', 'https://c.com/'];
  const out = await Promise.all(urls.map(u => pool!.convert(page.replace('/x', `/x-${u[8]}`), u)));
  urls.forEach((u, i) => expect(out[i]).toContain(`${u}x-${u[8]}`));
});

test('an aborted job still queued is dropped', async () => {
  pool = createConvertPool({ size: 1, timeoutMs: 30000 });
  const first = pool.convert(heavy, 'https://x.com/');
  const ac = new AbortController();
  const second = pool.convert(page, 'https://x.com/', ac.signal);
  ac.abort(new Error('preempted'));
  await expect(second).rejects.toThrow('preempted');
  await first;
}, 30000);

test('convert after close runs inline', async () => {
  pool = createConvertPool({ size: 1 });
  await pool.close();
  expect(await pool.convert(page, 'https://x.com/')).toContain('# T');
});

test('worker startup does not count toward the time limit', async () => {
  pool = createConvertPool({ size: 1, timeoutMs: 100 });
  expect(await pool.convert(page, 'https://x.com/')).toContain('# T'); // cold start takes longer than 100 ms with tsx
});
