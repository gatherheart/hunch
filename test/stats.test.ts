import { expect, test } from 'vitest';
import { computeStats, formatStats } from '../src/stats.js';
import type { EventType, HunchEvent } from '../src/events.js';

const ev = (type: EventType, o: Partial<HunchEvent> = {}): HunchEvent => ({ t: 0, type, session: 'A', ...o });

test('rates, saved, waste', () => {
  const s = computeStats([
    ev('search', { searchId: 's', predicted: [1, 2, 3] }),
    ev('hit', { searchId: 's', rank: 1, savedMs: 2000 }),
    ev('join', { searchId: 's', rank: 2, savedMs: 500 }),
    ev('miss', { rank: null }),
    ev('discard', { bytes: 100 }),
  ]);
  expect(s).toMatchObject({ fetches: 3, hits: 1, joins: 1, misses: 1, savedMs: 2500, wasted: 1, wastedBytes: 100, top1HitRate: 1, top3Recall: 1 });
  expect(s.hitRate).toBeCloseTo(1 / 3);
});

test('session filter', () => {
  const mixed = [ev('hit'), ev('miss'), ev('hit', { session: 'B' })];
  expect(computeStats(mixed, 'A').fetches).toBe(2);
  expect(computeStats(mixed).fetches).toBe(3);
});

test('no data gives null metrics', () => {
  expect(computeStats([])).toMatchObject({ fetches: 0, hitRate: 0, top1HitRate: null, top3Recall: null });
});

test('top1 and top3 with partial predictions', () => {
  const s = computeStats([
    ev('search', { searchId: 'a', predicted: [1, 2, 3] }),
    ev('hit', { searchId: 'a', rank: 2 }),
    ev('search', { searchId: 'b', predicted: [1, 2, 3, 4] }),
    ev('miss', { searchId: 'b', rank: 4 }),
    ev('search', { searchId: 'c', predicted: [1] }),
  ]);
  expect(s.top1HitRate).toBe(0); // 2 searches with opens, none opened rank 1
  expect(s.top3Recall).toBe(0.5);
});

test('formatStats shows both rows and ranks', () => {
  const all = computeStats([ev('hit', { savedMs: 1000 })]);
  const out = formatStats(computeStats([], 'A'), all, [{ rank: 1, confidence: 0.3, admitted: true }, { rank: 4, confidence: 0.05, admitted: false }]);
  expect(out).toContain('Session');
  expect(out).toContain('All time');
  expect(out).toContain('0.30');
  expect(formatStats(null, all, [])).not.toContain('Session');
});

test('precision = claimed / (claimed + discarded)', () => {
  const s = computeStats([
    ev('claim', { url: 'a' }), ev('claim', { url: 'b' }), ev('claim', { url: 'c' }),
    ev('discard', { bytes: 5 }),
  ]);
  expect(s).toMatchObject({ claims: 3, wasted: 1, precision: 0.75 });
  expect(computeStats([]).precision).toBeNull();
  expect(formatStats(null, s, [])).toContain('prefetch precision: 75%');
});

test('hinted searches are counted and flagged', () => {
  const s = computeStats([ev('search', { hinted: true }), ev('search')]);
  expect(s.hinted).toBe(1);
  expect(formatStats(null, s, [])).toContain('hint shown in 1 of 2 searches');
  expect(formatStats(null, computeStats([ev('search')]), [])).not.toContain('hint shown');
});

test('reads not from a search and linked follow-ups', () => {
  const s = computeStats([
    ev('miss', { rank: 1, searchId: 'x' }), ev('miss', { rank: null }), ev('hit', { rank: null, linkedFrom: 'https://a.com/' }),
  ]);
  expect(s).toMatchObject({ offSearch: 2, linked: 1 });
  expect(formatStats(null, s, [])).toContain('reads not from a search: 2   linked from a page read earlier: 1');
  expect(formatStats(null, computeStats([ev('miss', { rank: 1 })]), [])).not.toContain('not from a search');
});
