# hunch — Speculative Web Fetch for Claude Code — Design

- **Date:** 2026-11-28
- **Status:** Draft, pending approval
- **Plugin name:** `hunch`
- **Inspired by:** *PASTE: Pattern-Aware Speculative Tool Execution*, arXiv:2603.18897. The paper is CC BY-NC-ND 4.0. We re-implement the concept and do not copy its text or code. The README credits the paper.

## 1. Intent

`hunch` brings PASTE's core idea to Claude Code for web research. When Claude runs a web search, `hunch` predicts which result pages Claude will open next. It fetches them in the background while Claude is still thinking, and returns the page instantly when Claude asks for it.

Two goals:

1. **Faster web research** in real Claude Code sessions.
2. **Show the idea to the team.** A live view of hits, misses, and seconds saved, using the paper's canonical *search → fetch* pattern.

The plugin will be **published on GitHub** for anyone to install. It needs **no API key and adds no cost**: searches still go through Claude Code's built-in WebSearch.

## 2. Goals, non-goals, anti-goals

**Goals**
- An MCP tool `web_fetch` that replaces Claude Code's built-in WebFetch, **only when the user opts in**.
- An after-tool hook on the built-in **WebSearch**. It reads the ranked result URLs and starts background fetches of the top-k.
- Serve a matching `web_fetch` from the cache. If the fetch is still running, wait for it instead of starting a duplicate.
- Learn from the plugin's own history (which result ranks Claude actually opens) and adapt k.
- Show stats in a local dashboard and through a slash command.

**Non-goals (v1)**
- Running our own searches, search providers, or API keys. These could come back later as an option.
- Replacing the built-in WebSearch.
- Speculating Bash, Gradle, or any other local tool.
- A proxy in front of the Anthropic API, or any use of the user's login credentials.
- Jira/Confluence or other MCP wrappers.
- The paper's LLM-side co-scheduler.
- Reproducing the paper's benchmarks.

**Anti-goals (failure even if it "works")**
- Replacing the built-in WebFetch, or prefetching anything, in a project where the user didn't opt in.
- Serving a cached page for a URL other than the one Claude asked for, or one older than the freshness window.
- Speculative fetches to private or internal network addresses. These are a security risk on corporate networks.
- Speculative work slowing down real calls.
- The hook slowing down or breaking a session. It must return fast and fail silently.

## 3. Constraints and facts

- The built-in WebSearch runs on Anthropic's servers. Its result reaches Claude Code in a structured form, as seen in a real transcript:
  ```json
  {"query": "…", "results": [{"tool_use_id": "srvtoolu_…", "content": [{"title": "…", "url": "https://…"}, …]}]}
  ```
  `results` may also contain plain text entries, which are ignored.
- A plugin cannot intercept the built-in WebFetch, so `hunch` provides its own `web_fetch`, and opting in denies the built-in one.
- Claude Code starts a separate MCP server process for each session, and several sessions can run at once. Hooks run as short-lived processes that receive the session ID.
- The build must be cross-platform (macOS, Linux, Windows) for GitHub users.
- The npm name `hunch` is taken by an unrelated package. This only matters if we also publish to npm; in that case we'd use `claude-hunch`, which is free.

**Assumptions to verify first:**
1. The after-tool hook (`PostToolUse`) for `WebSearch` receives the result in the structure shown above (as `tool_response`).
2. The MCP server can learn its own session ID, so the hook can reach the right server. For example, Claude Code may pass `CLAUDE_CODE_SESSION_ID` in the server's environment. If it can't, the fallback is a cache shared across sessions and keyed by URL (§5.4).
3. Permission deny rules in project settings (`.claude/settings.local.json`) reliably block the built-in `WebFetch`.
4. Claude Code picks up tool-list changes from an MCP server (`tools/list_changed`) without a restart. If not, enabling or disabling `hunch` requires a session restart, and the docs must say so.

**Risk:** the built-in WebSearch result format is not a documented contract and may change in a future Claude Code version. The hook parses it defensively. If parsing fails, `hunch` simply doesn't prefetch, and `web_fetch` still works normally.

## 4. Approaches considered

| Approach | Summary | Trade-off |
|---|---|---|
| **A. MCP `web_fetch` + after-tool hook on built-in WebSearch (chosen)** | Built-in search stays. A hook sees the results and triggers prefetches. `hunch` serves fetches. | No key, no extra cost, search quality unchanged, easy install. Depends on the built-in result format (see Risk). |
| B. MCP server with its own search providers | `hunch` runs searches via an Anthropic, Brave, or Tavily key. | Dropped. Every user needs a key and pays per search, and search quality changes. |
| C. Proxy + MCP + Bash hook | The earliest design, with Gradle speculation. | Dropped. Gradle is out of scope, and the proxy mainly existed to borrow the login, which isn't acceptable for a public plugin. |

## 5. Design

### 5.1 Components

Everything ships in one plugin repo:

| Part | Role |
|---|---|
| **MCP server** (`hunch`, stdio) | Tool `web_fetch`. Holds the speculation scheduler and fetch cache for its session. Listens on a local channel for prefetch requests from the hook. Writes events to the shared history. |
| **WebSearch hook** (`PostToolUse`, matcher `WebSearch`) | Extracts the ranked URLs and sends them to the session's MCP server. |
| **Shared history** | `~/.hunch/`: event log plus the learned rank statistics used by every session. |
| **Dashboard** | Local web page (localhost only) reading the shared history. |
| **Slash commands** | `/hunch:enable`, `/hunch:disable`, `/hunch:stats`. |
| **Marketplace manifest** | `.claude-plugin/marketplace.json`, so users can add the repo as a marketplace and install from it. |

### 5.2 Opt-in

- By default the MCP server exposes **no tools**, and the hook does nothing (the project is not enabled).
- `/hunch:enable` turns `hunch` on for the current project:
  - writes `{"enabled": true}` to the project's `.hunch.json`;
  - adds a deny rule for the built-in `WebFetch` to `.claude/settings.local.json`.
- The server then exposes `web_fetch` (via `tools/list_changed`, or after a restart; see assumption 4).
- `/hunch:disable` reverses both changes, touching only the entries `hunch` added.
- A global opt-in (`~/.hunch/config.json`) exists for users who want it everywhere. It's off by default.

### 5.3 The `web_fetch` tool

**`web_fetch(url, offset = 0, max_chars = <default>)`**
- Returns the main page content as Markdown (readability-style extraction, then HTML → Markdown).
- Long pages come back in chunks (`offset` / `max_chars`) with a note on how to get the next chunk. This keeps context use under control, since we return content rather than the model-written summary the built-in WebFetch gives.
- Each result carries a small trailer line:
  - `[hunch] prefetched — saved 2.4s`, or
  - `[hunch] joined in-flight prefetch — saved 1.1s`.
  This makes hits visible in the demo.
- Accepts an optional `prompt` argument for compatibility with how Claude calls the built-in WebFetch. In v1 it is ignored; the full content is returned.

### 5.4 Hook → server channel

1. The hook receives `session_id`, `cwd`, and `tool_response`.
2. If the project is not enabled, it exits immediately.
3. It flattens the `content` arrays in `results`, in order, into a ranked URL list (rank = position) and de-duplicates it.
4. It sends `{session_id, query, ranked_urls}` to the session's MCP server over a local channel: a Unix socket at `~/.hunch/run/<session_id>.sock`, or a named pipe on Windows.
5. The hook has a short timeout (~300 ms), prints nothing, and always exits 0. On any failure it gives up silently.

**Fallback if the server can't learn its session ID (assumption 2):** the hook spawns a detached prefetch worker that writes into a cache shared across sessions in `~/.hunch/cache/`, keyed by normalized URL, with lock files marking in-flight fetches. `web_fetch` checks that cache. The rest of the design is unchanged.

### 5.5 Speculation (mapping to PASTE)

| PASTE concept | In `hunch` |
|---|---|
| Pattern | `WebSearch(ok) → web_fetch(result_index(i))` for the top-k ranks |
| Fallback pattern | `web_fetch(error)` on rank i → prefetch the next not-yet-fetched rank |
| Admission | Read-only tool; public http(s) URL; within budget |
| Promotion | Claude's `web_fetch` joins an in-flight prefetch |
| Discard | Unused prefetches expire and are dropped |
| Confidence | Learned per-rank open probability (§5.6) |

**Rules**
- **Trigger:** right after the built-in WebSearch returns, via the hook. This is the start of Claude's next thinking turn: act while thinking.
- **Candidates:** ranks 1..k from that search, skipping URLs already cached or in flight.
- **Admission:**
  - http/https only;
  - the host resolves to a public address (no loopback, private, link-local, or metadata ranges), checked after DNS resolution and after every redirect;
  - size cap (default 2 MB) and timeout (default 15 s);
  - concurrency cap (default 4 per session) and per-host cap (default 2).
- **Priority:** real `web_fetch` calls always go first. If the concurrency cap is reached, a real call preempts the lowest-ranked prefetch.
- **Cache:** per session, in memory (or the shared disk cache in the fallback). Entries are keyed by normalized URL and also stored under the final URL after redirects. Freshness window defaults to 10 minutes.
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
- k bounds and coverage target;
- caps, timeouts, and freshness window;
- dashboard port.

### 5.9 Technology (builder's defaults, stated as calls)

- TypeScript on Node 20+, for both the MCP server and the hook.
- The official MCP TypeScript SDK.
- A readability-style extractor plus an HTML → Markdown converter.
- No native dependencies, for easy cross-platform installation.

## 6. Success criteria

- **Correctness:** a served page always comes from fetching the same normalized URL within the freshness window. Tests cover normalization, redirects, expiry, and joining in-flight fetches.
- **Speed:** in research sessions, the dashboard shows a meaningful share of fetches served as hits or joins, with seconds saved.
- **Demo:** a live session where search → fetch shows near-instant fetches with `[hunch]` trailers, and the dashboard updates.
- **Safety:**
  - no speculative fetch ever reaches a private address (tested, including via redirect);
  - opt-in is respected per project;
  - a malformed or unexpected WebSearch result never breaks the session.
- **Install:** a fresh user on macOS, Linux, or Windows can install from the GitHub marketplace, run `/hunch:enable`, and use it. No key or env var is needed.

## 7. Left to the builder

- Exact defaults for caps, timeouts, chunk size, and port.
- Extraction and conversion libraries.
- Local channel implementation details, event schema, and log rotation.
- Dashboard visual design.
- Test strategy, within §6.

## 8. Open items for the user (before publishing, not before building)

- Open-source license for the repo.
- GitHub owner/repo name.
