import type { HunchConfig } from './config.js';
import type { HunchEvent } from './events.js';
import { Predictor } from './predictor.js';

export interface StatsSummary {
  searches: number; fetches: number; hits: number; joins: number; misses: number;
  hitRate: number; joinRate: number; missRate: number; savedMs: number; wasted: number; wastedBytes: number;
  claims: number; precision: number | null;
  hinted: number; // searches where Claude was told what is prefetched
  offSearch: number; linked: number; // reads not from a search; of those, linked from a page read earlier
  top1HitRate: number | null; top3Recall: number | null;
}

export function computeStats(events: HunchEvent[], session?: string): StatsSummary {
  const list = session === undefined ? events : events.filter(e => e.session === session);
  let searches = 0, hits = 0, joins = 0, misses = 0, savedMs = 0, wasted = 0, wastedBytes = 0, claims = 0, hinted = 0, offSearch = 0, linked = 0;
  const predicted = new Map<string, number[]>();
  const opened = new Map<string, Set<number>>();

  for (const e of list) {
    if (e.type === 'search') {
      searches++;
      if (e.hinted) hinted++;
      if (e.searchId && Array.isArray(e.predicted)) predicted.set(e.searchId, e.predicted);
    } else if (e.type === 'claim') {
      claims++;
    } else if (e.type === 'discard') {
      wasted++; wastedBytes += e.bytes ?? 0;
    } else if (e.type === 'hit' || e.type === 'join' || e.type === 'miss') {
      if (e.type === 'hit') hits++; else if (e.type === 'join') joins++; else misses++;
      savedMs += e.savedMs ?? 0;
      if (e.rank === null || e.rank === undefined) { offSearch++; if (e.linkedFrom) linked++; }
      if (e.searchId && typeof e.rank === 'number') {
        const s = opened.get(e.searchId) ?? new Set<number>();
        s.add(e.rank);
        opened.set(e.searchId, s);
      }
    }
  }

  // Top-1: per search with opens. Top-3: per opened rank.
  let withOpens = 0, top1 = 0, ranks = 0, inTop3 = 0;
  for (const [id, set] of opened) {
    const pred = predicted.get(id);
    if (!pred) continue;
    withOpens++;
    if (pred.length > 0 && set.has(pred[0])) top1++;
    const top3 = pred.slice(0, 3);
    for (const r of set) { ranks++; if (top3.includes(r)) inTop3++; }
  }

  const fetches = hits + joins + misses;
  const rate = (n: number) => (fetches ? n / fetches : 0);
  return {
    searches, fetches, hits, joins, misses,
    hitRate: rate(hits), joinRate: rate(joins), missRate: rate(misses),
    savedMs, wasted, wastedBytes,
    // Used prefetches / settled prefetches (live cache entries excluded).
    claims, precision: claims + wasted ? claims / (claims + wasted) : null,
    hinted, offSearch, linked,
    top1HitRate: withOpens ? top1 / withOpens : null,
    top3Recall: ranks ? inTop3 / ranks : null,
  };
}

const pct = (v: number | null) => (v === null ? 'n/a' : `${(v * 100).toFixed(0)}%`);

function block(title: string, s: StatsSummary): string[] {
  return [
    `${title}`,
    `  searches: ${s.searches}   fetches: ${s.fetches}`,
    `  hit ${pct(s.hitRate)}   join ${pct(s.joinRate)}   miss ${pct(s.missRate)}`,
    `  time saved: ${(s.savedMs / 1000).toFixed(1)}s`,
    `  prefetch precision: ${pct(s.precision)}   used: ${s.claims}   wasted: ${s.wasted} (${s.wastedBytes} bytes)`,
    `  top-1 hit rate: ${pct(s.top1HitRate)}   top-3 recall: ${pct(s.top3Recall)}`,
    ...(s.hinted ? [`  hint shown in ${s.hinted} of ${s.searches} searches (these opens are steered)`] : []),
    ...(s.offSearch ? [`  reads not from a search: ${s.offSearch}   linked from a page read earlier: ${s.linked}`] : []),
  ];
}

export function formatStats(
  session: StatsSummary | null, all: StatsSummary,
  ranks: { rank: number; confidence: number; admitted: boolean }[],
): string {
  const lines: string[] = [];
  if (session) lines.push(...block('Session', session), '');
  lines.push(...block('All time', all));
  if (ranks.length) {
    lines.push('', 'Rank  Confidence  Prefetched');
    for (const r of ranks) lines.push(`${String(r.rank).padEnd(6)}${r.confidence.toFixed(2).padEnd(12)}${r.admitted ? 'yes' : 'no'}`);
  }
  return lines.join('\n');
}

// Confidence per rank 1-5 and whether it is prefetched.
export function rankTable(events: HunchEvent[], cfg: HunchConfig): { rank: number; confidence: number; admitted: boolean }[] {
  const predictor = Predictor.fromEvents(events, cfg);
  return [1, 2, 3, 4, 5].map(rank => {
    const confidence = predictor.confidence(rank);
    return { rank, confidence, admitted: confidence >= cfg.tau };
  });
}
