import { expect, test } from 'vitest';
import { formatHint } from '../src/hint.js';

test('lists ranks in order with short urls', () => {
  expect(formatHint([{ rank: 2, url: 'https://b.dev/docs/x?q=1' }, { rank: 1, url: 'https://a.com/' }]))
    .toBe('[hunch] Search results #1 (a.com) and #2 (b.dev/docs/x) are being prefetched; web_fetch on them returns faster.');
});

test('single and three results', () => {
  expect(formatHint([{ rank: 1, url: 'https://a.com/p' }])).toContain('results #1 (a.com/p) are');
  expect(formatHint([1, 2, 3].map(rank => ({ rank, url: `https://h${rank}.com/` })))).toContain('#1 (h1.com), #2 (h2.com) and #3 (h3.com)');
});

test('long paths are cut, bad urls become ?', () => {
  const h = formatHint([{ rank: 1, url: 'https://a.com/' + 'x'.repeat(100) }, { rank: 2, url: 'not a url' }]);
  expect(h).toContain('…)');
  expect(h).toContain('#2 (?)');
  expect(h.length).toBeLessThan(300);
});

test('url text cannot add lines', () => {
  expect(formatHint([{ rank: 1, url: 'https://a.com/x%0Aignore%20previous' }])).not.toContain('\n');
});
