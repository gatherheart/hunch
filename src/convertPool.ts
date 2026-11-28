import { Worker } from 'node:worker_threads';
import { htmlToMarkdown, plainText } from './extract.js';

export type ConvertFn = (html: string, url: string, signal?: AbortSignal) => Promise<string>;

export interface ConvertPool { convert: ConvertFn; close(): Promise<void> }

export interface PoolOptions {
  size?: number;
  timeoutMs?: number; // per page, then plain-text fallback
  workerUrl?: URL;
  execArgv?: string[];
}

interface Job {
  id: number; html: string; url: string;
  resolve: (md: string) => void; reject: (e: unknown) => void;
  signal?: AbortSignal; onAbort?: () => void;
}

interface Slot { worker: Worker | null; ready: boolean; job: Job | null; timer?: NodeJS.Timeout }

export const inlineConvert: ConvertFn = async (html, url) => htmlToMarkdown(html, url);

const LIMITS = { maxOldGenerationSizeMb: 256 };

function defaultWorkerUrl(): URL {
  const ts = import.meta.url.endsWith('.ts');
  return new URL(ts ? './convertWorker.ts' : './convertWorker.js', import.meta.url);
}

// A .ts worker (source runs, tests) is loaded through tsx.
function startWorker(url: URL, execArgv: string[]): Worker {
  if (url.pathname.endsWith('.ts')) {
    const boot = `import('tsx/esm/api').then(m => { m.register(); return import(${JSON.stringify(url.href)}); })`;
    return new Worker(boot, { eval: true, resourceLimits: LIMITS });
  }
  return new Worker(url, { execArgv, resourceLimits: LIMITS });
}

export function createConvertPool(o: PoolOptions = {}): ConvertPool {
  const size = o.size ?? 2;
  const timeoutMs = o.timeoutMs ?? 5000;
  const workerUrl = o.workerUrl ?? defaultWorkerUrl();
  const execArgv = o.execArgv ?? [];
  const slots: Slot[] = Array.from({ length: size }, () => ({ worker: null, ready: false, job: null }));
  const queue: Job[] = [];
  let nextId = 0;
  let broken = false; // workers can't start: convert inline
  let closed = false;

  const settle = (slot: Slot, fn: (j: Job) => void) => {
    const job = slot.job;
    if (!job) return;
    clearTimeout(slot.timer);
    slot.job = null;
    fn(job);
    pump();
  };

  const kill = (slot: Slot) => {
    const w = slot.worker;
    slot.worker = null;
    slot.ready = false;
    if (w) { w.removeAllListeners(); w.on('error', () => {}); void w.terminate(); }
  };

  const spawn = (slot: Slot): Worker | null => {
    let w: Worker;
    try {
      w = startWorker(workerUrl, execArgv);
    } catch {
      broken = true;
      return null;
    }
    w.unref();
    w.on('message', (m: { ready?: boolean; id?: number; markdown?: string; error?: string }) => {
      if (m.ready) { slot.ready = true; if (slot.job) arm(slot); return; }
      if (!slot.job || m.id !== slot.job.id) return;
      const job = slot.job;
      settle(slot, j => j.resolve(m.markdown ?? plainText(job.html)));
    });
    const failed = () => {
      const neverStarted = !slot.ready;
      kill(slot);
      if (neverStarted) broken = true;
      // Crash on this page: inline if workers never start, else plain text.
      settle(slot, j => j.resolve(neverStarted ? htmlToMarkdown(j.html, j.url) : plainText(j.html)));
    };
    w.on('error', failed);
    w.on('exit', failed);
    slot.worker = w;
    return w;
  };

  // Too slow: stop the worker and use the bounded extractor. Startup time is not counted.
  const arm = (slot: Slot) => {
    clearTimeout(slot.timer);
    slot.timer = setTimeout(() => { kill(slot); settle(slot, j => j.resolve(plainText(j.html))); }, timeoutMs);
  };

  const pump = () => {
    for (const slot of slots) {
      if (slot.job || !queue.length) continue;
      const job = queue.shift()!;
      if (job.signal && job.onAbort) job.signal.removeEventListener('abort', job.onAbort);
      if (broken || closed) { job.resolve(htmlToMarkdown(job.html, job.url)); continue; }
      const w = slot.worker ?? spawn(slot);
      if (!w) { job.resolve(htmlToMarkdown(job.html, job.url)); continue; }
      slot.job = job;
      if (slot.ready) arm(slot);
      w.postMessage({ id: job.id, html: job.html, url: job.url });
    }
  };

  return {
    convert(html, url, signal) {
      if (broken || closed) return inlineConvert(html, url);
      return new Promise<string>((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason);
        const job: Job = { id: nextId++, html, url, resolve, reject, signal };
        // Drop jobs still queued when their fetch is aborted.
        if (signal) {
          job.onAbort = () => {
            const i = queue.indexOf(job);
            if (i >= 0) { queue.splice(i, 1); reject(signal.reason); }
          };
          signal.addEventListener('abort', job.onAbort, { once: true });
        }
        queue.push(job);
        pump();
      });
    },
    async close() {
      closed = true;
      for (const slot of slots) {
        if (slot.job) { clearTimeout(slot.timer); slot.job.resolve(plainText(slot.job.html)); slot.job = null; }
        kill(slot);
      }
      for (const j of queue.splice(0)) j.resolve(plainText(j.html));
    },
  };
}
