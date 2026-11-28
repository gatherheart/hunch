import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import TurndownService from 'turndown';

function makeTurndown(): TurndownService {
  const td = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
  td.remove(['script', 'style', 'noscript']);
  return td;
}

const MAX_TAGS = 50_000;

// True if html has more than MAX_TAGS tags (early exit).
function tooManyTags(html: string): boolean {
  let n = 0;
  for (const _ of html.matchAll(/<[a-zA-Z]/g)) if (++n > MAX_TAGS) return true;
  return false;
}

// Bounded fallback: strip script/style blocks, then all tags.
function plainText(html: string): string {
  return html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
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
  sanitize(document);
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
    absolutize(fresh as unknown as Document, url);
    content = fresh.body?.innerHTML ?? '';
  }
  const body = makeTurndown().turndown(content).trim();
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
