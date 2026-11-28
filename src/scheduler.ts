import { randomUUID } from 'node:crypto';
import type { HunchConfig } from './config.js';
import type { EventLog, HunchEvent } from './events.js';
import type { FetchResult } from './fetcher.js';
import type { Predictor } from './predictor.js';
import type { SearchMessage } from './types.js';
import { normalizeUrl } from './url.js';

export type FetchFn = (url: string, o: { speculative: boolean; signal: AbortSignal }) => Promise<FetchResult>;
export interface Outcome { result: FetchResult; kind: 'hit' | 'join' | 'miss'; savedMs: number; rank: number | null }

interface Entry {
  key: string;
  url: string;
  host: string;
  rank: number | null;
  searchId: string | undefined;
  speculative: boolean;
  startedAt: number;
  finishedAt?: number;
  result?: FetchResult;
  error?: unknown;
  lastResult?: FetchResult;
  claimed: boolean;
  preemptible: boolean;
  controller: AbortController;
  done: Promise<FetchResult | null>; // never rejects
}

interface SearchRec { id: string; ranks: Map<string, number> }

const MAX_SEARCHES = 50;

function hostOf(url: string): string {
  try { return new URL(url).hostname; } catch { return ''; }
}

// Failed, 5xx and 429 results are not worth caching.
function cacheable(r: FetchResult): boolean {
  return r.status < 500 && r.status !== 429;
}

export class Scheduler {
  private readonly cfg: HunchConfig;
  private readonly fetchFn: FetchFn;
  private readonly predictor: Predictor;
  private readonly events: EventLog;
  private readonly sessionId: string;
  private readonly now: () => number;
  private readonly entries = new Map<string, Entry>();
  private readonly searches: SearchRec[] = [];
  private readonly opened = new Set<string>();

  constructor(d: { cfg: HunchConfig; fetchFn: FetchFn; predictor: Predictor; events: EventLog; sessionId: string; now?: () => number }) {
    this.cfg = d.cfg;
    this.fetchFn = d.fetchFn;
    this.predictor = d.predictor;
    this.events = d.events;
    this.sessionId = d.sessionId;
    this.now = d.now ?? Date.now;
  }

  // Logging must never break fetching.
  private emit(e: Omit<HunchEvent, 't' | 'session'>): void {
    try { this.events.append({ t: this.now(), session: this.sessionId, ...e }); } catch { /* ignore */ }
  }

  onSearch(msg: SearchMessage): string {
    const searchId = randomUUID();
    const ranks = new Map<string, number>();
    msg.urls.forEach((u, i) => {
      const k = normalizeUrl(u);
      if (k !== null && !ranks.has(k)) ranks.set(k, i + 1);
    });
    this.searches.push({ id: searchId, ranks });
    if (this.searches.length > MAX_SEARCHES) {
      const old = this.searches.shift()!;
      for (const r of old.ranks.values()) this.opened.delete(`${old.id}\u0000${r}`);
    }

    this.predictor.recordSearch();
    const preds = this.predictor.predict(msg.urls);
    this.emit({ type: 'search', searchId, predicted: preds.map(p => p.rank) });

    for (const p of preds) {
      const key = normalizeUrl(p.url);
      if (key === null) continue;
      const existing = this.entries.get(key);
      if (existing && (!existing.result || this.fresh(existing))) continue;
      if (existing) this.evict(existing);
      this.startPrefetch(key, p.url, p.rank, searchId);
    }
    return searchId;
  }

  private startPrefetch(key: string, url: string, rank: number, searchId: string): void {
    const host = hostOf(url);
    const controller = new AbortController();
    const entry: Entry = {
      key, url, host, rank, searchId, speculative: true, startedAt: this.now(),
      claimed: false, preemptible: true, controller, done: Promise.resolve(null),
    };
    this.entries.set(key, entry);
    this.emit({ type: 'prefetch_start', searchId, url, host, rank });
    entry.done = this.run(entry, true);
  }

  // Runs one fetch; stores the result if usable. Resolves null on failure.
  private async run(entry: Entry, speculative: boolean): Promise<FetchResult | null> {
    try {
      const r = await this.fetchFn(entry.url, { speculative, signal: entry.controller.signal });
      entry.finishedAt = this.now();
      entry.lastResult = r;
      try { this.predictor.recordFetchTime(entry.host, r.ms); } catch { /* ignore */ }
      if (speculative) {
        this.emit({ type: 'prefetch_done', searchId: entry.searchId, url: entry.url, host: entry.host, rank: entry.rank, ms: r.ms, bytes: r.bytes, status: r.status });
      }
      if (!cacheable(r)) {
        this.drop(entry);
        return null;
      }
      entry.result = r;
      const alias = normalizeUrl(r.finalUrl);
      if (alias !== null && alias !== entry.key && !this.entries.has(alias)) this.entries.set(alias, entry);
      return r;
    } catch (err) {
      entry.error = err;
      if (speculative) {
        this.emit({ type: 'prefetch_done', searchId: entry.searchId, url: entry.url, host: entry.host, rank: entry.rank, ms: this.now() - entry.startedAt });
      }
      this.drop(entry);
      return null;
    }
  }

  private drop(entry: Entry): void {
    for (const [k, e] of this.entries) if (e === entry) this.entries.delete(k);
  }

  private fresh(e: Entry): boolean {
    return e.result !== undefined && e.finishedAt !== undefined && this.now() - e.finishedAt <= this.cfg.freshnessMs;
  }

  // Most recent search containing the key.
  private attribute(key: string): { searchId: string; rank: number } | null {
    for (let i = this.searches.length - 1; i >= 0; i--) {
      const rank = this.searches[i].ranks.get(key);
      if (rank !== undefined) return { searchId: this.searches[i].id, rank };
    }
    return null;
  }

  async fetchForClaude(url: string): Promise<Outcome> {
    const key = normalizeUrl(url) ?? url;
    const attr = this.attribute(key);
    const host = hostOf(url);
    let rank = attr?.rank ?? null;
    let searchId = attr?.searchId;

    for (;;) {
      const entry = this.entries.get(key);
      if (entry && rank === null) { rank = entry.rank; searchId = entry.searchId; }
      this.recordOpen(searchId, rank);

      if (entry && entry.result && this.fresh(entry)) {
        entry.claimed = true;
        const result = entry.result;
        return this.finish('hit', { result, kind: 'hit', savedMs: result.ms, rank }, searchId, url, host);
      }

      if (entry && !entry.result) {
        // In flight (prefetch or another real fetch): join it.
        entry.claimed = true;
        entry.preemptible = false;
        const savedMs = this.now() - entry.startedAt;
        const result = await entry.done;
        if (result) return this.finish('join', { result, kind: 'join', savedMs, rank }, searchId, url, host);
        continue; // failed: re-read entries, maybe join a newer fetch
      }

      if (entry) this.evict(entry); // stale

      // Miss: register a real fetch before awaiting so others join it.
      const real: Entry = {
        key, url, host, rank, searchId, speculative: false, startedAt: this.now(),
        claimed: true, preemptible: false, controller: new AbortController(), done: Promise.resolve(null),
      };
      this.entries.set(key, real);
      real.done = this.run(real, false);
      const result = await real.done;
      if (result) return this.finish('miss', { result, kind: 'miss', savedMs: 0, rank }, searchId, url, host);
      if (real.error !== undefined) throw real.error;
      // 5xx/429: returned but not cached.
      return this.finish('miss', { result: real.lastResult!, kind: 'miss', savedMs: 0, rank }, searchId, url, host);
    }
  }

  private recordOpen(searchId: string | undefined, rank: number | null): void {
    if (rank === null || searchId === undefined) return;
    const k = `${searchId}\u0000${rank}`;
    if (this.opened.has(k)) return;
    this.opened.add(k);
    this.predictor.recordOpen(rank);
  }

  // Removes an entry; logs discard if a prefetch was never claimed.
  private evict(e: Entry): void {
    this.drop(e);
    if (e.speculative && !e.claimed && e.result) {
      this.emit({ type: 'discard', searchId: e.searchId, url: e.url, host: e.host, rank: e.rank });
    }
  }

  private finish(type: 'hit' | 'join' | 'miss', o: Outcome, searchId: string | undefined, url: string, host: string): Outcome {
    this.emit({ type, searchId, url: normalizeUrl(url) ?? url, host, rank: o.rank, ms: o.result.ms, savedMs: o.savedMs });
    return o;
  }

  peek(url: string): FetchResult | null {
    const key = normalizeUrl(url);
    const e = key === null ? undefined : this.entries.get(key);
    return e && e.result && this.fresh(e) ? e.result : null;
  }

  sweep(): void {
    const stale = new Set<Entry>();
    for (const e of this.entries.values()) if (e.result && !this.fresh(e)) stale.add(e);
    for (const e of stale) this.evict(e);
  }
}
