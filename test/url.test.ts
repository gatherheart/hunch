import { expect, test } from 'vitest';
import { normalizeUrl } from '../src/url.js';

test.each([
  ['HTTPS://Example.COM:443/a/#x', 'https://example.com/a'],
  ['https://example.com/a/?b=2&a=1&utm_source=x&gclid=y', 'https://example.com/a?a=1&b=2'],
  ['https://example.com/', 'https://example.com/'],
  ['https://example.com', 'https://example.com/'],
])('normalize %s', (raw, want) => expect(normalizeUrl(raw)).toBe(want));

test('http and https differ', () =>
  expect(normalizeUrl('http://a.com/x')).not.toBe(normalizeUrl('https://a.com/x')));

test('rejects non-http', () => {
  expect(normalizeUrl('ftp://a.com')).toBeNull();
  expect(normalizeUrl('not a url')).toBeNull();
});

test('drops credentials', () => expect(normalizeUrl('https://u:p@a.com/x')).toBe('https://a.com/x'));
