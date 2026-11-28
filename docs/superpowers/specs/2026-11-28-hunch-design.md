# hunch — Speculative Web Fetch for Claude Code — Design

- **Date:** 2026-11-28
- **Status:** Draft, pending approval
- **Plugin name:** `hunch`
- **Inspired by:** *PASTE: Pattern-Aware Speculative Tool Execution*, arXiv:2603.18897. The paper is CC BY-NC-ND 4.0. We re-implement the concept and do not copy its text or code. The README credits the paper.

## 1. Intent

`hunch` brings PASTE's core idea to Claude Code for web research. It predicts which pages Claude will open after a search, fetches them in the background while Claude is still thinking, and returns the page instantly when Claude asks for it.

Two goals:

1. **Faster web research** in real Claude Code sessions.
2. **Show the idea to the team.** A live view of hits, misses, and seconds saved, using the paper's canonical *search → fetch* pattern.

The plugin will be **published on GitHub** for anyone to install.

## 2. Goals, non-goals, anti-goals

**Goals**
- MCP tools `web_search` and `web_fetch` that can replace Claude Code's built-in WebSearch/WebFetch, **only when the user opts in**.
- When `web_search` returns, speculatively fetch the top-k result URLs in the background.
- Serve a matching `web_fetch` from the cache. If the fetch is still running, wait for it instead of starting a duplicate.
- Learn from the plugin's own call history (which result ranks Claude actually opens) and adapt k.
- Show stats in a local dashboard and through a slash command.

**Non-goals (v1)**
- Speculating Bash, Gradle, or any other local tool.
- A proxy in front of the Anthropic API, or any use of the user's claude.ai login.
- Jira/Confluence or other MCP wrappers.
- Speculating searches themselves. Queries are free text and rarely match exactly.
- The paper's LLM-side co-scheduler.
- Reproducing the paper's benchmarks.

**Anti-goals (failure even if it "works")**
- Replacing the built-in tools in a project where the user didn't opt in.
- Serving a cached page for a URL other than the one Claude asked for, or one older than the freshness window.
- Speculative fetches to private or internal network addresses. These are a security risk on corporate networks.
- Speculative work slowing down real calls.
- Breaking a session when the plugin is misconfigured. For example, a missing API key must produce a clear error, not a hang.

## 3. Constraints and facts

- Built-in WebSearch runs on Anthropic's servers and cannot be served from a local cache. Built-in WebFetch is local but cannot be intercepted by a plugin. So `hunch` provides its own tools, and opting in denies the built-ins.
- To search before Claude asks, `hunch` must call a search service itself. It uses API keys that each user supplies. It never borrows a claude.ai login.
- Claude Code starts a separate MCP server process for each session, so several sessions can run at once.
- The build must be cross-platform (macOS, Linux, Windows) for GitHub users.
- The npm name `hunch` is taken by an unrelated package. Claude plugins install from GitHub, so this only matters if we also publish to npm. In that case we'd use `claude-hunch`, which is free.

**Assumptions to verify first:**
1. Permission deny rules in project settings (`.claude/settings.local.json`) reliably block built-in `WebSearch`/`WebFetch`.
2. Claude Code picks up tool-list changes from an MCP server (`tools/list_changed`) without a restart. If not, enabling or disabling `hunch` requires a session restart, and the docs must say so.
3. Anthropic's server-side web search tool works with a plain API key. The Anthropic Console organization may need web search enabled by an admin; the setup docs must cover this.

## 4. Approaches considered

| Approach | Summary | Trade-off |
|---|---|---|
| **A. MCP server only (chosen)** | One MCP server owns search, fetch, speculation, cache, learning, and stats. | Easiest to install from GitHub. It sees every search and fetch call itself. No launcher, no proxy, no hooks. |
| B. Proxy + MCP + Bash hook | The earlier design: a proxy watches API traffic, and hooks serve Gradle results. | Dropped. Gradle is out of scope. The proxy mainly existed to borrow the claude.ai login, which isn't acceptable for a public plugin. |
| C. Hooks only | Hooks predict and serve. | Can't serve web results. Built-in WebSearch runs remotely, and hooks can't return a cached fetch. |

## 5. Design

### 5.1 Components

Everything ships in one plugin repo:

| Part | Role |
|---|---|
| **MCP server** (`hunch`, stdio) | Tools `web_search` and `web_fetch`. Holds the speculation scheduler and fetch cache for its session. Writes events to the shared history. |
| **Search providers** | Pluggable interface. Implementations: `anthropic` (default), `brave`, `tavily`. |
| **Shared history** | `~/.hunch/`: event log plus the learned rank statistics used by every session. |
| **Dashboard** | Local web page (localhost only) reading the shared history. |
| **Slash commands** | `/hunch:enable`, `/hunch:disable`, `/hunch:stats`. |
| **Marketplace manifest** | `.claude-plugin/marketplace.json`, so users can add the repo as a marketplace and install from it. |

### 5.2 Opt-in

- By default the MCP server exposes **no tools**, and the built-ins stay in use.
- `/hunch:enable` turns `hunch` on for the current project:
  - writes `{"enabled": true}` to the project's `.hunch.json`;
  - adds deny rules for `WebSearch` and `WebFetch` to `.claude/settings.local.json`.
- The server then exposes its tools (via `tools/list_changed`, or after a restart; see assumption 2).
- `/hunch:disable` reverses both changes, touching only the entries `hunch` added.
- A global opt-in (`~/.hunch/config.json`) exists for users who want it everywhere. It's off by default.

### 5.3 Tools

**`web_search(query, max_results = 8)`**
- Returns a ranked list of `{rank, title, url, snippet?}`.
- The `anthropic` provider also returns a short summary text when available.
- Results are recorded as a *search event* with the ranked URLs.
- Speculation is triggered immediately after the results are returned to Claude.

**`web_fetch(url, offset = 0, max_chars = <default>)`**
- Returns the main page content as Markdown (readability-style extraction, then HTML → Markdown).
- Long pages come back in chunks (`offset` / `max_chars`) with a note on how to get the next chunk. This keeps context use under control, since we return content rather than a model-written summary.
- Each result carries a small trailer line:
  - `[hunch] prefetched — saved 2.4s`, or
  - `[hunch] joined in-flight prefetch — saved 1.1s`.
  This makes hits visible in the demo.

### 5.4 Search providers

| Provider | Credential (env var) | Notes |
|---|---|---|
| `anthropic` (default) | `HUNCH_ANTHROPIC_API_KEY`, falling back to `ANTHROPIC_API_KEY` | Messages API with the server-side web search tool, using a small, cheap model (Haiku class). URLs and titles come from the search result blocks. Each search costs a search fee plus tokens on the user's own key. |
| `brave` | `BRAVE_API_KEY` | Brave Search API. |
| `tavily` | `TAVILY_API_KEY` | Tavily Search API. |

The provider is chosen in config. If no credential is set, `web_search` returns a clear error saying which variable to set.

### 5.5 Speculation (mapping to PASTE)

| PASTE concept | In `hunch` |
|---|---|
| Pattern | `web_search(ok) → web_fetch(result_index(i))` for the top-k ranks |
| Fallback pattern | `web_fetch(error)` on rank i → prefetch the next not-yet-fetched rank |
| Admission | Read-only tool; public http(s) URL; within budget |
| Promotion | Claude's `web_fetch` joins an in-flight prefetch |
| Discard | Unused prefetches expire and are dropped |
| Confidence | Learned per-rank open probability (§5.6) |

**Rules**
- **Trigger:** right after `web_search` returns. This is the start of Claude's next thinking turn: act while thinking.
- **Candidates:** ranks 1..k from that search, skipping URLs already cached or in flight.
- **Admission:**
  - http/https only;
  - the host resolves to a public address (no loopback, private, link-local, or metadata ranges), checked after DNS resolution and after every redirect;
  - size cap (default 2 MB) and timeout (default 15 s);
  - concurrency cap (default 4 per session) and per-host cap (default 2).
- **Priority:** real `web_fetch` calls always go first. If the concurrency cap is reached, a real call preempts the lowest-ranked prefetch.
- **Cache:** per session, in memory. Entries are keyed by normalized URL and also stored under the final URL after redirects. Freshness window defaults to 10 minutes.
- **URL normalization:**
  - lowercase scheme and host;
  - drop the fragment and the default port;
  - remove `utm_*` and similar tracking parameters;
  - sort the remaining query parameters;
  - treat a trailing `/` on the path as equivalent.
- **Real (non-speculative) fetches** to private addresses are allowed, the same as with the built-in tool. Only *speculative* fetches are restricted.

### 5.6 Learning k

- Every `web_fetch` is matched to the most recent search in the same session that listed its URL, and the event records which rank was opened.
- Per-rank open probability: `p(rank) = (opens(rank) + 1) / (searches + 2)`.
- **Adaptive k** = the smallest k whose ranks cover at least 80% of historical opens, bounded to 1..5.
  - Defaults to k = 3 until 20 searches have been recorded.
  - Ranks with `p < 0.1` are skipped once enough data exists.
- Stretch goal (not required for v1): per-domain open rates. Domains Claude rarely opens get lower priority.

### 5.7 Stats and dashboard

- **Events** (JSONL in `~/.hunch/events.jsonl`, rotated): `search`, `prefetch_start`, `prefetch_done`, `hit`, `join`, `miss`, `discard`, `preempt`. Each carries session ID, timing, rank, and bytes.
- **Seconds saved:** for a hit, the prefetch's fetch time; for a join, how long the prefetch had already been running.
- **Waste:** prefetched pages that were never opened (count and bytes). Shown next to savings, so the demo is honest about the cost.
- **`/hunch:stats`** prints, for the current session and all time:
  - hit rate, join rate, miss rate;
  - seconds saved;
  - waste;
  - the per-rank open probabilities and current k.
- **Dashboard:** a localhost page that reads the event log and shows the same numbers, live counters, and a per-search timeline (search returned → prefetches → Claude's fetch). Several sessions may run at once: the first process to bind the port serves it, and the rest only write events.

### 5.8 Config

`~/.hunch/config.json` (global), merged with `<project>/.hunch.json` (project). Covers:
- enabled;
- provider;
- k bounds and coverage target;
- caps, timeouts, and freshness window;
- dashboard port.

### 5.9 Technology (builder's defaults, stated as calls)

- TypeScript on Node 20+.
- The official MCP TypeScript SDK.
- A readability-style extractor plus an HTML → Markdown converter.
- No native dependencies, for easy cross-platform installation.

## 6. Success criteria

- **Correctness:** a served page always comes from fetching the same normalized URL within the freshness window. Tests cover normalization, redirects, expiry, and joining in-flight fetches.
- **Speed:** in research sessions, the dashboard shows a meaningful share of fetches served as hits or joins, with seconds saved.
- **Demo:** a live session where search → fetch shows near-instant fetches with `[hunch]` trailers, and the dashboard updates.
- **Safety:** no speculative fetch ever reaches a private address (tested, including via redirect). Opt-in is respected per project. A missing key gives a clear error.
- **Install:** a fresh user on macOS, Linux, or Windows can install from the GitHub marketplace, set one env var, run `/hunch:enable`, and use it.

## 7. Left to the builder

- Exact defaults for caps, timeouts, chunk size, and port.
- Extraction and conversion libraries.
- Event schema details and log rotation.
- Dashboard visual design.
- Test strategy, within §6.

## 8. Open items for the user (before publishing, not before building)

- Open-source license for the repo.
- GitHub owner/repo name.
