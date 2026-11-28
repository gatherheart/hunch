import { expect, test } from 'vitest';
import { DEFAULTS } from '../src/config.js';
import type { HunchEvent } from '../src/events.js';
import { defaultVariants, formatReplay, replay } from '../src/replay.js';

// Synthetic log: Claude always opens docs.dev (at rank 3) and rank 1 every other search.
function log(n: number): HunchEvent[] {
  const ev: HunchEvent[] = [];
  for (let i = 0; i < n; i++) {
    const id = `s${i}`;
    ev.push({ t: i, type: 'search', session: 'a', searchId: id, hosts: ['a.com', 'seo.com', 'docs.dev', 'b.com'] });
    if (i % 2 === 0) ev.push({ t: i, type: 'miss', session: 'a', searchId: id, rank: 1, ms: 100 });
    ev.push({ t: i, type: 'hit', session: 'a', searchId: id, rank: 3, ms: 500 });
    ev.push({ t: i, type: 'hit', session: 'a', searchId: id, rank: 3, ms: 500 }); // repeat open
  }
  return ev;
}

test('counts prefetches, used, opens; repeat opens count once', () => {
  const r = replay(log(10), { name: 'x', cfg: { ...DEFAULTS, coldStartRanks: 3 }, hostLift: false });
  // Cold start the whole time: ranks 1-3 predicted in every search.
  expect(r).toMatchObject({ searches: 10, prefetches: 30, opens: 15, used: 15, skipped: 0 });
  expect(r.precision).toBe(0.5);
  expect(r.recall).toBe(1);
  expect(r.top1).toBe(0.5); // rank 1 first in order, opened in half
  expect(r.savedMs).toBe(5 * 100 + 10 * 500);
});

// docs.dev moves through ranks 1-4 and is always opened; other sites never are.
function moving(n: number): HunchEvent[] {
  const ev: HunchEvent[] = [];
  for (let i = 0; i < n; i++) {
    const hosts = ['a.com', 'seo.com', 'b.com', 'c.com'];
    const r = i % 4;
    hosts[r] = 'docs.dev';
    ev.push({ t: i, type: 'search', session: 'a', searchId: `s${i}`, hosts });
    ev.push({ t: i, type: 'hit', session: 'a', searchId: `s${i}`, rank: r + 1, ms: 500 });
  }
  return ev;
}

test('host lift beats rank-only when the favored site moves between ranks', () => {
  const [v1, cur] = defaultVariants().map(v => replay(moving(200), v));
  expect(cur.precision!).toBeGreaterThan(v1.precision! * 2);
  expect(cur.top1!).toBeGreaterThan(v1.top1!);
  // Small recall cost: the 2-rank cold start skips ranks 3-4 early on.
  expect(cur.recall!).toBeGreaterThan(v1.recall! - 0.05);
});

test('searches without host lists are skipped', () => {
  const ev: HunchEvent[] = [{ t: 0, type: 'search', session: 'a', searchId: 'old' }, { t: 1, type: 'hit', session: 'a', searchId: 'old', rank: 1 }];
  const r = replay(ev, defaultVariants()[1]);
  expect(r).toMatchObject({ searches: 0, skipped: 1, opens: 0 });
  expect(formatReplay([r])).toContain('1 older searches have no host list');
});

test('formatReplay prints one row per variant', () => {
  const out = formatReplay(defaultVariants().map(v => replay(log(30), v)));
  expect(out).toContain('30 searches');
  expect(out).toContain('v1: rank only, cold 1-3');
  expect(out).toContain('current, tau 0.3');
});

test('hinted searches are left out of replay', () => {
  const ev = log(4);
  (ev[0] as HunchEvent).hinted = true;
  const r = replay(ev, defaultVariants()[1]);
  expect(r).toMatchObject({ searches: 3, hinted: 1 });
  expect(formatReplay([r])).toContain('1 hinted searches skipped');
});
