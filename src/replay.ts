import { DEFAULTS, type HunchConfig } from './config.js';
import type { HunchEvent } from './events.js';
import { Predictor } from './predictor.js';

// Replays a real event log through a model variant. Claude never sees prefetching,
// so recorded opens do not depend on the model and variants can be compared fairly.

type PredCfg = Pick<HunchConfig, 'tau' | 'perSearchBudget' | 'coldStartConfidence' | 'coldStartRanks' | 'coldStartSearches'>;

export interface Variant { name: string; cfg: PredCfg; hostLift: boolean }

export interface ReplayResult {
  name: string;
  searches: number; // searches with host lists
  skipped: number; // searches without host lists (older logs)
  hinted: number; // searches skipped because Claude saw a hint
  prefetches: number;
  used: number;
  opens: number; // distinct (search, rank) opens
  precision: number | null;
  recall: number | null;
  top1: number | null; // searches whose most likely prediction was opened
  savedMs: number; // fetch time of predicted opens (upper bound)
}

export function defaultVariants(cfg: PredCfg = DEFAULTS): Variant[] {
  return [
    { name: 'v1: rank only, cold 1-3', cfg: { ...cfg, coldStartRanks: 3 }, hostLift: false },
    { name: 'current', cfg, hostLift: true },
    ...[0.1, 0.2, 0.3].map(tau => ({ name: `current, tau ${tau}`, cfg: { ...cfg, tau }, hostLift: true })),
  ];
}

export function replay(events: HunchEvent[], v: Variant): ReplayResult {
  const p = new Predictor(v.cfg);
  const hosts = new Map<string, string[]>();
  const predicted = new Map<string, number[]>();
  const opened = new Map<string, Set<number>>();
  let skipped = 0, hinted = 0, savedMs = 0;

  for (const e of events) {
    if (e.type === 'search') {
      if (!e.searchId || !Array.isArray(e.hosts)) { skipped++; continue; }
      // Hinted opens depend on the model that made the hint, so they can't judge another.
      if (e.hinted) { hinted++; continue; }
      hosts.set(e.searchId, e.hosts);
      // Same order as the scheduler: count the search, then predict.
      p.recordSearch(v.hostLift ? e.hosts : []);
      const urls = e.hosts.map(h => (h ? `https://${h}/` : ''));
      const preds = p.predict(urls).sort((a, b) => b.confidence - a.confidence || a.rank - b.rank);
      predicted.set(e.searchId, preds.map(x => x.rank));
    } else if (e.type === 'hit' || e.type === 'join' || e.type === 'miss') {
      if (!e.searchId || typeof e.rank !== 'number') continue;
      const h = hosts.get(e.searchId);
      if (!h) continue;
      const set = opened.get(e.searchId) ?? new Set<number>();
      if (set.has(e.rank)) continue;
      set.add(e.rank);
      opened.set(e.searchId, set);
      if (predicted.get(e.searchId)?.includes(e.rank)) savedMs += e.ms ?? 0;
      p.recordOpen(e.rank, v.hostLift ? h[e.rank - 1] : undefined);
    }
  }

  let prefetches = 0, used = 0, opens = 0, withOpens = 0, top1 = 0;
  for (const [id, pred] of predicted) {
    const set = opened.get(id) ?? new Set<number>();
    prefetches += pred.length;
    used += pred.filter(r => set.has(r)).length;
    opens += set.size;
    if (set.size) { withOpens++; if (pred.length && set.has(pred[0])) top1++; }
  }
  return {
    name: v.name, searches: predicted.size, skipped, hinted, prefetches, used, opens,
    precision: prefetches ? used / prefetches : null,
    recall: opens ? used / opens : null,
    top1: withOpens ? top1 / withOpens : null,
    savedMs,
  };
}

const pct = (v: number | null) => (v === null ? 'n/a' : `${(v * 100).toFixed(0)}%`);

export function formatReplay(rs: ReplayResult[]): string {
  const notes = (r: ReplayResult) => [
    r.skipped ? `${r.skipped} older searches have no host list` : '',
    r.hinted ? `${r.hinted} hinted searches skipped` : '',
  ].filter(Boolean).join(', ');
  if (!rs.length || rs[0].searches === 0) {
    const n = rs[0] ? notes(rs[0]) : '';
    return `No replayable searches${n ? ` (${n})` : ''}. Use hunch for a while, then retry.`;
  }
  const r0 = rs[0];
  const lines = [
    `${r0.searches} searches, ${r0.opens} opened results${notes(r0) ? `; ${notes(r0)}` : ''}`,
    '',
    'Variant                    Prefetches  Used  Precision  Recall  Top-1  Saved',
  ];
  for (const r of rs) {
    lines.push(`${r.name.padEnd(27)}${String(r.prefetches).padEnd(12)}${String(r.used).padEnd(6)}${pct(r.precision).padEnd(11)}${pct(r.recall).padEnd(8)}${pct(r.top1).padEnd(7)}${(r.savedMs / 1000).toFixed(1)}s`);
  }
  return lines.join('\n');
}
