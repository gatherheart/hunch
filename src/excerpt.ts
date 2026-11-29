// Picks the parts of a long page that match a query, so Claude reads less.

export interface Block { title: string; level: number; start: number; end: number }

const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const MAX_BLOCK = 3000; // long sections are split into parts of about this size

// Heading text without link targets or Markdown escapes.
const cleanTitle = (t: string) => t.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\\(.)/g, '$1').replace(/\s+/g, ' ').trim();

// Splits Markdown into sections at headings (ignoring code fences).
export function sections(md: string): Block[] {
  const heads: { title: string; level: number; start: number }[] = [];
  let pos = 0, fence = false;
  for (const line of md.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const m = fence ? null : HEADING.exec(line);
    if (m) heads.push({ title: cleanTitle(m[2]) || m[2], level: m[1].length, start: pos });
    pos += line.length + 1;
  }
  if (!heads.length || heads[0].start > 0) heads.unshift({ title: '(top)', level: 0, start: 0 });
  return heads.map((h, i) => ({ ...h, end: i + 1 < heads.length ? heads[i + 1].start : md.length }));
}

// Splits long sections at paragraph breaks so a match stays small.
function blocks(md: string): Block[] {
  const out: Block[] = [];
  for (const s of sections(md)) {
    if (s.end - s.start <= MAX_BLOCK) { out.push(s); continue; }
    let a = s.start, part = 1;
    while (a < s.end) {
      let b = Math.min(s.end, a + MAX_BLOCK);
      if (b < s.end) {
        const brk = md.lastIndexOf('\n\n', b);
        if (brk > a + MAX_BLOCK / 2) b = brk + 2;
      }
      out.push({ title: part === 1 ? s.title : `${s.title} (part ${part})`, level: s.level, start: a, end: b });
      a = b; part++;
    }
  }
  return out;
}

const STOP = new Set('a an and are as at be by can do does for from has have how i in is it its of on or that the this to was what when where which who why will with you your'.split(' '));

// Words for matching: link targets and escapes removed; identifiers like
// client_max_body_size also count as their parts.
export function terms(s: string): string[] {
  const text = s.replace(/\]\([^)]*\)/g, ']').replace(/\\(?=[\\`*_{}[\]()#+.!-])/g, '').toLowerCase();
  const out: string[] = [];
  for (let t of text.match(/[\p{L}\p{N}][\p{L}\p{N}._-]*/gu) ?? []) {
    t = t.replace(/[._-]+$/, '');
    const parts = t.split(/[._-]+/);
    for (const w of parts.length > 1 ? [t, ...parts] : [t]) {
      if (!STOP.has(w) && (w.length > 1 || /\d/.test(w))) out.push(w);
    }
  }
  return out;
}

// Share of a block that is link targets (tables of contents, nav lists).
const linkShare = (text: string) => (text.match(/\]\([^)]*\)/g) ?? []).join('').length / (text.length || 1);

// BM25 score of each block; heading words count three times.
function score(md: string, bs: Block[], query: string[]): number[] {
  const docs = bs.map(b => {
    const words = [...terms(md.slice(b.start, b.end)), ...Array(3).fill(terms(b.title)).flat()];
    const tf = new Map<string, number>();
    for (const w of words) tf.set(w, (tf.get(w) ?? 0) + 1);
    return { tf, len: words.length };
  });
  const avg = docs.reduce((t, d) => t + d.len, 0) / (docs.length || 1) || 1;
  const q = [...new Set(query)];
  const idf = new Map(q.map(t => {
    const n = docs.filter(d => d.tf.has(t)).length;
    return [t, Math.log(1 + (docs.length - n + 0.5) / (n + 0.5))];
  }));
  return docs.map((d, i) => {
    const s = q.reduce((s, t) => {
      const f = d.tf.get(t) ?? 0;
      return s + (idf.get(t)! * f * 2.2) / (f + 1.2 * (0.25 + 0.75 * d.len / avg));
    }, 0);
    // Link lists mention every topic but explain none.
    return linkShare(md.slice(bs[i].start, bs[i].end)) > 0.4 ? s * 0.2 : s;
  });
}

// Headings with offsets; drops deeper levels until it fits.
export function outline(md: string, maxChars: number): string {
  const hs = sections(md).filter(s => s.level > 0);
  for (let depth = 6; depth >= 1; depth--) {
    const lines = hs.filter(h => h.level <= depth).map(h => `${'  '.repeat(h.level - 1)}- ${h.title} @${h.start}`);
    const text = lines.join('\n');
    if (text.length <= maxChars || depth === 1) {
      if (text.length <= maxChars) return text;
      const kept: string[] = [];
      let n = 0;
      for (const l of lines) { if (n + l.length + 1 > maxChars) break; kept.push(l); n += l.length + 1; }
      return kept.join('\n') + `\n… ${lines.length - kept.length} more headings`;
    }
  }
  return '';
}

export interface Excerpt { text: string; shown: number; total: number }

// Outline plus the best-matching blocks in page order, or null when nothing matches.
export function excerpt(md: string, query: string, maxChars: number): Excerpt | null {
  const q = terms(query);
  if (!q.length) return null;
  const bs = blocks(md);
  const sc = score(md, bs, q);
  const best = Math.max(0, ...sc);
  if (best <= 0) return null;
  const outlineText = outline(md, Math.floor(maxChars / 3));
  let room = maxChars - outlineText.length;
  const picked: number[] = [];
  // Highest score first; skip weak matches.
  for (const i of sc.map((_, i) => i).sort((a, b) => sc[b] - sc[a])) {
    if (sc[i] < best * 0.3) break;
    const len = bs[i].end - bs[i].start;
    if (len > room) { if (!picked.length) { picked.push(i); room = 0; } continue; }
    picked.push(i); room -= len;
  }
  picked.sort((a, b) => a - b);
  const parts = picked.map(i => {
    const b = bs[i];
    const body = md.slice(b.start, b.end).slice(0, maxChars).trimEnd();
    return `--- @${b.start}: ${b.title} ---\n${body}`;
  });
  const shown = picked.reduce((t, i) => t + Math.min(maxChars, bs[i].end - bs[i].start), 0);
  const text = [outlineText ? `Outline:\n${outlineText}` : '', ...parts].filter(Boolean).join('\n\n');
  return { text, shown, total: md.length };
}
