# hunch

Speculative web fetch for Claude Code. When Claude runs a web search, hunch guesses which result pages Claude will open next, fetches them in the background, and serves them instantly through its own `web_fetch` tool. No API key, no extra cost: searches still use Claude Code's built-in WebSearch.

```
without hunch
  WebSearch ──► Claude reads results ──► web_fetch(url) ····· wait ····· page ──► answer

with hunch
  WebSearch ──► Claude reads results ──► web_fetch(url) ─► page (instant) ──► answer
       │              (thinking)               ▲
       └─► hook ─► prefetch likely results ────┘  served from cache, or joins the in-flight fetch
```

On 12 research tasks × 3 runs in real Claude Code sessions, using the same `web_fetch` tool with prefetching on vs. off, mean fetch latency fell from **675 ms** to **374 ms** (1.8×, the same reduction PASTE reports), and time spent waiting on pages fell by **1.0 s per task** (95% CI 0.6–1.4 s). End-to-end task time did not change measurably: page waits are a small part of a task, and model time dominates ([benchmarks](docs/benchmark.md)).

Inspired by *PASTE: Pattern-Aware Speculative Tool Execution* ([arXiv:2603.18897](https://arxiv.org/abs/2603.18897)). hunch re-implements the idea for web research and does not copy the paper's text or code.

## How it predicts

hunch counts which search results Claude actually opens and learns from that.

- **Rank rate**, the chance that Claude opens the result at rank *i*:
  `rate(i) = (opens at rank i + 1) / (searches + 2)`.
  If Claude opened rank 1 in 30 of 50 searches, `rate(1) = 31 / 52 ≈ 0.6`. The +1 and +2 keep early estimates away from 0 and 1 (it starts at 0.5).
- **Site lift**, whether Claude opens a site more or less often than its rank alone predicts:
  `lift(site) = (opens(site) + 5) / (expected(site) + 5)`, where `expected` adds up the rank rate each time the site appears in results. The +5 keeps the lift near 1 until there is enough evidence.
  A site shown 10 times at rank 3 (rate 0.2) is expected 2 opens. If Claude opened it 6 times, the lift is `11 / 7 ≈ 1.57`. A site shown 10 times at rank 1 (rate 0.6) but never opened gets `5 / 11 ≈ 0.45`.
- **Confidence** `= min(1, rate × lift)`. Results at 0.15 or above are prefetched, up to 5 per search. For the first 20 searches, ranks 1–2 are prefetched at 0.3.

In the examples above, the rank-3 docs site scores `0.2 × 1.57 ≈ 0.31` and is prefetched; the skipped rank-1 site drops to `0.6 × 0.45 ≈ 0.27`. Details are in [How it works](docs/how-it-works.md#prediction).

## Install

Requires Node >= 20.3.

```
/plugin marketplace add gatherheart/hunch
/plugin install hunch@hunch
```

## Use

hunch is opt-in per project. Until you enable it, nothing is prefetched and no `web_fetch` tool exists.

| Command | Effect |
|---|---|
| `/hunch:enable` | Turns hunch on for this project; the built-in `WebFetch` is denied so `web_fetch` is used |
| `/hunch:disable` | Turns it off and removes only the deny rule hunch added |
| `/hunch:stats` | Hit rate, seconds saved, prefetch precision and waste, per-rank confidence |
| `/hunch:replay` | Compares prediction models on your recorded searches |

Restart Claude Code after enable or disable. A live dashboard runs at <http://127.0.0.1:7337/> while hunch is enabled.

## Docs

- [How it works](docs/how-it-works.md): hook, scheduler, prediction model, mapping to PASTE, known limits
- [Configuration](docs/configuration.md): opt-in, tuning keys, state directory, CLI
- [Security and privacy](docs/security.md)
- [Benchmarks](docs/benchmark.md): results and how to reproduce them
