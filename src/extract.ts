import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import TurndownService from 'turndown';

const ALLOWED_SCHEMES = new Set(['http:', 'https:', 'mailto:']);

function badUrl(value: string | null, base: string): boolean {
  if (value === null) return false;
  try {
    return !ALLOWED_SCHEMES.has(new URL(value.trim(), base).protocol);
  } catch {
    return true;
  }
}

function makeTurndown(base: string): TurndownService {
  const td = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
  td.remove(['script', 'style', 'noscript']);
  // Output-time scheme allowlist: keep link text, drop images.
  td.addRule('unsafeLink', {
    filter: (n) => n.nodeName === 'A' && badUrl((n as HTMLElement).getAttribute('href'), base),
    replacement: (content) => content,
  });
  td.addRule('unsafeImage', {
    filter: (n) => n.nodeName === 'IMG' && badUrl((n as HTMLElement).getAttribute('src'), base),
    replacement: () => '',
  });
  return td;
}

const MAX_TAGS = 50_000;

// True if html has more than MAX_TAGS tags (early exit).
function tooManyTags(html: string): boolean {
  let n = 0;
  for (const _ of html.matchAll(/<[a-zA-Z]/g)) if (++n > MAX_TAGS) return true;
  return false;
}

// Bounded fallback: one linear scan that drops tags and script/style blocks.
export function plainText(html: string): string {
  const closers = { script: /<\/script/gi, style: /<\/style/gi };
  let out = '';
  let i = 0;
  for (;;) {
    const lt = html.indexOf('<', i);
    if (lt < 0) {
      out += html.slice(i);
      break;
    }
    // A bare "<" is text, not a tag
    if (!/[a-zA-Z/!?]/.test(html[lt + 1] ?? '')) {
      out += html.slice(i, lt + 1);
      i = lt + 1;
      continue;
    }
    out += html.slice(i, lt) + ' ';
    const gt = html.indexOf('>', lt);
    if (gt < 0) break; // unclosed tag: drop the rest
    const raw = /^<(script|style)(?![a-z0-9-])/i.exec(html.slice(lt, lt + 8));
    if (raw) {
      const re = closers[raw[1].toLowerCase() as 'script' | 'style'];
      re.lastIndex = gt;
      const end = re.exec(html);
      if (!end) break; // unclosed block: drop the rest
      const close = html.indexOf('>', end.index);
      if (close < 0) break;
      i = close + 1;
    } else {
      i = gt + 1;
    }
  }
  return out.replace(/\s+/g, ' ').trim();
}

// Remove active content so it can never reach the output.
function sanitize(document: Document): void {
  for (const el of Array.from(document.querySelectorAll('script, style, noscript'))) el.remove();
  for (const el of Array.from(document.querySelectorAll('*'))) {
    for (const name of el.getAttributeNames()) if (/^on/i.test(name)) el.removeAttribute(name);
  }
}

// Make links and images absolute so they can be followed.
function absolutize(document: Document, url: string): void {
  for (const [sel, attr] of [['a[href]', 'href'], ['img[src]', 'src']] as const) {
    for (const el of Array.from(document.querySelectorAll(sel))) {
      try {
        const abs = new URL(el.getAttribute(attr) ?? '', url);
        if (abs.protocol === 'javascript:') el.removeAttribute(attr);
        else el.setAttribute(attr, abs.href);
      } catch {
        // keep original value, unless it is a javascript: URL
        if (/^\s*javascript:/i.test(el.getAttribute(attr) ?? '')) el.removeAttribute(attr);
      }
    }
  }
}

// Readability over linkedom, then turndown; falls back to <body>.
export function htmlToMarkdown(html: string, url: string): string {
  if (tooManyTags(html)) return plainText(html);
  // linkedom mis-parses fragments without <html>
  if (!/<html[\s>]/i.test(html)) html = `<html>${html}</html>`;
  const { document } = parseHTML(html);
  sanitize(document as unknown as Document);
  absolutize(document as unknown as Document, url);
  const docTitle = document.title?.trim() ?? '';
  let title = docTitle;
  let content: string | null = null;
  try {
    const article = new Readability(document as unknown as Document).parse();
    if (article?.content) {
      content = article.content;
      title = article.title?.trim() || docTitle;
    }
  } catch {
    // fall through to body
  }
  if (content === null) {
    const fresh = parseHTML(html).document;
    sanitize(fresh as unknown as Document);
    absolutize(fresh as unknown as Document, url);
    content = fresh.body?.innerHTML ?? '';
  }
  const body = makeTurndown(url).turndown(content).trim();
  return title ? `# ${title}\n\n${body}` : body;
}

export function chunk(
  text: string,
  offset: number,
  maxChars: number,
): { text: string; nextOffset: number | null; total: number } {
  const total = text.length;
  offset = Math.max(0, offset);
  const end = offset + Math.max(1, maxChars);
  return {
    text: text.slice(offset, end),
    nextOffset: end < total ? end : null,
    total,
  };
}
