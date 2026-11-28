import type { HunchConfig } from './config.js';
import type { HunchEvent } from './events.js';

type PredCfg = Pick<HunchConfig, 'tau' | 'perSearchBudget' | 'coldStartConfidence' | 'coldStartRanks' | 'coldStartSearches'>;

export interface Prediction { rank: number; url: string; confidence: number; utility: number }

const DEFAULT_FETCH_MS = 1500;

function hostOf(url: string): string | null {
  try { return new URL(url).hostname; } catch { return null; }
}

export class Predictor {
  private searches = 0;
  private opens = new Map<number, number>();
  private hostTimes = new Map<string, { sum: number; n: number }>();
  private totalSum = 0;
  private totalN = 0;

  constructor(private readonly cfg: PredCfg) {}

  static fromEvents(events: HunchEvent[], cfg: PredCfg): Predictor {
    const p = new Predictor(cfg);
    const seen = new Set<string>();
    for (const e of events) {
      if (e.type === 'search') p.recordSearch();
      else if (e.type === 'hit' || e.type === 'join' || e.type === 'miss') {
        if (typeof e.rank === 'number') {
          const key = `${e.searchId ?? ''}\u0000${e.rank}`;
          if (!seen.has(key)) { seen.add(key); p.recordOpen(e.rank); }
        }
      }
      if ((e.type === 'prefetch_done' || e.type === 'miss') && e.host && typeof e.ms === 'number') {
        p.recordFetchTime(e.host, e.ms);
      }
    }
    return p;
  }

  recordSearch(): void { this.searches++; }

  recordOpen(rank: number): void { this.opens.set(rank, (this.opens.get(rank) ?? 0) + 1); }

  recordFetchTime(host: string, ms: number): void {
    const h = this.hostTimes.get(host) ?? { sum: 0, n: 0 };
    h.sum += ms; h.n++;
    this.hostTimes.set(host, h);
    this.totalSum += ms; this.totalN++;
  }

  confidence(rank: number): number {
    if (this.searches < this.cfg.coldStartSearches) {
      return rank <= this.cfg.coldStartRanks ? this.cfg.coldStartConfidence : 0;
    }
    return ((this.opens.get(rank) ?? 0) + 1) / (this.searches + 2);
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
      const confidence = this.confidence(rank);
      if (confidence < this.cfg.tau) return;
      out.push({ rank, url, confidence, utility: confidence * this.expectedFetchMs(host) });
    });
    out.sort((a, b) => b.utility - a.utility || a.rank - b.rank);
    return out.slice(0, this.cfg.perSearchBudget);
  }
}
