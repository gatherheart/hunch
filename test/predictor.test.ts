import { expect, test } from 'vitest';
import { Predictor } from '../src/predictor.js';
import type { HunchEvent } from '../src/events.js';

const cfg = { tau: 0.15, perSearchBudget: 5, coldStartConfidence: 0.3, coldStartRanks: 3, coldStartSearches: 20 };
const urls = Array.from({ length: 8 }, (_, i) => `https://h${i}.com/`);

test('cold start → ranks 1-3', () => {
  expect(new Predictor(cfg).predict(urls).map(p => p.rank).sort()).toEqual([1, 2, 3]);
});

test('learned: only frequently opened ranks pass tau', () => {
  const p = new Predictor(cfg);
  for (let i = 0; i < 20; i++) p.recordSearch();
  for (let i = 0; i < 15; i++) p.recordOpen(2);
  expect(p.confidence(2)).toBeCloseTo(16 / 22);
  expect(p.confidence(1)).toBeCloseTo(1 / 22);
  expect(p.predict(urls).map(x => x.rank)).toEqual([2]);
});

test('orders by utility (confidence × expected time)', () => {
  const p = new Predictor(cfg);
  p.recordFetchTime('h2.com', 5000);
  p.recordFetchTime('h0.com', 100);
  expect(p.predict(urls)[0].rank).toBe(3);
});

test('ties break by rank ascending', () => {
  expect(new Predictor(cfg).predict(urls).map(p => p.rank)).toEqual([1, 2, 3]);
});

test('budget caps at 5', () => {
  const p = new Predictor({ ...cfg, coldStartRanks: 8 });
  expect(p.predict(urls)).toHaveLength(5);
});

test('unparseable urls are skipped', () => {
  const p = new Predictor(cfg);
  expect(p.predict(['not a url', 'https://a.com/']).map(x => x.rank)).toEqual([2]);
});

test('expectedFetchMs: host mean, global mean, default', () => {
  const p = new Predictor(cfg);
  expect(p.expectedFetchMs('x.com')).toBe(1500);
  p.recordFetchTime('a.com', 100);
  p.recordFetchTime('b.com', 300);
  expect(p.expectedFetchMs('a.com')).toBe(100);
  expect(p.expectedFetchMs('x.com')).toBe(200);
});

test('fromEvents rebuilds counts', () => {
  const ev: HunchEvent[] = [];
  for (let i = 0; i < 20; i++) ev.push({ t: i, type: 'search', session: 's', searchId: `s${i}` });
  for (let i = 0; i < 15; i++) {
    ev.push({ t: 100 + i, type: 'hit', session: 's', searchId: `s${i}`, rank: 2 });
    ev.push({ t: 200 + i, type: 'join', session: 's', searchId: `s${i}`, rank: 2 }); // dup
  }
  ev.push({ t: 300, type: 'miss', session: 's', searchId: 's0', rank: null, host: 'h.com', ms: 400 });
  const p = Predictor.fromEvents(ev, cfg);
  expect(p.confidence(2)).toBeCloseTo(16 / 22);
  expect(p.confidence(1)).toBeCloseTo(1 / 22);
  expect(p.expectedFetchMs('h.com')).toBe(400);
});

test('predict is fast', () => {
  const p = new Predictor(cfg);
  const t = performance.now();
  p.predict(urls);
  expect(performance.now() - t).toBeLessThan(10);
});
