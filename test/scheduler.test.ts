import { beforeEach, expect, test, vi } from 'vitest';
import { Scheduler, type FetchFn } from '../src/scheduler.js';
import { DEFAULTS } from '../src/config.js';
import { Predictor } from '../src/predictor.js';
import type { FetchResult } from '../src/fetcher.js';
import type { EventLog, HunchEvent } from '../src/events.js';
import type { SearchMessage } from '../src/types.js';

const res = (url: string, o: Partial<FetchResult> = {}): FetchResult => ({
  requestedUrl: url, finalUrl: url, status: 200, contentType: 'text/html', markdown: 'x', bytes: 10, ms: 100, truncated: false, ...o,
});
const msg = (urls: string[]): SearchMessage => ({ type: 'search', sessionId: 's', query: 'q', urls, at: 0 });

interface Call { url: string; speculative: boolean; signal: AbortSignal; resolve: (r: FetchResult) => void; reject: (e: unknown) => void }

let t: number;
let calls: Call[];
let events: HunchEvent[];
let predictor: Predictor;
let s: Scheduler;
let appendFails = false;

const fetchFn: FetchFn = (url, o) => new Promise<FetchResult>((resolve, reject) => {
  calls.push({ url, speculative: o.speculative, signal: o.signal, resolve, reject });
});
const finish = (url: string, o: Partial<FetchResult> = {}) => [...calls].reverse().find(c => c.url === url)!.resolve(res(url, o));
const has = (type: string, url: string) => events.some(e => e.type === type && e.url === url);
const flush = () => new Promise(r => setTimeout(r, 0));
const A4 = ['https://a.com/', 'https://b.com/', 'https://c.com/', 'https://d.com/'];

beforeEach(() => {
  t = 1_000_000; calls = []; events = []; appendFails = false;
  predictor = new Predictor(DEFAULTS);
  const log = { append: (e: HunchEvent) => { if (appendFails) throw new Error('disk full'); events.push(e); }, readAll: () => events } as unknown as EventLog;
  s = new Scheduler({ cfg: DEFAULTS, fetchFn, predictor, events: log, sessionId: 's', now: () => t });
});

test('search starts prefetches for predicted ranks', () => {
  s.onSearch(msg(A4));
  expect(calls.map(c => [c.url, c.speculative])).toEqual([['https://a.com/', true], ['https://b.com/', true], ['https://c.com/', true]]);
  const se = events.find(e => e.type === 'search')!;
  expect(se.predicted).toEqual([1, 2, 3]);
  expect(se.searchId).toBeTruthy();
});

test('hit after completion', async () => {
  s.onSearch(msg(A4));
  finish('https://a.com/', { ms: 2400 });
  await flush();
  const o = await s.fetchForClaude('https://a.com');
  expect(o).toMatchObject({ kind: 'hit', savedMs: 2400, rank: 1 });
  expect(calls).toHaveLength(3);
  expect(has('hit', 'https://a.com/')).toBe(true);
});

test('join while in flight; two callers share one request', async () => {
  s.onSearch(msg(A4));
  t += 1100;
  const p1 = s.fetchForClaude('https://b.com/');
  const p2 = s.fetchForClaude('https://b.com/');
  finish('https://b.com/');
  const [o1, o2] = await Promise.all([p1, p2]);
  expect(o1).toMatchObject({ kind: 'join', savedMs: 1100 });
  expect(o2.kind).toBe('join');
  expect(calls.filter(c => c.url === 'https://b.com/')).toHaveLength(1);
});

test('scheme difference is a miss, not a false hit', async () => {
  s.onSearch(msg(A4));
  finish('https://a.com/');
  await flush();
  const p = s.fetchForClaude('http://a.com/');
  const c = calls[calls.length - 1];
  expect([c.url, c.speculative]).toEqual(['http://a.com/', false]);
  finish('http://a.com/');
  expect((await p).kind).toBe('miss');
});

test('stale after freshness window → miss', async () => {
  s.onSearch(msg(A4));
  finish('https://a.com/');
  await flush();
  t += 600_001;
  const p = s.fetchForClaude('https://a.com/');
  finish('https://a.com/');
  expect((await p).kind).toBe('miss');
});

test('failed prefetch → real fetch on join', async () => {
  s.onSearch(msg(A4));
  const p = s.fetchForClaude('https://b.com/');
  calls.find(c => c.url === 'https://b.com/')!.reject(new Error('boom'));
  await flush();
  const last = calls[calls.length - 1];
  expect(last.speculative).toBe(false);
  last.resolve(res('https://b.com/'));
  expect((await p).kind).toBe('miss');
});

test('5xx and 429 prefetches are not cached', async () => {
  s.onSearch(msg(A4));
  finish('https://a.com/', { status: 503 });
  finish('https://b.com/', { status: 429 });
  await flush();
  expect(s.peek('https://a.com/')).toBeNull();
  const p = s.fetchForClaude('https://b.com/');
  expect(calls[calls.length - 1].speculative).toBe(false);
  finish('https://b.com/');
  expect((await p).kind).toBe('miss');
});

test('redirect alias hit', async () => {
  s.onSearch(msg(A4));
  finish('https://a.com/', { finalUrl: 'https://a.com/final' });
  await flush();
  expect((await s.fetchForClaude('https://a.com/final')).kind).toBe('hit');
});

test('miss result is cached for later chunks', async () => {
  const p = s.fetchForClaude('https://z.com/');
  finish('https://z.com/');
  expect(await p).toMatchObject({ kind: 'miss', rank: null, savedMs: 0 });
  expect(s.peek('https://z.com/')).not.toBeNull();
  expect(events.filter(e => e.type === 'hit' || e.type === 'join' || e.type === 'miss')).toHaveLength(1);
});

test('sweep discards unclaimed', async () => {
  s.onSearch(msg(A4));
  finish('https://c.com/');
  finish('https://a.com/');
  await flush();
  await s.fetchForClaude('https://a.com/');
  t += 600_001;
  s.sweep();
  expect(has('discard', 'https://c.com/')).toBe(true);
  expect(has('discard', 'https://a.com/')).toBe(false);
  expect(s.peek('https://c.com/')).toBeNull();
});

test('opens recorded once per (search, rank)', async () => {
  const spy = vi.spyOn(predictor, 'recordOpen');
  s.onSearch(msg(A4));
  finish('https://a.com/');
  await flush();
  await s.fetchForClaude('https://a.com/');
  await s.fetchForClaude('https://a.com/');
  expect(spy).toHaveBeenCalledTimes(1);
  expect(spy).toHaveBeenCalledWith(1);
});

test('rank comes from the most recent search containing the url', async () => {
  s.onSearch(msg(A4));
  s.onSearch(msg(['https://x.com/', 'https://a.com/']));
  finish('https://a.com/');
  await flush();
  expect((await s.fetchForClaude('https://a.com/')).rank).toBe(2);
});

test('event log failures do not break fetching', async () => {
  appendFails = true;
  s.onSearch(msg(A4));
  finish('https://a.com/');
  await flush();
  expect((await s.fetchForClaude('https://a.com/')).kind).toBe('hit');
});

test('fetch times feed the predictor', async () => {
  const spy = vi.spyOn(predictor, 'recordFetchTime');
  s.onSearch(msg(A4));
  finish('https://a.com/', { ms: 321 });
  await flush();
  expect(spy).toHaveBeenCalledWith('a.com', 321);
});

test('miss overhead under 50 ms', async () => {
  const fast: FetchFn = async url => res(url);
  const real = new Scheduler({ cfg: DEFAULTS, fetchFn: fast, predictor, events: { append() {}, readAll: () => [] } as unknown as EventLog, sessionId: 's' });
  const start = Date.now();
  await real.fetchForClaude('https://q.com/');
  expect(Date.now() - start).toBeLessThan(50);
});
