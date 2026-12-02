# hunch benchmarks

Measured on 2026-11-29: Apple M3 Pro (11 cores), macOS, Node 22.16.0, Claude Code 2.1.332, Sonnet. All fetches went to real public sites, so network numbers vary by location and time.

## Summary

- **Answer quality and tokens** (hunch with query excerpts vs. the built-in path, 20 exact-answer questions × 2 runs): both arms answered **40/40** correctly. hunch finished tasks **8.7 s faster** (13.6 s vs. 22.3 s, faster on 19 of 20 questions), used about the same main-model tokens (**+2%**) with **1.2k** more peak context, and cost **4% less**. Before query excerpts, hunch cost 11% more because it returned up to 20k characters per page. See [section 6](#6-answer-quality-and-tokens-vs-the-built-in-path).
- **PASTE-style result** (same `web_fetch` tool, prefetch on vs. off, 12 research tasks × 3 runs): mean fetch latency fell from **675 ms** to **374 ms** (1.8×), and time spent waiting on fetches fell by **1.0 s per task** (95% CI 0.6–1.4 s), faster in 12 of 12 tasks. End-to-end task time did not change measurably (−0.2 s, CI −2.3 to +1.8 s): fetch waits are only about 1–2 s of a 21 s task, and the rest is model time. See [section 5](#5-research-tasks-prefetch-on-vs-off-paste-style).
- A page Claude opens after a search comes from the prefetch cache in **4 ms** median, vs. **361 ms** fetched on demand.
- Against the built-in WebFetch, `web_fetch` latency dropped from **674 ms** to **48 ms** median, and tasks finished in **13.1 s** vs. **18.6 s** median. That comparison also changes the tool (the built-in one summarizes pages with a small model), so it overstates what prefetching does; section 5 isolates it.
- Prediction: on short questions Claude opened a ready page **64%** of the time and **35%** of prefetches were used. On research tasks, which open more pages, the hit rate was **38%** and precision **32%**. The optional search hint raised the hit rate from 63% to **72%** on short questions.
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
- Note (found later, see section 6): in this Claude Code version the main model does not call WebFetch itself; it hands page reads to a web-fetch subagent. The "off" fetch latency above was timed on the subagent's inner WebFetch calls, so it understates the real wait.
- The built-in path summarizes each page with a small model, and hunch returns the page as Markdown. Most of the 5.5 s task-time gap comes from that difference. Prefetching saved 8.0 s across the 20 tasks, about 0.4 s per task.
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

## 4. Search hint (`--arms hint,on`)

Same 20 short questions, once each; hunch enabled in both arms, and the hint arm also tells Claude which results are being prefetched (`"hint": true`).

| | Hint on | Hint off |
|---|---|---|
| Hit rate | **72%** | 63% |
| Prefetch precision | **44%** | 37% |
| Seconds saved (total) | **10.1 s** | 6.5 s |
| Task time, mean | 13.6 s | 13.2 s |
| Top-1 / top-3 | 55% / 74% | 56% / 75% |
| Cost | $2.00 | $1.97 |

Claude picks about the same ranks either way, but more often the prefetched one. The extra 3.6 s saved over 20 tasks (0.2 s per task) is lost in run-to-run noise for task time. Hinted searches steer Claude, so replay leaves them out and the hint stays off by default.

## 5. Research tasks, prefetch on vs. off (PASTE-style)

This follows PASTE's comparison: the same agent and the same tool, with only speculation switched on or off. Both arms use hunch's `web_fetch`. The baseline arm sets `"prefetch": false`, so it logs predictions but fetches nothing ahead. The 12 prompts in [bench/prompts-research.json](../bench/prompts-research.json) each ask Claude to compare at least three sources. Each prompt ran 3 times per arm, with alternating order (72 runs, 0 errors).

Fetch latency comes from hunch's event log (miss: fetch time; join: time left after joining; hit: about 0). Stall time is the union of a task's fetch waits, so parallel fetches are not double-counted. Task time is Claude Code's own `duration_ms`.

| | Prefetch on | Prefetch off |
|---|---|---|
| Fetch latency, mean | **374 ms** | 675 ms |
| Fetch latency, p90 | 1,041 ms | 1,269 ms |
| Stall time per task, mean | **1.2 s** | 2.2 s |
| Task time, mean / median / p90 | 20.9 / 20.3 / 23.6 s | 21.2 / 20.2 / 25.6 s |
| Fetches per task | 3.3 | 3.2 |
| Turns per task | 6.5 | 6.3 |
| Cost | $4.59 | $4.31 |

Paired by prompt (mean of 3 runs each, on − off, 95% CI):

| Metric | Difference | Prompts faster with prefetch |
|---|---|---|
| Stall time | **−1.0 s** (−1.4 to −0.6) | 12 / 12 |
| Task time | −0.2 s (−2.3 to +1.8) | 7 / 12 |

**Reading the results:**
- Prefetching reliably removes fetch wait: 1.8× lower mean fetch latency, which matches the 1.8× tool-latency reduction PASTE reports.
- On these tasks fetch waits are only 5–10% of task time, so the saving does not show in end-to-end time. Model time and its variance dominate. Workloads with more fetches per step or slower sites should benefit more.
- Prediction on research tasks: hit rate 38%, precision 32%, top-1 37%, top-3 recall 32%. Claude opened more results per search, including deeper ranks, so the model admitted ranks 1–4. Unused prefetches cost 21.5 MB over 39 searches (about 550 KB per search).
- Replay on the same log: τ = 0.2 raises precision to 35% but cuts recall from 41% to 35%; τ = 0.3 gives 39% precision at 24% recall. The default τ = 0.15 stays a reasonable trade-off.
- One baseline run finished in 19.8 s by Claude Code's clock, but its process did not exit for 1,072 s, past the harness's 600 s timeout. Wall-clock task time is therefore not used here. The cause is not yet known (see [TODO.md](../TODO.md)).

## 6. Answer quality and tokens vs. the built-in path

**Question:** does hunch keep answer quality, and does it stay near the built-in path's token use, so the only extra cost is prediction?

**How the built-in path reads pages.** In Claude Code 2.1.332 the main model has no WebFetch tool of its own. It starts a `web-fetch` subagent (Haiku) that calls WebFetch, often several times for long pages, and returns a short report. In these runs hunch still denied WebFetch, and the main model called `web_fetch` directly in 40 of 40 runs; the subagent was never used. hunch now steers instead of denying (see the last limit).

**Setup.** The 20 questions in [bench/prompts-exact.json](../bench/prompts-exact.json) each have a known answer (defaults, limits, RFC and version numbers), and half ask for two or three facts. [bench/grade.mjs](../bench/grade.mjs) checks every fact with a regular expression; an answer is correct only if all facts match, and failed runs count as wrong. Each question ran twice per arm (80 runs per batch, 0 errors). Main-model tokens and peak context count only the main conversation; helper tokens are the subagent's and Claude Code's small-model calls.

| | hunch, whole pages | hunch, query excerpts | Built-in path |
|---|---|---|---|
| Fully correct | 40/40 | **40/40** | 40/40 (both batches) |
| Task time, mean / p90 | 14.0 / 18.3 s | **13.6 / 16.2 s** | 21.8–22.3 / 28.8–32.4 s |
| Main-model tokens per run | 119.3k (+16%) | **107.5k (+2%)** | 103.1k / 105.2k |
| Peak context | +3.0k (CI +1.6 to +4.4k) | **+1.2k (CI +0.6 to +1.7k)** | 29.0–29.1k |
| Page text in main context per run | 11.1k chars | **7.0k chars** | 2.3k chars |
| Helper-model tokens per run | 15.6k | 15.3k | 67.7k / 81.3k |
| Cost (Claude Code estimate) | $3.60 vs. $3.25 (**+11%**) | **$3.24 vs. $3.39 (−4%)** | |

Each hunch column is compared with the built-in arm of its own batch. Built-in values are shown as "first batch / second batch".

**Reading the results:**
- **Quality held.** Both arms answered every question correctly in both batches. One question (GOGC) was first scored wrong in all four of its affected runs because the answers said "turns the garbage collector off"; the pattern was widened and the saved answers re-graded.
- **Speed comes mostly from skipping the subagent.** One page read took 0.08 s median (0.43 s mean) with hunch vs. 6.6 s median (7.7 s mean) through the subagent. Per task, page reading took 0.6 s vs. 8.5 s, which matches the 7.8–8.7 s task-time gap. Prefetching itself accounts for about 0.4 s per page.
- **Whole pages cost more.** Returning up to 20k characters per page put about 5× more page text in the main context than the subagent's report. Main-model tokens cost much more than the Haiku tokens hunch saved, so the run cost 11% more despite 36k fewer tokens in total.
- **Query excerpts close most of the gap.** Claude passed a `query` in 56 of 58 page reads. On long pages, `web_fetch` returned an outline and the matching sections (5–6.5k characters on the four long pages checked offline, each still containing the answer, vs. 2 of 4 for the first 20k characters).

**Limits:**
- **Ceiling effect.** Both arms scored 100%, so this test cannot detect small quality drops. Harder questions, with answers deep in long pages or spread across sections, are needed to show where excerpts lose information.
- **Short questions only.** Research tasks that read many pages were not re-run with excerpts. Page text accumulates in the main context, while the subagent keeps only reports, so the context gap may grow with the number of pages.
- **Small sample, one setup.** 2 runs per question, one model (Sonnet), one Claude Code version. The built-in arm differed between batches ($3.25 vs. $3.39), so compare each hunch arm with its own batch. Other versions may route page reads differently.
- **Regex grading.** It checks facts, not overall answer quality (completeness, citations, wording), and can miss correct answers phrased unexpectedly, as with GOGC.
- **Cost is an estimate.** Runs used a Claude subscription; `total_cost_usd` is Claude Code's list-price estimate.
- **The tool choice is steered, not enforced.** With the WebFetch deny used in these runs, picking the subagent made the read fail (Claude Code refuses an agent whose tools are all denied). hunch now drops the deny and steers instead. A follow-up check on the same 20 questions, once each with no deny rule, used `web_fetch` for all 28 page reads and never started the subagent; if Claude does pick it, the read works, only slower.
- **Keyword excerpts can miss.** If a page words the answer differently from the query, the right section may not be returned; Claude then needs the outline and `offset`, which costs another call.

## Reproduce

```bash
npm ci && npm run build
npm run bench                              # mechanism, about 1 minute
node bench/ab.mjs --limit 20 --repeats 1   # real sessions, hunch on vs. off; uses your Claude plan
node bench/ab.mjs --arms hint,on           # search hint on vs. off
node bench/ab.mjs --style research --arms on,base --limit 12 --repeats 3 --budget 1.5 --timeout 600  # PASTE-style
node bench/ab.mjs --style exact --arms on,off --limit 20 --repeats 2   # answer quality and tokens vs. the built-in path
node dist/cli.js replay --project .        # model variants on ~/.hunch/events.jsonl
```
