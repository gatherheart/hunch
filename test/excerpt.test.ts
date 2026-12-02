import { describe, expect, it } from 'vitest';
import { excerpt, outline, sections, terms } from '../src/excerpt.js';
import { formatFetchOutput } from '../src/mcpServer.js';

const filler = (n: number) => Array.from({ length: n }, (_, i) => `Paragraph ${i} about general protocol semantics and caching.`).join('\n\n');
const rfc = [
  '# HTTP Semantics', filler(40),
  '## 15.5.13. 412 Precondition Failed', 'The 412 status code means a precondition was false.',
  '## 15.5.14. 413 Content Too Large', 'The 413 (Content Too Large) status code means the request content is larger than the server will process.',
  '## 15.5.15. 414 URI Too Long', 'The 414 status code means the target URI is too long.', filler(40),
  '## B.4. Changes from RFC 7231', 'The 413 status code was renamed from Payload Too Large to Content Too Large.', filler(20),
].join('\n\n');

describe('sections', () => {
  it('splits at headings and skips code fences', () => {
    const md = 'intro\n# A\ntext\n```\n# not a heading\n```\n## B\nmore';
    expect(sections(md).map(s => [s.title, s.level])).toEqual([['(top)', 0], ['A', 1], ['B', 2]]);
    const s = sections(md);
    expect(s.at(-1)!.end).toBe(md.length);
    expect(md.slice(s[1].start)).toMatch(/^# A/);
  });
});

describe('terms', () => {
  it('drops stopwords and keeps numbers', () => {
    expect(terms('What is the 413 status in RFC 7231?')).toEqual(['413', 'status', 'rfc', '7231']);
  });
});

describe('excerpt', () => {
  it('returns the matching sections with offsets, in page order', () => {
    const ex = excerpt(rfc, '413 old name in RFC 7231', 3000)!;
    expect(ex.total).toBe(rfc.length);
    expect(ex.text).toContain('413 Content Too Large ---');
    expect(ex.text).toContain('Changes from RFC 7231 ---');
    expect(ex.text).not.toContain('URI Too Long ---');
    expect(ex.text.indexOf('413 Content Too Large ---')).toBeLessThan(ex.text.indexOf('Changes from RFC 7231 ---'));
    const at = Number(/--- @(\d+): 15\.5\.14/.exec(ex.text)![1]);
    expect(rfc.slice(at)).toMatch(/^## 15\.5\.14/);
    expect(ex.text.length).toBeLessThan(3500);
  });

  it('includes an outline', () => {
    expect(excerpt(rfc, '413', 3000)!.text).toMatch(/^Outline:\n- HTTP Semantics @0/);
  });

  it('is null without a usable query or match', () => {
    expect(excerpt(rfc, 'the of and', 3000)).toBeNull();
    expect(excerpt(rfc, 'kubernetes', 3000)).toBeNull();
  });

  it('splits a long section without headings into parts', () => {
    const md = filler(200) + '\n\nThe secret flag is zebra42.\n\n' + filler(200);
    const ex = excerpt(md, 'zebra42 flag', 4000)!;
    expect(ex.text).toContain('zebra42');
    expect(ex.text.length).toBeLessThan(4500);
  });
});

describe('outline', () => {
  it('drops deeper levels to fit', () => {
    const md = Array.from({ length: 50 }, (_, i) => `# Top ${i}\n\n## Sub ${i}\n\ntext`).join('\n\n');
    const o = outline(md, 600);
    expect(o).toContain('- Top 0 @0');
    expect(o).not.toContain('Sub');
    expect(o.length).toBeLessThanOrEqual(640);
  });
});

describe('formatFetchOutput with a query', () => {
  const r = { finalUrl: 'https://a.com/', status: 200, markdown: rfc } as Parameters<typeof formatFetchOutput>[0];
  it('excerpts long pages', () => {
    const out = formatFetchOutput(r, { offset: 0, maxChars: 20000, query: '413 RFC 7231', excerptChars: 3000 });
    expect(out).toContain(`[long page (${rfc.length} chars)`);
    expect(out).toContain('413 Content Too Large ---');
  });
  it('keeps the old behavior for short pages, offsets, and no match', () => {
    const short = { ...r, markdown: 'hello 413' };
    expect(formatFetchOutput(short, { offset: 0, maxChars: 20000, query: '413', excerptChars: 3000 })).toMatch(/hello 413$/);
    expect(formatFetchOutput(r, { offset: 100, maxChars: 50, query: '413', excerptChars: 3000 })).not.toContain('Outline:');
    expect(formatFetchOutput(r, { offset: 0, maxChars: 1000, query: 'kubernetes', excerptChars: 3000 })).toContain('[content truncated');
  });
});

describe('matching details', () => {
  it('matches escaped identifiers and their parts', () => {
    expect(terms('client\\_max\\_body\\_size 1m')).toEqual(expect.arrayContaining(['client_max_body_size', 'body', 'size']));
    expect(terms('client_max_body_size')).toContain('client_max_body_size');
  });
  it('cleans link headings', () => {
    expect(sections('## [15.5.14.](https://x/#a) [413 Content Too Large](https://x/#b)\ntext')[0].title).toBe('15.5.14. 413 Content Too Large');
  });
  it('prefers a real section over a table of contents', () => {
    const toc = Array.from({ length: 30 }, (_, i) => `- [${i}. Topic ${i}](https://example.com/very/long/path#section-${i})`).join('\n')
      + '\n- [15. 413 Content Too Large](https://example.com/very/long/path#section-413)';
    const md = `# Doc\n\n## Contents\n\n${toc}\n\n${filler(60)}\n\n## 413 Content Too Large\n\nThe 413 status code means the content is too large.\n\n${filler(60)}`;
    const ex = excerpt(md, '413 Content Too Large', 2000)!;
    expect(ex.text).toContain('--- @');
    expect(ex.text.split('\n').filter(l => l.startsWith('--- @'))[0]).toContain('## 413'.slice(3));
    expect(ex.text).not.toContain('Contents ---');
  });
});
