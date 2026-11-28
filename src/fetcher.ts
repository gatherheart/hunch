import { fetch } from 'undici';
import { htmlToMarkdown } from './extract.js';
import { assertHopAllowed, guardedDispatcher } from './netguard.js';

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

export async function fetchPage(url: string, opts: FetchOptions): Promise<FetchResult> {
  const start = Date.now();
  const signals = [AbortSignal.timeout(opts.timeoutMs)];
  if (opts.signal) signals.push(opts.signal);
  const signal = AbortSignal.any(signals);
  const dispatcher = opts.guard ? guardedDispatcher() : undefined;
  try {
    let current = new URL(url);
    for (let redirects = 0; ; redirects++) {
      if (current.protocol !== 'http:' && current.protocol !== 'https:') throw new Error(`unsupported protocol: ${current.protocol}`);
      if (current.username || current.password) {
        if (opts.guard) throw Object.assign(new Error('URL contains credentials'), { code: 'EHUNCH_CREDENTIALS' });
        current.username = '';
        current.password = '';
      }
      if (opts.guard) await assertHopAllowed(current, signal);
      const res = await fetch(current, { redirect: 'manual', signal, dispatcher, headers: HEADERS });
      const loc = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && loc) {
        await res.body?.cancel();
        if (redirects >= MAX_REDIRECTS) throw new Error('too many redirects');
        current = new URL(loc, current);
        continue;
      }
      const contentType = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
      const shown = contentType || '(none)';
      const isHtml = contentType === 'text/html';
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
      const text = new TextDecoder('utf-8').decode(Buffer.concat(chunks));
      const finalUrl = current.href;
      return {
        requestedUrl: url,
        finalUrl,
        status: res.status,
        contentType,
        markdown: isHtml ? htmlToMarkdown(text, finalUrl) : text,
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
