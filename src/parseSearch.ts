import { normalizeUrl } from './url.js';

const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

// Flattens results[].content[].url in order; skips text entries; dedupes.
// Sends the original URL; the normalized form is only for dedupe.
// Titles line up with urls (empty when missing), cut to MAX_TITLE.
const MAX_TITLE = 200;

export function extractSearch(toolResponse: unknown): { query: string; urls: string[]; titles: string[] } | null {
  let r = toolResponse;
  if (typeof r === 'string') {
    try { r = JSON.parse(r); } catch { return null; }
  }
  if (!isObj(r) || !Array.isArray(r.results)) return null;
  const urls: string[] = [];
  const titles: string[] = [];
  const seen = new Set<string>();
  for (const entry of r.results) {
    if (!isObj(entry) || !Array.isArray(entry.content)) continue;
    for (const item of entry.content) {
      if (!isObj(item) || typeof item.url !== 'string') continue;
      const n = normalizeUrl(item.url);
      if (n && !seen.has(n)) {
        seen.add(n); urls.push(item.url);
        titles.push(typeof item.title === 'string' ? item.title.slice(0, MAX_TITLE) : '');
      }
    }
  }
  if (urls.length === 0) return null;
  return { query: typeof r.query === 'string' ? r.query : '', urls, titles };
}
