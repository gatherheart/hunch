import { beforeEach, expect, test } from 'vitest';
import { Scheduler, type FetchFn } from '../src/scheduler.js';
import { DEFAULTS } from '../src/config.js';
import type { Predictor, Prediction } from '../src/predictor.js';
import type { FetchResult } from '../src/fetcher.js';
import type { EventLog, HunchEvent } from '../src/events.js';
import type { SearchMessage } from '../src/types.js';

const res = (url: string, o: Partial<FetchResult> = {}): FetchResult => ({
  requestedUrl: url, finalUrl: url, status: 200, contentType: 'text/html', markdown: 'x', bytes: 10, ms: 100, truncated: false, ...o,
});
const msg = (urls: string[]): SearchMessage => ({ type: 'search', sessionId: 's', query: 'q', urls, at: 0 });

interface Call { url: string; speculative: boolean; signal: AbortSignal; resolve: (r: FetchResult) => void; reject: (e: unknown) => void }

let calls: Call[];
let events: HunchEvent[];
let admit: number[];
let utilityOf: (rank: number) => number;
let s: Scheduler;

// Stub predictor: admits the given ranks, ordered by utility.
const predictor = {
  recordSearch() {}, recordOpen() {}, recordFetchTime() {},
  confidence: () => 0.1, expectedFetchMs: () => 1000,
  predict(urls: string[]): Prediction[] {
    return admit.map(rank => ({ rank, url: urls[rank - 1], confidence: 0.5, utility: utilityOf(rank) }))
      .sort((a, b) => b.utility - a.utility || a.rank - b.rank);
  },
} as unknown as Predictor;

const fetchFn: FetchFn = (url, o) => new Promise<FetchResult>((resolve, reject) => {
  const c: Call = { url, speculative: o.speculative, signal: o.signal, resolve, reject };
  calls.push(c);
  o.signal.addEventListener('abort', () => reject(new Error('aborted')));
});
const live = () => calls.filter(c => !c.signal.aborted);
const specLive = () => live().filter(c => c.speculative);
const done = (url: string, o: Partial<FetchResult> = {}) => { calls.find(c => c.url === url && !c.signal.aborted)!.resolve(res(url, o)); };
const flush = () => new Promise(r => setTimeout(r, 0));
const H5 = ['https://a.com/', 'https://b.com/', 'https://c.com/', 'https://d.com/', 'https://e.com/', 'https://f.com/'];

beforeEach(() => {
  calls = []; events = []; admit = [1, 2, 3, 4, 5]; utilityOf = r => 10 - r;
  const log = { append: (e: HunchEvent) => { events.push(e); }, readAll: () => events } as unknown as EventLog;
  s = new Scheduler({ cfg: DEFAULTS, fetchFn, predictor, events: log, sessionId: 's', now: () => 1_000_000 });
});

test('max 4 concurrent, rest queued', async () => {
  s.onSearch(msg(H5));
  expect(specLive()).toHaveLength(4);
  expect(calls.map(c => c.url)).not.toContain('https://e.com/');
  done('https://a.com/');
  await flush();
  expect(specLive().filter(c => c.url !== 'https://a.com/')).toHaveLength(4);
  expect(calls.map(c => c.url)).toContain('https://e.com/');
});

test('per-host cap 2', () => {
  s.onSearch(msg(['https://same.com/1', 'https://same.com/2', 'https://same.com/3']));
  expect(calls.map(c => c.url)).toEqual(['https://same.com/1', 'https://same.com/2']);
});

test('queue starts highest-utility eligible prefetch when a slot frees', async () => {
  admit = [1, 2, 3, 4, 5, 6];
  utilityOf = r => ({ 1: 9, 2: 8, 3: 7, 4: 6, 5: 1, 6: 5 } as Record<number, number>)[r];
  s.onSearch(msg(H5));
  done('https://a.com/');
  await flush();
  expect(calls[calls.length - 1].url).toBe('https://f.com/');
});

test('real fetch preempts lowest-utility prefetch at cap', async () => {
  s.onSearch(msg(H5));
  const p = s.fetchForClaude('https://other.com/');
  expect(calls.filter(c => c.signal.aborted).map(c => c.url)).toEqual(['https://d.com/']);
  const pe = events.find(e => e.type === 'preempt')!;
  expect(pe).toMatchObject({ url: 'https://d.com/', rank: 4 });
  expect(pe.searchId).toBeTruthy();
  done('https://other.com/');
  await p;
  // not requeued
  expect(calls.filter(c => c.url === 'https://d.com/')).toHaveLength(1);
  expect(events.filter(e => e.type === 'prefetch_done' && e.url === 'https://d.com/')).toHaveLength(0);
});

test('joined prefetch is never preempted', async () => {
  s.onSearch(msg(H5));
  const j = s.fetchForClaude('https://d.com/'); // lowest utility, joined
  const p = s.fetchForClaude('https://other.com/');
  expect(calls.filter(c => c.signal.aborted).map(c => c.url)).toEqual(['https://c.com/']);
  done('https://d.com/'); done('https://other.com/');
  await Promise.all([j, p]);
});

test('real fetches never wait and below cap nothing is preempted', () => {
  s.onSearch(msg(H5.slice(0, 2)));
  void s.fetchForClaude('https://other.com/');
  expect(calls.some(c => c.signal.aborted)).toBe(false);
  expect(calls.at(-1)).toMatchObject({ url: 'https://other.com/', speculative: false });
});

test('fallback: failed rank 1 admits next unstarted rank', async () => {
  admit = [1, 2, 3];
  s.onSearch(msg(H5));
  calls.find(c => c.url === 'https://a.com/')!.reject(new Error('boom'));
  await flush();
  expect(calls.map(c => c.url)).toContain('https://d.com/');
  expect(calls.map(c => c.url)).not.toContain('https://e.com/');
});

test('fallback on prefetch status >= 400', async () => {
  admit = [1, 2, 3];
  s.onSearch(msg(H5));
  done('https://b.com/', { status: 404 });
  await flush();
  expect(calls.map(c => c.url)).toContain('https://d.com/');
});

test('fallback after a failed real fetch', async () => {
  admit = [1];
  s.onSearch(msg(H5));
  done('https://a.com/');
  await flush();
  const p = s.fetchForClaude('https://b.com/');
  done('https://b.com/', { status: 503 });
  await p;
  expect(calls.map(c => c.url)).toContain('https://c.com/');
});

test('fallback respects per-search budget 5', async () => {
  admit = [1, 2, 3];
  const urls = Array.from({ length: 12 }, (_, i) => `https://h${i}.com/`);
  s.onSearch(msg(urls));
  const failed = new Set<Call>();
  for (let i = 0; i < 10; i++) {
    const c = specLive().find(x => !failed.has(x));
    if (!c) break;
    failed.add(c);
    c.reject(new Error('boom'));
    await flush();
  }
  expect(events.filter(e => e.type === 'prefetch_start')).toHaveLength(5);
});

test('joiners of a failed real fetch share its outcome', async () => {
  const p1 = s.fetchForClaude('https://x.com/');
  const p2 = s.fetchForClaude('https://x.com/');
  done('https://x.com/', { status: 503 });
  const [o1, o2] = await Promise.all([p1, p2]);
  expect(calls).toHaveLength(1);
  expect(o1.result.status).toBe(503);
  expect(o2.result.status).toBe(503);
});

test('joiners of a thrown real fetch get the same error', async () => {
  const p1 = s.fetchForClaude('https://x.com/');
  const p2 = s.fetchForClaude('https://x.com/');
  const e = new Error('net');
  calls[0].reject(e);
  await expect(p1).rejects.toBe(e);
  await expect(p2).rejects.toBe(e);
  expect(calls).toHaveLength(1);
});
