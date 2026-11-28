# hunch

Speculative web fetch for Claude Code. When Claude runs a web search, hunch guesses which result pages Claude will open next, fetches them in the background, and serves them instantly through its own `web_fetch` tool. No API key, no extra cost: searches still use Claude Code's built-in WebSearch.

## What it does

```
without hunch
  WebSearch ──► Claude reads results ──► web_fetch(url) ····· wait ····· page ──► answer

with hunch
  WebSearch ──► Claude reads results ──► web_fetch(url) ─► page (instant) ──► answer
       │              (thinking)               ▲
       └─► hook ─► prefetch ranks 1..k ────────┘  served from cache, or joins the in-flight fetch
```

A `PostToolUse` hook on WebSearch sends the ranked result URLs to the session's MCP server. The server prefetches the ranks that look likely to be opened, then answers Claude's `web_fetch` from the cache (only on an exact normalized-URL match, within 10 minutes). Each result ends with a trailer such as `[hunch] prefetched — saved 2.4s` or `[hunch] joined in-flight prefetch — saved 1.1s`.

hunch learns from its own history: it counts which result ranks Claude actually opens and adapts how many pages it prefetches.

## Credit: PASTE

hunch is inspired by *PASTE: Pattern-Aware Speculative Tool Execution* ([arXiv:2603.18897](https://arxiv.org/abs/2603.18897), CC BY-NC-ND 4.0). It re-implements the idea for web research and does not copy the paper's text or code.

| PASTE concept | In hunch |
|---|---|
| Pattern | `WebSearch(ok) → web_fetch(result_index(i))` for each rank `i` that passes admission |
| Fallback pattern | `web_fetch(error)` on rank i → prefetch the next not-yet-fetched rank |
| Admission | Read-only tool; public http(s) URL; within budget |
| Promotion | Claude's `web_fetch` joins an in-flight prefetch |
| Discard | Unused prefetches expire and are dropped |
| Confidence | Empirical per-rank open frequency, `(opens + 1) / (searches + 2)` |

Defaults: admit a rank at confidence >= 0.15, at most 5 prefetches per search, ranks 1-2 at 0.3 until 20 searches are recorded.

After that, each rank's open rate is adjusted per site: sites Claude tends to open get a higher confidence, and sites it skips get a lower one.

## Requirements

Node >= 20.3 (needed for `AbortSignal.any`).

## Install

```
/plugin marketplace add gatherheart/hunch
/plugin install hunch@hunch
```

## Use

hunch is opt-in per project. Nothing is prefetched, and no `web_fetch` tool exists, until you enable it.

| Command | Effect |
|---|---|
| `/hunch:enable` | Registers the project in `~/.hunch/projects.json` and adds a deny rule for the built-in `WebFetch` to `.claude/settings.local.json` (recorded in the project's `.hunch.json`) |
| `/hunch:disable` | Unregisters the project and removes only the deny rule hunch added |
| `/hunch:stats` | Hit, join and miss rates, seconds saved, prefetch precision and waste, top-1 / top-3 numbers, per-rank confidence |
| `/hunch:replay` | Replays your recorded searches through several model variants and compares precision, recall and top-1 |

Restart Claude Code after enable or disable.

The opt-in lives in your home directory, not in the project: a `.hunch.json` can be committed or come with a clone, so `enabled` in a project `.hunch.json` is ignored. The project file only holds tuning keys (for example `tau`) and the deny-rule bookkeeping. To enable hunch everywhere, put `{"enabled": true}` in `~/.hunch/config.json`. Config values with the wrong type (for example `"enabled": "false"`) or numbers that aren't positive are ignored, and the default applies.

Dashboard (live counters and recent events): <http://127.0.0.1:7337/>. It runs only while hunch is enabled. The first session to bind the port serves it.

State lives in `~/.hunch` (override with `HUNCH_HOME`; keep it short, since socket paths are limited to about 100 bytes). The CLI also works directly: `node dist/cli.js <enable|disable|stats|replay|dashboard> --project <dir>`.

## Benchmarks

| Command | What it measures | Cost |
|---|---|---|
| `npm run bench` | Mechanism: hook cost, server startup and memory, prefetched vs. on-demand fetch time on real pages | Free, about 1 minute |
| `/hunch:replay` (or `node dist/cli.js replay`) | Model quality on your own event log: precision, recall, top-1 for each variant | Free, instant |
| `npm run bench:ab -- --limit 20` | Real Claude Code sessions with hunch on vs. off (`bench/prompts.json`): task time, fetch latency, plus stats and replay for the "on" arm | Spends API tokens (about $0.10 per run with Sonnet) |

Results from 2026-11-29 are in [docs/benchmark.md](docs/benchmark.md).

Replay is a fair comparison because Claude never sees prefetching: which results it opens does not depend on the model. In the A/B test, the "off" arm uses the built-in WebFetch, which also summarizes pages with a small model, so task time differs for that reason too, not only fetch speed.

## Security and privacy

- Speculative fetches go to public addresses only, checked on every redirect and at connect time.
- Claude's own `web_fetch` calls may reach private addresses when Claude asks for such a URL directly. If the first hop is public, every redirect must also stay public.
- Claude Code permissions apply per tool, not per domain: allowing `web_fetch` allows it for any URL.
- No cookies, Authorization or Referer are sent. The User-Agent is fixed. URLs with credentials are rejected for prefetches and stripped otherwise.
- Nothing fetched is executed or written to disk. Scripts are stripped, non-text content is refused, and responses are capped at 2 MB.
- Prefetches reveal your IP address and search topic to result sites Claude may never open.
- The dashboard only answers localhost Host headers.

## Known limits

- The built-in WebSearch result format is undocumented and may change. If parsing fails, hunch just doesn't prefetch; `web_fetch` still works.
- PDFs are unsupported.
- Restart Claude Code after enable or disable (live tool-list refresh is unverified).
- `disable` removes the `WebFetch` deny rule hunch added, even if you later add the same rule yourself.
