import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import TurndownService from 'turndown';

function makeTurndown(): TurndownService {
  const td = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
  td.remove(['script', 'style', 'noscript']);
  return td;
}

// Readability over linkedom, then turndown; falls back to <body>.
export function htmlToMarkdown(html: string, url: string): string {
  // linkedom mis-parses fragments without <html>
  if (!/<html[\s>]/i.test(html)) html = `<html>${html}</html>`;
  const { document } = parseHTML(html);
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
  const end = offset + maxChars;
  return {
    text: text.slice(offset, end),
    nextOffset: end < total ? end : null,
    total,
  };
}
