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
  preempted?: boolean;
  utility: number;
  controller: AbortController;
  done: Promise<FetchResult | null>; // never rejects
}

interface SearchRec {
  id: string;
  ranks: Map<string, number>;
  urls: string[];
  started: Set<number>; // ranks started as prefetches
  queued: Set<number>;
  tried: Set<number>; // ranks fetched for real (not counted in budget)
}

interface Queued { key: string; url: string; host: string; rank: number; searchId: string; utility: number }

const MAX_SEARCHES = 50;
const MAX_QUERY = 200;
const MAX_LINKS = 5000;
const MAX_LINKS_PER_PAGE = 300;
const MAX_ANCHOR = 120;
const LINK = /\[([^\]\n]{0,300})\]\((https?:\/\/[^)\s]+)\)/g;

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
  private readonly links = new Map<string, { from: string; anchor: string }>();
  private readonly running = new Set<Entry>(); // running speculative fetches
  private readonly queue: Queued[] = [];
  private closed = false;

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

  // Returns predictions most likely first.
  onSearch(msg: SearchMessage, o: { hinted?: boolean } = {}): { searchId: string; predicted: { rank: number; url: string }[] } {
    const searchId = randomUUID();
    const ranks = new Map<string, number>();
    msg.urls.forEach((u, i) => {
      const k = normalizeUrl(u);
      if (k !== null && !ranks.has(k)) ranks.set(k, i + 1);
    });
    this.searches.push({ id: searchId, ranks, urls: msg.urls, started: new Set(), queued: new Set(), tried: new Set() });
    if (this.searches.length > MAX_SEARCHES) {
      const old = this.searches.shift()!;
      for (const r of old.ranks.values()) this.opened.delete(`${old.id}\u0000${r}`);
    }

    const hosts = msg.urls.map(hostOf);
    this.predictor.recordSearch(hosts);
    const preds = this.predictor.predict(msg.urls);
    // Logged in likelihood order; utility only orders the queue.
    const likely = [...preds].sort((a, b) => b.confidence - a.confidence || a.rank - b.rank);
    this.emit({
      type: 'search', searchId, predicted: likely.map(p => p.rank), hosts,
      query: (msg.query ?? '').slice(0, MAX_QUERY), ...(msg.titles ? { titles: msg.titles.slice(0, msg.urls.length) } : {}),
      ...(o.hinted && likely.length ? { hinted: true } : {}),
    });

    // prefetch off (A/B baseline): predictions are logged, nothing is fetched.
    const fetchable = this.cfg.prefetch ? preds : [];
    for (const p of fetchable) {
      const key = normalizeUrl(p.url);
      if (key === null) continue;
      const existing = this.entries.get(key);
      if (existing && (!existing.result || this.fresh(existing))) continue;
      if (existing) this.evict(existing);
      this.enqueue({ key, url: p.url, host: hostOf(p.url), rank: p.rank, searchId, utility: p.utility });
    }
    this.pump();
    return { searchId, predicted: likely.map(p => ({ rank: p.rank, url: p.url })) };
  }

  private searchRec(id: string): SearchRec | undefined {
    return this.searches.find(s => s.id === id);
  }

  private enqueue(q: Queued): void {
    if (this.queue.some(x => x.key === q.key)) return;
    this.searchRec(q.searchId)?.queued.add(q.rank);
    this.queue.push(q);
  }

  // Starts the best eligible queued prefetches while slots are free.
  private pump(): void {
    if (this.closed) return;
    while (this.running.size < this.cfg.maxConcurrent) {
      let best = -1;
      for (let i = 0; i < this.queue.length; i++) {
        const q = this.queue[i];
        if (this.hostRunning(q.host) >= this.cfg.perHostConcurrent) continue;
        if (best < 0 || q.utility > this.queue[best].utility) best = i;
      }
      if (best < 0) return;
      const [q] = this.queue.splice(best, 1);
      this.searchRec(q.searchId)?.queued.delete(q.rank);
      const existing = this.entries.get(q.key);
      if (existing) {
        if (!existing.result || this.fresh(existing)) continue;
        this.evict(existing);
      }
      this.startPrefetch(q);
    }
  }

  private hostRunning(host: string): number {
    let n = 0;
    for (const e of this.running) if (e.host === host) n++;
    return n;
  }

  private startPrefetch(q: Queued): void {
    const entry: Entry = {
      key: q.key, url: q.url, host: q.host, rank: q.rank, searchId: q.searchId, speculative: true, startedAt: this.now(),
      claimed: false, preemptible: true, utility: q.utility, controller: new AbortController(), done: Promise.resolve(null),
    };
    this.entries.set(q.key, entry);
    this.running.add(entry);
    this.searchRec(q.searchId)?.started.add(q.rank);
    this.emit({ type: 'prefetch_start', searchId: q.searchId, url: q.url, host: q.host, rank: q.rank });
    entry.done = this.run(entry, true);
  }

  // After a failure, admit the next unstarted rank of the search, ignoring tau.
  private fallback(searchId: string | undefined, failedRank: number): void {
    const rec = searchId === undefined ? undefined : this.searchRec(searchId);
    if (!rec || !this.cfg.prefetch) return;
    rec.tried.add(failedRank);
    if (rec.started.size + rec.queued.size >= this.cfg.perSearchBudget) return;
    for (let rank = 1; rank <= rec.urls.length; rank++) {
      if (rec.started.has(rank) || rec.queued.has(rank) || rec.tried.has(rank)) continue;
      const url = rec.urls[rank - 1];
      const key = normalizeUrl(url);
      if (key === null || this.entries.has(key)) continue;
      const host = hostOf(url);
      const utility = this.predictor.confidence(rank, host) * this.predictor.expectedFetchMs(host);
      this.enqueue({ key, url, host, rank, searchId: rec.id, utility });
      return;
    }
  }

  // At the cap, abort the lowest-utility preemptible prefetch.
  private preemptOne(): void {
    if (this.running.size < this.cfg.maxConcurrent) return;
    let victim: Entry | undefined;
    for (const e of this.running) {
      if (e.preemptible && (!victim || e.utility < victim.utility)) victim = e;
    }
    if (!victim) return;
    victim.preempted = true;
    this.running.delete(victim);
    this.drop(victim);
    victim.controller.abort();
    this.emit({ type: 'preempt', searchId: victim.searchId, url: victim.url, rank: victim.rank });
  }

  // Runs one fetch; stores the result if usable. Resolves null on failure.
  private async run(entry: Entry, speculative: boolean): Promise<FetchResult | null> {
    let failed = false;
    try {
      const r = await this.fetchFn(entry.url, { speculative, signal: entry.controller.signal });
      if (entry.preempted) return null;
      entry.finishedAt = this.now();
      entry.lastResult = r;
      try { this.predictor.recordFetchTime(entry.host, r.ms); } catch { /* ignore */ }
      if (speculative) {
        this.emit({ type: 'prefetch_done', searchId: entry.searchId, url: entry.url, host: entry.host, rank: entry.rank, ms: r.ms, bytes: r.bytes, status: r.status });
      }
      failed = r.status >= 400;
      if (!cacheable(r)) {
        this.drop(entry);
        return null;
      }
      entry.result = r;
      const alias = normalizeUrl(r.finalUrl);
      if (alias !== null && alias !== entry.key && !this.entries.has(alias)) this.entries.set(alias, entry);
      return r;
    } catch (err) {
      if (entry.preempted) return null;
      failed = true;
      entry.error = err;
      if (speculative) {
        this.emit({ type: 'prefetch_done', searchId: entry.searchId, url: entry.url, host: entry.host, rank: entry.rank, ms: this.now() - entry.startedAt });
      }
      this.drop(entry);
      return null;
    } finally {
      if (!entry.preempted) {
        this.running.delete(entry);
        if (failed && entry.rank !== null) this.fallback(entry.searchId, entry.rank);
        this.pump();
      }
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
        this.claim(entry);
        const result = entry.result;
        return this.finish('hit', { result, kind: 'hit', savedMs: result.ms, rank }, searchId, url, host);
      }

      if (entry && !entry.result) {
        // In flight (prefetch or another real fetch): join it.
        this.claim(entry);
        entry.preemptible = false;
        const savedMs = this.now() - entry.startedAt;
        const result = await entry.done;
        if (result) return this.finish('join', { result, kind: 'join', savedMs, rank }, searchId, url, host);
        if (!entry.speculative) {
          // Failed real fetch: share its outcome.
          if (entry.error !== undefined) throw entry.error;
          return this.finish('join', { result: entry.lastResult!, kind: 'join', savedMs, rank }, searchId, url, host);
        }
        continue; // failed prefetch: fall through to a real fetch
      }

      if (entry) this.evict(entry); // stale
      this.preemptOne();

      // Miss: register a real fetch before awaiting so others join it.
      const real: Entry = {
        key, url, host, rank, searchId, speculative: false, startedAt: this.now(),
        claimed: true, preemptible: false, utility: 0, controller: new AbortController(), done: Promise.resolve(null),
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
    const url = this.searchRec(searchId)?.urls[rank - 1];
    this.predictor.recordOpen(rank, url === undefined ? undefined : hostOf(url));
  }

  // First use of a prefetch is logged once (for precision).
  private claim(e: Entry): void {
    if (e.speculative && !e.claimed) {
      this.emit({ type: 'claim', searchId: e.searchId, url: e.url, host: e.host, rank: e.rank });
    }
    e.claimed = true;
  }

  // Removes an entry; logs discard if a prefetch was never claimed.
  private evict(e: Entry): void {
    this.drop(e);
    if (e.speculative && !e.claimed && e.result) {
      this.emit({ type: 'discard', searchId: e.searchId, url: e.url, host: e.host, rank: e.rank, bytes: e.result.bytes });
    }
  }

  private finish(type: 'hit' | 'join' | 'miss', o: Outcome, searchId: string | undefined, url: string, host: string): Outcome {
    const key = normalizeUrl(url) ?? url;
    // Not from a search: was it linked from a page Claude read earlier?
    const via = o.rank === null ? this.links.get(key) : undefined;
    this.emit({
      type, searchId, url: key, host, rank: o.rank, ms: o.result.ms, savedMs: o.savedMs,
      ...(via ? { linkedFrom: via.from, anchor: via.anchor } : {}),
    });
    this.rememberLinks(key, o.result.markdown);
    return o;
  }

  // Links on pages Claude read, oldest dropped first.
  private rememberLinks(from: string, markdown: string | undefined): void {
    if (!markdown) return;
    let n = 0;
    for (const m of markdown.matchAll(LINK)) {
      if (++n > MAX_LINKS_PER_PAGE) break;
      const to = normalizeUrl(m[2]);
      if (to === null || to === from || this.links.has(to)) continue;
      this.links.set(to, { from, anchor: m[1].replace(/\s+/g, ' ').trim().slice(0, MAX_ANCHOR) });
      if (this.links.size > MAX_LINKS) this.links.delete(this.links.keys().next().value!);
    }
  }

  peek(url: string): FetchResult | null {
    const key = normalizeUrl(url);
    const e = key === null ? undefined : this.entries.get(key);
    return e && e.result && this.fresh(e) ? e.result : null;
  }

  // Like peek, but counts as Claude reading the page (no later discard).
  peekForClaude(url: string): FetchResult | null {
    const key = normalizeUrl(url);
    const e = key === null ? undefined : this.entries.get(key);
    if (!key || !e || !e.result || !this.fresh(e)) return null;
    this.claim(e);
    const attr = this.attribute(key);
    this.recordOpen(attr?.searchId ?? e.searchId, attr?.rank ?? e.rank);
    return e.result;
  }

  // On shutdown: log unclaimed prefetches as discards, abort the rest.
  close(): void {
    this.closed = true;
    this.queue.length = 0;
    for (const e of new Set(this.entries.values())) {
      this.evict(e);
      if (!e.result && e.speculative) {
        e.preempted = true; // silent abort
        this.running.delete(e);
        e.controller.abort();
      }
    }
  }

  sweep(): void {
    const stale = new Set<Entry>();
    for (const e of this.entries.values()) if (e.result && !this.fresh(e)) stale.add(e);
    for (const e of stale) this.evict(e);
  }
}
