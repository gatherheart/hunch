import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { hunchHome } from './config.js';

export type EventType = 'search' | 'prefetch_start' | 'prefetch_done' | 'hit' | 'join' | 'miss' | 'discard' | 'preempt' | 'claim';

export interface HunchEvent {
  t: number; type: EventType; session: string; searchId?: string; url?: string;
  host?: string; rank?: number | null; ms?: number; bytes?: number; savedMs?: number; status?: number; predicted?: number[];
  hosts?: string[]; hinted?: boolean;
  // Search text and result titles; for reads not from a search, the earlier page that linked here.
  query?: string; titles?: string[]; linkedFrom?: string; anchor?: string;
}

export class EventLog {
  private readonly path: string;
  private readonly rotated: string;

  constructor(path?: string, private readonly maxBytes = 10 * 1024 * 1024) {
    this.path = path ?? join(hunchHome(), 'events.jsonl');
    this.rotated = join(dirname(this.path), 'events.1.jsonl');
  }

  append(e: HunchEvent): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    // Rotate when the file is full; replaces any older rotated file.
    try {
      if (statSync(this.path).size >= this.maxBytes) renameSync(this.path, this.rotated);
    } catch { /* no file yet */ }
    appendFileSync(this.path, JSON.stringify(e) + '\n');
  }

  // Rotated file first, then current. Bad lines are skipped.
  readAll(): HunchEvent[] {
    const out: HunchEvent[] = [];
    for (const f of [this.rotated, this.path]) {
      if (!existsSync(f)) continue;
      let text: string;
      try { text = readFileSync(f, 'utf8'); } catch { continue; }
      for (const line of text.split('\n')) {
        if (!line) continue;
        try {
          const v = JSON.parse(line);
          if (v && typeof v === 'object') out.push(v as HunchEvent);
        } catch { /* skip */ }
      }
    }
    return out;
  }
}
