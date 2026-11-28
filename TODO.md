# TODO

## Performance

- [x] **Move HTML → Markdown conversion off the main thread.** A pool of 2
  worker threads with a 5 s per-page limit (plain-text fallback). Cache hits
  during a heavy conversion: max 645 ms → 5 ms.

## Prediction model

- [ ] **Cut unopened prefetches further (bandwidth waste).**
  Done: cold start seeds ranks 1–2 (was 1–3), and a per-site lift
  (`P(open | rank, host)` backed off to the rank rate) applies after cold start.
  Still open: any rank with `confidence ≥ τ` (τ = 0.15) is admitted, so a rank
  opened 15% of the time is still prefetched. Candidates, to tune with the
  replay tool once real data exists:
  - Admit by expected net benefit (`p · savedMs` vs. `(1 − p) · cost`), not a
    fixed τ.
  - Staged prefetch: fetch the most likely result at once, and the rest only
    after Claude opens a result from the same search.
  - Decay old observations so the model follows changing habits.

## Accuracy metrics

- [x] **Order `predicted` by confidence, not utility.** `search` events store
  ranks sorted by `confidence × expected fetch time`, so "top-1" is the slowest
  host among admitted ranks, not the most likely one. In cold start every rank has
  confidence 0.3, so top-1 is just the slowest host. `top1HitRate` and
  `top3Recall` are therefore not accuracy measures. Store confidence order
  (keep utility only for scheduling).
- [x] **Log discards on shutdown.** Unclaimed prefetches are logged as `discard`
  only when evicted (10-min freshness). Entries still cached when the session
  ends are never logged, so waste is under-counted. Evict and log all
  entries in `shutdown`.
- [x] **Report precision.** `prefetch precision = claims / (claims + discards)`
  in `/hunch:stats` and the dashboard. This is the direct
  measure of bandwidth waste.
- [ ] **Measure on real usage.** Tools exist now (`npm run bench`,
  `/hunch:replay`, `npm run bench:ab`); what's missing is enough real searches
  to tune τ and the model ideas above with replay.
