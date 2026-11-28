import { fetch } from 'undici';
import { htmlToMarkdown } from './extract.js';
import type { ConvertFn } from './convertPool.js';
import { isIP } from 'node:net';
import { assertHopAllowed, guardedDispatcher, isPublicAddress } from './netguard.js';

export interface FetchResult {
  requestedUrl: string;
  finalUrl: string;
  status: number;
  contentType: string;
  markdown: string;
  bytes: number;
  ms: number;
  truncated: boolean;
}
export interface FetchOptions {
  guard: boolean;
  signal?: AbortSignal;
  maxBytes: number;
  timeoutMs: number;
  convert?: ConvertFn; // HTML to Markdown; inline by default
}

const MAX_REDIRECTS = 5;
export const USER_AGENT = 'hunch/0.1 (+https://github.com/gatherheart/hunch)';
// The only headers we send: no cookies, auth or referer.
const HEADERS = {
  'user-agent': USER_AGENT,
  accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1',
};

// Find a guard error behind undici's wrapper
function unwrap(err: unknown): unknown {
  for (let e: any = err, i = 0; e && i < 5; e = e.cause, i++) {
    if (e.code === 'EHUNCH_PRIVATE' || e.code === 'EHUNCH_CREDENTIALS') return e;
  }
  return err;
}

// 'check': every hop must be public. Real fetches that start private stay free.
export function redirectPolicy(firstHopPublic: boolean, guard: boolean): 'check' | 'free' {
  return guard || firstHopPublic ? 'check' : 'free';
}

async function isPublicHost(url: URL, signal: AbortSignal): Promise<boolean> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) return isPublicAddress(host);
  try { await assertHopAllowed(url, signal); return true; } catch { return false; }
}

const HTML_TYPES = new Set(['text/html', 'application/xhtml+xml']);

function decoderFor(label: string | undefined): TextDecoder {
  try { return new TextDecoder(label?.trim() || 'utf-8'); } catch { return new TextDecoder('utf-8'); }
}

// Charset from Content-Type, else <meta> in the first 2 KB of HTML, else UTF-8.
export function decodeBody(buf: Uint8Array, contentTypeHeader: string, isHtml: boolean): string {
  let label = /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(contentTypeHeader)?.[1];
  if (!label && isHtml) {
    const head = new TextDecoder('ascii').decode(buf.subarray(0, 2048));
    label = /<meta[^>]*?charset\s*=\s*["']?\s*([\w.:-]+)/i.exec(head)?.[1];
  }
  return decoderFor(label).decode(buf);
}

export async function fetchPage(url: string, opts: FetchOptions): Promise<FetchResult> {
  const start = Date.now();
  const signals = [AbortSignal.timeout(opts.timeoutMs)];
  if (opts.signal) signals.push(opts.signal);
  const signal = AbortSignal.any(signals);
  let dispatcher: ReturnType<typeof guardedDispatcher> | undefined;
  try {
    let current = new URL(url);
    const web = current.protocol === 'http:' || current.protocol === 'https:';
    const firstPublic = !opts.guard && web && await isPublicHost(current, signal);
    const policy = redirectPolicy(firstPublic, opts.guard);
    if (policy === 'check') dispatcher = guardedDispatcher();
    for (let redirects = 0; ; redirects++) {
      if (current.protocol !== 'http:' && current.protocol !== 'https:') throw new Error(`unsupported protocol: ${current.protocol}`);
      if (current.username || current.password) {
        if (opts.guard) throw Object.assign(new Error('URL contains credentials'), { code: 'EHUNCH_CREDENTIALS' });
        current.username = '';
        current.password = '';
      }
      // The first hop of a real fetch was checked above.
      if (policy === 'check' && (opts.guard || redirects > 0)) await assertHopAllowed(current, signal);
      const res = await fetch(current, { redirect: 'manual', signal, dispatcher, headers: HEADERS });
      const loc = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && loc) {
        await res.body?.cancel();
        if (redirects >= MAX_REDIRECTS) throw new Error('too many redirects');
        current = new URL(loc, current);
        continue;
      }
      const rawType = res.headers.get('content-type') ?? '';
      const contentType = rawType.split(';')[0].trim().toLowerCase();
      const shown = contentType || '(none)';
      const isHtml = HTML_TYPES.has(contentType);
      if (!isHtml && !contentType.startsWith('text/') && contentType !== 'application/json' && contentType !== 'application/xml') {
        await res.body?.cancel();
        throw new Error(`unsupported content type: ${shown}`);
      }
      // Read up to maxBytes, cancel the rest
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      let truncated = false;
      if (res.body) {
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const room = opts.maxBytes - bytes;
          if (value.length > room) {
            chunks.push(value.subarray(0, room));
            bytes += room;
            truncated = true;
            await reader.cancel();
            break;
          }
          chunks.push(value);
          bytes += value.length;
        }
      }
      const text = decodeBody(Buffer.concat(chunks), rawType, isHtml);
      const finalUrl = current.href;
      const markdown = !isHtml ? text
        : opts.convert ? await opts.convert(text, finalUrl, signal) : htmlToMarkdown(text, finalUrl);
      return {
        requestedUrl: url,
        finalUrl,
        status: res.status,
        contentType,
        markdown,
        bytes,
        ms: Date.now() - start,
        truncated,
      };
    }
  } catch (err) {
    throw unwrap(err);
  } finally {
    await dispatcher?.close().catch(() => {});
  }
}
