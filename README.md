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
