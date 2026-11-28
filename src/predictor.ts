import type { HunchConfig } from './config.js';
import type { HunchEvent } from './events.js';

type PredCfg = Pick<HunchConfig, 'tau' | 'perSearchBudget' | 'coldStartConfidence' | 'coldStartRanks' | 'coldStartSearches'>;

export interface Prediction { rank: number; url: string; confidence: number; utility: number }

const DEFAULT_FETCH_MS = 1500;
// Prior strength for the host lift (in expected opens).
const HOST_PRIOR = 5;

function hostOf(url: string): string | null {
  try { return new URL(url).hostname; } catch { return null; }
}

// Host key for the open model: lowercase, no leading "www.".
export function siteOf(host: string): string {
  return host.toLowerCase().replace(/^www\./, '');
}

export class Predictor {
  private searches = 0;
  private opens = new Map<number, number>();
  private sites = new Map<string, { expected: number; opens: number }>();
  private hostTimes = new Map<string, { sum: number; n: number }>();
  private totalSum = 0;
  private totalN = 0;

  constructor(private readonly cfg: PredCfg) {}

  static fromEvents(events: HunchEvent[], cfg: PredCfg): Predictor {
    const p = new Predictor(cfg);
    const seen = new Set<string>();
    const hosts = new Map<string, string[]>();
    for (const e of events) {
      if (e.type === 'search') {
        const h = Array.isArray(e.hosts) ? e.hosts : [];
        if (e.searchId) hosts.set(e.searchId, h);
        p.recordSearch(h);
      } else if (e.type === 'hit' || e.type === 'join' || e.type === 'miss') {
        if (typeof e.rank === 'number') {
          const key = `${e.searchId ?? ''}\u0000${e.rank}`;
          if (!seen.has(key)) { seen.add(key); p.recordOpen(e.rank, hosts.get(e.searchId ?? '')?.[e.rank - 1]); }
        }
      }
      if ((e.type === 'prefetch_done' || e.type === 'miss') && e.host && typeof e.ms === 'number') {
        p.recordFetchTime(e.host, e.ms);
      }
    }
    return p;
  }

  // hosts[i] is the host at rank i + 1 ('' if unknown).
  recordSearch(hosts: string[] = []): void {
    hosts.forEach((h, i) => {
      if (!h) return;
      const s = this.site(h);
      s.expected += this.rankRate(i + 1);
    });
    this.searches++;
  }

  recordOpen(rank: number, host?: string): void {
    this.opens.set(rank, (this.opens.get(rank) ?? 0) + 1);
    if (host) this.site(host).opens++;
  }

  private site(host: string): { expected: number; opens: number } {
    const k = siteOf(host);
    let s = this.sites.get(k);
    if (!s) { s = { expected: 0, opens: 0 }; this.sites.set(k, s); }
    return s;
  }

  // Learned open rate of a rank.
  rankRate(rank: number): number {
    return ((this.opens.get(rank) ?? 0) + 1) / (this.searches + 2);
  }

  // Opens vs. expected opens for a host, shrunk toward 1.
  hostLift(host: string): number {
    const s = this.sites.get(siteOf(host));
    if (!s) return 1;
    return (s.opens + HOST_PRIOR) / (s.expected + HOST_PRIOR);
  }

  recordFetchTime(host: string, ms: number): void {
    const h = this.hostTimes.get(host) ?? { sum: 0, n: 0 };
    h.sum += ms; h.n++;
    this.hostTimes.set(host, h);
    this.totalSum += ms; this.totalN++;
  }

  confidence(rank: number, host?: string): number {
    if (this.searches < this.cfg.coldStartSearches) {
      return rank <= this.cfg.coldStartRanks ? this.cfg.coldStartConfidence : 0;
    }
    const lift = host ? this.hostLift(host) : 1;
    return Math.min(1, this.rankRate(rank) * lift);
  }

  // Host mean, then global mean, then default.
  expectedFetchMs(host: string): number {
    const h = this.hostTimes.get(host);
    if (h && h.n > 0) return h.sum / h.n;
    if (this.totalN > 0) return this.totalSum / this.totalN;
    return DEFAULT_FETCH_MS;
  }

  predict(urls: string[]): Prediction[] {
    const out: Prediction[] = [];
    urls.forEach((url, i) => {
      const host = hostOf(url);
      if (host === null) return;
      const rank = i + 1;
      const confidence = this.confidence(rank, host);
      if (confidence < this.cfg.tau) return;
      out.push({ rank, url, confidence, utility: confidence * this.expectedFetchMs(host) });
    });
    out.sort((a, b) => b.utility - a.utility || a.rank - b.rank);
    return out.slice(0, this.cfg.perSearchBudget);
  }
}
