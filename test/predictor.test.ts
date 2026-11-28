import { expect, test } from 'vitest';
import { Predictor, siteOf } from '../src/predictor.js';
import { DEFAULTS } from '../src/config.js';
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

test('default cold start → ranks 1-2', () => {
  expect(new Predictor(DEFAULTS).predict(urls).map(p => p.rank)).toEqual([1, 2]);
});

const warm = () => {
  const p = new Predictor(cfg);
  for (let i = 0; i < 20; i++) p.recordSearch();
  return p;
};

test('host lift: opened site goes up, ignored site goes down, unknown is neutral', () => {
  const p = warm();
  for (let i = 0; i < 40; i++) {
    p.recordSearch(['seo.com', 'docs.dev', 'x.com']);
    p.recordOpen(2, 'docs.dev');
  }
  const base = p.rankRate(2);
  expect(p.confidence(2, 'docs.dev')).toBeGreaterThan(base);
  expect(p.confidence(1, 'seo.com')).toBeLessThan(p.rankRate(1));
  expect(p.confidence(2, 'new.org')).toBeCloseTo(base);
  expect(p.hostLift('unknown.io')).toBe(1);
});

test('host lift is shrunk toward 1 with little data', () => {
  const p = warm();
  p.recordSearch(['a.com']);
  p.recordOpen(1, 'a.com');
  const lift = p.hostLift('a.com');
  expect(lift).toBeGreaterThan(1);
  expect(lift).toBeLessThan(1.3);
});

test('a favored site can lift a deep rank over tau', () => {
  const p = warm();
  for (let i = 0; i < 30; i++) { p.recordSearch(['a.com', 'b.com', 'c.com', 'docs.dev']); p.recordOpen(4, 'docs.dev'); }
  const ranks = p.predict(['https://a.com/', 'https://b.com/', 'https://c.com/', 'https://docs.dev/x']).map(x => x.rank);
  expect(ranks).toContain(4);
});

test('confidence is capped at 1', () => {
  const p = warm();
  for (let i = 0; i < 50; i++) { p.recordSearch(['a.com']); p.recordOpen(1, 'a.com'); p.recordOpen(1, 'a.com'); }
  expect(p.confidence(1, 'a.com')).toBeLessThanOrEqual(1);
});

test('siteOf lowercases and drops www', () => {
  expect(siteOf('WWW.Example.COM')).toBe('example.com');
  expect(siteOf('docs.example.com')).toBe('docs.example.com');
});

test('cold start ignores host lift', () => {
  const p = new Predictor(cfg);
  p.recordSearch(['a.com']);
  for (let i = 0; i < 10; i++) p.recordOpen(1, 'a.com');
  expect(p.confidence(1, 'a.com')).toBe(0.3);
});

test('fromEvents maps opens to hosts via search events', () => {
  const ev: HunchEvent[] = [];
  for (let i = 0; i < 25; i++) {
    ev.push({ t: i, type: 'search', session: 's', searchId: `s${i}`, hosts: ['seo.com', 'www.docs.dev'] });
    ev.push({ t: i, type: 'hit', session: 's', searchId: `s${i}`, rank: 2, host: 'docs.dev' });
  }
  const p = Predictor.fromEvents(ev, cfg);
  expect(p.hostLift('docs.dev')).toBeGreaterThan(1);
  expect(p.hostLift('seo.com')).toBeLessThan(1);
});
