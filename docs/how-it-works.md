# How hunch works

## Flow

1. Claude runs the built-in WebSearch.
2. A `PostToolUse` hook on WebSearch reads the ranked result URLs and sends them to the session's MCP server over a local socket.
3. The server predicts which ranks Claude is likely to open and prefetches them in the background, converting each page to Markdown.
4. When Claude calls `web_fetch`, the server answers from the cache. It only uses an exact normalized-URL match from the last 10 minutes. If the prefetch is still running, the call joins it. Otherwise it fetches the page normally.

Each result ends with a trailer such as `[hunch] prefetched — saved 2.4s` or `[hunch] joined in-flight prefetch — saved 1.1s`.

## Scheduler

- **Hit / join / miss:** the page is served from the cache, the call waits on a prefetch that is still running, or the page is fetched normally.
- **Priority:** Claude's own fetches always go first and can preempt prefetches.
- **Limits:** 4 concurrent fetches per session and 2 per host. Responses are capped at 2 MB with a 15 s timeout.
- **Freshness:** cached pages expire after 10 minutes. Unused ones are logged as waste when they expire or when the session ends.
- **Redirects:** a redirected page is cached under its final URL too.
- **Conversion:** HTML → Markdown runs in a pool of 2 worker threads, so the server keeps answering while a large page converts. A page that takes over 5 s is cut off and returned as plain text, and the worker is replaced. If workers can't start, conversion runs on the main thread.

## Tool choice

hunch steers Claude toward `web_fetch` and blocks nothing. Without hunch, Claude Code reads pages by starting a `web-fetch` subagent, which stays available as a slower fallback. Three things point Claude to `web_fetch`:

- the tool description says to call it directly instead of starting a web-fetch agent;
- the MCP server's instructions say the same;
- after each WebSearch, the hook adds one line: `[hunch] To read any of these results, call web_fetch directly; it is faster than a web-fetch agent.`

The tool is marked `anthropic/alwaysLoad`, so Claude Code loads it up front instead of behind tool search, and Claude needs no `ToolSearch` call before the first read. In 20 short questions with no deny rule, all 28 page reads used `web_fetch`, and the subagent was never started.

Earlier versions denied the built-in `WebFetch` instead. That made the subagent fail outright when Claude picked it (Claude Code reports it as unavailable when all its tools are denied), so a wrong choice cost the whole read.

## What `web_fetch` returns

The built-in path hands page reads to a web-fetch subagent, so only a short report reaches Claude's context. hunch's `web_fetch` returns page text directly, so it keeps the result small another way:

- With a `query` (or the built-in tool's `prompt` argument), a page longer than `excerptChars` (6,000) returns an outline of its headings with character offsets, plus the sections that best match the query (BM25 keyword scoring; heading words count more, link lists such as tables of contents count less). Long sections are split into parts of about 3,000 characters.
- Claude can read any part with `offset`, which returns `max_chars` (20,000) from that point, as before.
- Without a query, or when nothing matches, it returns the first 20,000 characters, as before.

Picking sections takes a few milliseconds, uses no model, and does not change the text, so numbers and quotes stay exact.

## Prediction

Each search result rank `i` is a pattern, `WebSearch(ok) → web_fetch(result_index(i))`, with its own confidence learned from history.

- **Rank rate:** `rate(i) = (opens(i) + 1) / (searches + 2)`, the smoothed share of searches in which Claude opened rank `i`.
- **Host lift:** `lift(h) = (opens(h) + 5) / (expected(h) + 5)`. `expected(h)` adds `rate(i)` each time host `h` appears at rank `i`. Sites Claude favors get a lift above 1, and sites it skips get one below 1. The prior of 5 keeps rarely seen hosts near 1.
- **Confidence:** `min(1, rate(i) × lift(host))`.
- **Admission:** a rank is prefetched when its confidence is at least τ (0.15), up to 5 per search. Admitted ranks are queued by `confidence × expected fetch time`.
- **Cold start:** for the first 20 searches, ranks 1–2 are prefetched at confidence 0.3, without host lift.
- **Fallback:** if a fetch of rank `i` fails, the next unfetched rank is admitted regardless of τ.

The host lift is hunch's own extension. PASTE's patterns have no per-argument factor.

## Hint

With `"hint": true`, the hook adds one line to Claude's context after each search, naming the results being prefetched:

```
[hunch] Search results #1 (nodejs.org/api/fs.html) and #2 (developer.mozilla.org/...) are being prefetched; web_fetch on them returns faster.
```

The server replies to the hook with its predictions, and the hook returns them as `additionalContext`. The line is built from parsed URLs (host and path, at most 60 characters each), so it can't carry other text from the search results.

The hint can raise the hit rate, because Claude may prefer prefetched pages. That also changes what Claude opens, so:
- it is off by default;
- hinted searches are marked in the event log and counted in `/hunch:stats`;
- `/hunch:replay` leaves hinted searches out, because their opens were steered by the model that made the hint;
- the live model still learns from hinted searches, so it can reinforce its own guesses. Compare with `node bench/ab.mjs --hint`.

## Mapping to PASTE

| PASTE concept | In hunch |
|---|---|
| Pattern | `WebSearch(ok) → web_fetch(result_index(i))` for each admitted rank |
| Fallback pattern | `web_fetch(error)` on rank `i` → prefetch the next unfetched rank |
| Admission | Read-only tool, public http(s) URL, within budget |
| Promotion | Claude's `web_fetch` joins an in-flight prefetch |
| Discard | Unused prefetches expire and are dropped |
| Confidence | Empirical per-rank open frequency, adjusted per host |

## Metrics

| Metric | Meaning |
|---|---|
| Hit / join / miss rate | Share of `web_fetch` calls served from the cache, joined in flight, or fetched normally |
| Seconds saved | For a hit, the prefetch's fetch time. For a join, how long the prefetch had already run. |
| Prefetch precision | `used / (used + wasted)`: share of finished prefetches Claude actually opened |
| Top-1 hit rate | Share of searches where the most likely predicted rank was opened |
| Top-3 recall | Share of opened ranks that were among the top 3 predictions |
| Reads not from a search | `web_fetch` calls for URLs that were not in a recent search; "linked" counts those found as links on a page Claude read earlier in the session |

Events are logged to `~/.hunch/events.jsonl` (rotated at 10 MB). Search events also keep the query and result titles, and reads from a link keep the linking page and link text (`linkedFrom`, `anchor`). These fields are recorded for future models, such as scoring results by content or prefetching linked pages; the current model does not use them.

## Known limits

- The built-in WebSearch result format is undocumented and may change. If parsing fails, hunch just doesn't prefetch; `web_fetch` still works.
- PDFs are unsupported.
- Query excerpts pick sections by keywords. If a page words the answer differently from the query, the right section may be missed; Claude can still read any part with the outline offsets.
- Tool choice is steered, not enforced. If Claude starts the web-fetch subagent anyway, the read still works but is slower and gets no prefetch.
- Page text goes into the main conversation; the built-in subagent returns only a short report. Excerpts keep this small, but sessions that read many pages still accumulate more context than the built-in path.
- The new log fields (queries, result titles, linking pages) are not used by the prediction model yet.
- Restart Claude Code after enable or disable (live tool-list refresh is unverified).
- `enable` and `disable` remove the `WebFetch` deny rule an older hunch added, even if you later added the same rule yourself.
- After WebSearch, Claude Code may still call `ToolSearch` once to load WebSearch itself; that is outside hunch.
