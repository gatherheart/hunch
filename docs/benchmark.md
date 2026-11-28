# hunch benchmarks

Measured on 2026-11-29: Apple M3 Pro (11 cores), macOS, Node 22.16.0, Claude Code 2.1.332, Sonnet. All fetches went to real public sites, so network numbers vary by location and time.

## Summary

- A page Claude opens after a search comes from the prefetch cache in **4 ms** median, vs. **361 ms** fetched on demand.
- In real Claude Code sessions, `web_fetch` latency dropped from **674 ms** to **48 ms** median, and tasks finished in **13.1 s** vs. **18.6 s** median. Most of the task-time gap comes from the built-in WebFetch's page summarization, not prefetching. Prefetching itself saved about **0.4 s per task**.
- Prediction: Claude opened a ready page **64%** of the time. **35%** of prefetches were used (the rest is bandwidth waste).
- Overhead: about **27 ms** per WebSearch for the hook, and about **100 MB** idle memory for the server. Memory levels off after use and does not leak.

## 1. Mechanism (`npm run bench`)

The script simulates searches against the built plugin, waits 3 s (Claude's think time), and then opens ranks 1–3. It then fetches the same pages again with no search, as a baseline. The baseline runs last, when CDNs are warm, so its times are on the fast side.

| Measure | Result |
|---|---|
| Prefetched opens | 15/15 hits; p50 **4 ms**, p90 6 ms, total 71 ms |
| Same pages on demand | p50 **361 ms**, p90 879 ms, total 5,835 ms |
| Opened 200 ms after the search (prefetch in flight) | 616 vs. 628 ms, 155 vs. 816 ms, 1 vs. 499 ms |
| Hook, per WebSearch | p50 27 ms (same in enabled and non-enabled projects; mostly Node startup) |
| Server ready (tool listed) | 121 ms enabled, 107 ms not enabled |
| Server memory | 99 MB idle, 208 MB after 15 prefetches, 269 MB after 33 fetches |

**Memory:** a separate run fetched 18 pages three times in-process. After forced GC the JS heap stayed at 47 → 48 → 48 MB, and RSS plateaued at about 267 MB (the allocator keeps freed pages). Cached pages expire after 10 minutes.

**Conversion cost** (HTML → Markdown, main thread):

| Page | Size | Time |
|---|---|---|
| nodejs.org `fs` API | 1,081 KB | 736 ms |
| Wikipedia "Rust" | 1,054 KB | 299 ms |
| Typical docs pages | 50–350 KB | 13–142 ms |
| Synthetic, 45k tags (under the 50k bound) | 0.5 MB | 1,242 ms |
| Synthetic, 180k tags (plain-text fallback) | 1.9 MB | 70 ms |

In v1, conversion blocked the server while it ran. It now runs in worker threads:

| Cache hits served while nodejs.org `fs` docs convert | v1 (main thread) | worker threads |
|---|---|---|
| Max latency | 645 ms | **5 ms** |
| p50 / p90 | 1 / 2 ms | 2 / 3 ms |

A worker's first conversion includes about 170 ms of startup (tsx in tests; less from `dist/`).

## 2. Real Claude Code sessions (`npm run bench:ab`)

The test used 20 short research questions ([bench/prompts.json](../bench/prompts.json)), each run once with hunch enabled and once with it not enabled. The arm order alternates between prompts. Each prompt asks Claude to search, read at least one page, and cite it. Runs used `claude -p` with `--setting-sources project,local`, so user plugins and settings were not loaded.

| | hunch on | hunch off (built-in WebFetch) |
|---|---|---|
| Runs / errors | 20 / 0 | 20 / 0 |
| Task time, median | **13.1 s** | 18.6 s |
| Task time, mean | 13.1 s | 19.7 s |
| Fetch latency, median | **48 ms** | 674 ms |
| Fetch latency, p90 | 481 ms | 3,755 ms |
| Fetches per task | 1.1 | 1.2 |
| Cost | $1.98 | $1.76 |

**Reading these numbers:**
- The built-in WebFetch summarizes each page with a small model, and hunch returns the page as Markdown. Most of the 5.5 s task-time gap comes from that difference. Prefetching saved 8.0 s across the 20 tasks, about 0.4 s per task.
- Returning whole pages puts more tokens in context. That is why the "on" arm cost 12% more.
- One run per prompt is a small sample. Repeat with `--repeats` for tighter numbers.

**Prediction (hunch-on arm):**

| Metric | Result | PASTE paper |
|---|---|---|
| Hit rate (opened page was ready) | 64% | — |
| Top-1 hit rate | 50% | up to 27.8% |
| Top-3 recall | 67% | up to 43.9% |
| Prefetch precision (used / settled) | 35% (14 used, 26 wasted, 3.9 MB) | not reported |

The workloads differ: these are short fact-finding questions, where Claude often opens the first result, so the comparison with the paper is loose.

## 3. Model comparison (`/hunch:replay`)

Replay runs the recorded searches and opens through each model variant. Claude never sees prefetching, so its opens do not depend on the model, and the variants can be compared on the same log.

| Variant | Prefetches | Used | Precision | Recall | Top-1 |
|---|---|---|---|---|---|
| v1: rank only, cold start ranks 1–3 | 59 | 16 | 27% | 76% | 50% |
| **current: cold start ranks 1–2, host lift** | 40 | 14 | **35%** | 67% | 50% |
| current, τ = 0.1 / 0.2 / 0.3 | 41 / 40 / 39 | 14 | 34–36% | 67% | 50% |

With only 20 searches, every search fell in the cold-start window. So the difference comes from prefetching two ranks instead of three, and the host lift has not taken effect yet. Tuning τ and the host lift needs more real searches.

## Reproduce

```bash
npm ci && npm run build
npm run bench                              # mechanism, about 1 minute
node bench/ab.mjs --limit 20 --repeats 1   # real sessions; spends API tokens (about $4 here)
node dist/cli.js replay --project .        # model variants on ~/.hunch/events.jsonl
```
