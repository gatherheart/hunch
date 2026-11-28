import { describe, expect, test } from 'vitest';
import { chunk, htmlToMarkdown } from '../src/extract.js';

describe('extract', () => {
  test('article extracted, nav dropped', () => {
    const md = htmlToMarkdown('<html><head><title>T</title></head><body><nav>MENU</nav><article><h2>Sub</h2><p>' + 'word '.repeat(80) + '</p></article></body></html>', 'https://x.com/');
    expect(md.startsWith('# T')).toBe(true);
    expect(md).toContain('## Sub');
    expect(md).not.toContain('MENU');
  });
  test('falls back to body', () => {
    expect(htmlToMarkdown('<body><p>tiny</p></body>', 'https://x.com/')).toContain('tiny');
  });
  test('relative links resolved against url', () => {
    const md = htmlToMarkdown('<html><head><title>T</title></head><body><article><p>' + 'word '.repeat(80) + '<a href="/docs/x">doc</a></p></article></body></html>', 'https://x.com/a/b');
    expect(md).toContain('https://x.com/docs/x');
  });
  test('relative links resolved in body fallback', () => {
    expect(htmlToMarkdown('<body><p><a href="y">l</a></p></body>', 'https://x.com/a/b')).toContain('https://x.com/a/y');
  });
  test('chunking', () => {
    expect(chunk('abcdef', 0, 4)).toEqual({ text: 'abcd', nextOffset: 4, total: 6 });
    expect(chunk('abcdef', 4, 4)).toEqual({ text: 'ef', nextOffset: null, total: 6 });
    expect(chunk('abc', 10, 4)).toEqual({ text: '', nextOffset: null, total: 3 });
  });
});
