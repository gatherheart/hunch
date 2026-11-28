import { parentPort } from 'node:worker_threads';
import { htmlToMarkdown } from './extract.js';

// Converts pages off the main thread.
parentPort?.on('message', (m: { id: number; html: string; url: string }) => {
  try {
    parentPort!.postMessage({ id: m.id, markdown: htmlToMarkdown(m.html, m.url) });
  } catch (e) {
    parentPort!.postMessage({ id: m.id, error: e instanceof Error ? e.message : String(e) });
  }
});
parentPort?.postMessage({ ready: true });
