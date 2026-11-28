import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { extractSearch } from '../src/parseSearch.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/websearch-post-tool-use.json', import.meta.url), 'utf8'));

test('real fixture yields ranked urls', () => {
  const r = extractSearch(fixture.tool_response)!;
  expect(r.urls.length).toBeGreaterThan(0);
  expect(r.urls[0]).toMatch(/^https?:\/\//);
});

test('flattens in order, dedupes, skips text', () => {
  expect(extractSearch({ query: 'q', results: [
    'some text',
    { content: [{ url: 'https://a.com/1' }, { url: 'https://A.com/1#x' }] },
    { content: [{ url: 'https://b.com/' }] }] })).toEqual({ query: 'q', urls: ['https://a.com/1', 'https://b.com/'] });
});

test('sends original urls; normalizes only to dedupe', () => {
  expect(extractSearch({ query: 'q', results: [{ content: [
    { url: 'https://a.com/docs/?b=1&a=2' }, { url: 'https://a.com/docs?a=2&b=1&utm_source=x' }, { url: 'https://b.com/x/' }] }] }))
    .toEqual({ query: 'q', urls: ['https://a.com/docs/?b=1&a=2', 'https://b.com/x/'] });
});

test('accepts a JSON string', () => {
  const s = JSON.stringify({ query: 'q', results: [{ content: [{ url: 'https://a.com/' }] }] });
  expect(extractSearch(s)).toEqual({ query: 'q', urls: ['https://a.com/'] });
});

test('skips bad entries inside content', () => {
  expect(extractSearch({ query: 'q', results: [{ content: [null, 'x', { url: 5 }, { url: 'ftp://x/' }, { url: 'https://a.com/' }] }] }))
    .toEqual({ query: 'q', urls: ['https://a.com/'] });
});

test.each([null, 'garbage', {}, { results: 'x' }, { results: [{ content: [] }] }])('bad shape %j -> null', v =>
  expect(extractSearch(v)).toBeNull());
