# Code hunches: design

- Status: draft (2026-12-03)
- Companion: [2026-12-03-code-hunches-scoring.md](2026-12-03-code-hunches-scoring.md) (usefulness measurement and rating calibration). This document refers to its formulas by section number instead of repeating them.
- Code: hunch (`gatherheart/hunch`), branch `feat/code-hunches`, based on `main` at `cff3585` (after PR #4 merged). The bench work (`bench/ab.mjs`, `bench/grade.mjs`, research prompts) is all in that base.

---

## 1. Intent and why

When Claude Code needs information, it delegates to a subagent. That structure is **hierarchical**, and it loses time:
- The main agent has to decide whether to delegate, then write a brief.
- The subagent starts from scratch, with no context.
- The main agent stops and waits meanwhile.
- If the summary that comes back falls short, the main agent delegates again or checks for itself.

Code hunches turn this around: hunch acts as a **peer** of the main agent, not a subordinate. Without being asked, it watches what the main agent says and does, finds and organizes the code context the main agent is likely to need next, and steers the main agent to pull it.

**The target is model time, not wait time.** In the existing benchmark (`docs/benchmark.md` section 5), page waits were 1–2 s of a 21 s task, and most of the rest was model time. If the main agent gets an organized hunch in one call instead of repeating `Grep → Read → Read` over several turns, those turns go away.

The current web prefetch is the first kind of hunch ("Claude will open this page"); code context is the second. Web prefetch is not changed in this scope.

## 2. Goals, non-goals, anti-goals

**Goals**
- Predict whether the main agent is about to look at code, and if so, find and organize the relevant files, symbols, and core logic ahead of time.
- When a hunch is ready, show a one-line notice, and let the main agent pull it with a `hunch` tool.
- Measure whether a hunch was useful from the main agent's rating and later actions, and use that to tune prediction automatically (the scoring document).
- Check the effect with numbers before and after building: transcript replay (offline) and a bench A/B (live).

**Non-goals (out of this scope)**
- Moving web prefetch into the code-hunch structure. It stays as it is.
- A persistent index (SQLite FTS5, tree-sitter) and LSP. The `Retriever` interface only leaves room to add them later.
- Any model use in code hunches (Haiku or other). Everything is deterministic local computation.
- Making decisions for the main agent. hunch only prepares material.

**Anti-goals (failure even if it technically works)**
- Blocking or forcing the main agent's tools. Steering only: blocking was already shown to be fragile.
- Pushing full hunches into the context. Only the one-line notice enters the context.
- Making the main agent's tool calls noticeably slower. The hook runs on every tool call (section 6.1).
- Sending transcripts or code anywhere. Transcripts and code are read locally only.
- Confusing the main agent with wrong hunches. A hunch that isn't pulled must have no effect.

## 3. Constraints

| Constraint | Source |
|---|---|
| Steering only, no blocking | User decision ("only steer not blocking - it is too fragile") |
| One-line notice + content by pull (option B) | User decision |
| Code hunches make no decisions, so it stays light, with no model | User decision |
| First version covers code context only (scope A) | User decision |
| Retrieval by on-demand `rg` search, behind a `Retriever` interface (structure 1) | User decision |
| Prediction accuracy and steering effect measured separately; the main agent's rating is a third signal | User decision |
| Usefulness and rating calibration follow the scoring document. Start values $b = 5$, $H = 200$, $\kappa = 0.5$, $a = 5$, $u_0 = 0.3$, $\tau = 0.15$ | User decision |
| Per-project opt-in as today (`/hunch:enable`); code hunches are turned on by their own setting within that | Existing design |
| Code comments short and simple | User preference |
| Docs in English | User preference |
| The hook never fails (exits quietly on error) | Existing `hook.ts` rule |

## 4. Approaches considered

### 4.1 Delivery

| Option | What | Outcome |
|---|---|---|
| A. Pull only | Give hunches only when called | Feedback gets buried |
| **B. One-line notice + pull** | One line by hook, content by tool | **Chosen.** Same structure as the existing hint. Context cost is capped at one line |
| C. Push everything | Full content in `additionalContext` | Wrong hunches pollute the context |

### 4.2 First-version scope

| Scope | Outcome |
|---|---|
| **A. Code context only** | **Chosen.** Tests most directly whether the main agent's search turns go down |
| B. Code + web together | Would also rework the web side, which already works |
| C. Web only | Wouldn't test the code-hunch idea |

### 4.3 Retrieval structure

| Structure | Outcome |
|---|---|
| **1. On-demand `rg` search** | **Chosen.** Almost no dependencies or upkeep, works for every language. Fastest way to test the new parts (prediction, notice, feedback) |
| 2. Persistent index (FTS5 + tree-sitter) | Add later if replay shows many cases of "right need, wrong section" |
| 3. LSP | Add later to enrich top candidates from 1 or 2 with callers |

## 5. Overall flow

```
 user prompt     ─┐
 main tool calls ─┼─ hooks ──▶ hunch server (existing MCP process, one per session)
 main answers    ─┘ (existing channel)     │
                                          ├─ 1. signal extraction (6.2)
                                          ├─ 2. need: pattern p with u_p ≥ τ (6.3)
                                          ├─ 3. find + organize: Retriever (6.4)
                                          ├─ 4. store hunch, queue notice (6.5)
                                          └─ 5. observe and score (6.7)
 next hook response ◀── one-line notice (6.6)
 main ──▶ hunch(id?, rating?) ──▶ organized hunch (6.5)
```

## 6. Design

### 6.1 Hooks

Added to `hooks/hooks.json`. The existing WebSearch hook stays.

| Hook | Matcher | What it does |
|---|---|---|
| `UserPromptSubmit` | (none) | Sends the prompt to the server. Closes the observation window since the previous user message (6.7) |
| `PostToolUse` | `Read\|Grep\|Glob\|Edit\|MultiEdit\|Write\|Bash` | Sends the tool name, input, a result summary, `transcript_path`, and `agent_id` if present. If a notice is ready, gets it back in the reply and prints it as `additionalContext` |
| `Stop` | (none) | Tells the server the response ended. The server reads the rest of the transcript and uses the answer text for observation |

**Reading the transcript:** on every `PostToolUse`, the server reads `transcript_path` **only from where it last stopped** (it keeps a byte offset). So the text the main agent wrote just before a tool call (an announcement of its next step) is visible at that call. The whole file is never reread, so the cost is the few new KB. The server does this asynchronously, independent of the hook reply.

**Subagent tool calls:** subagents send `PostToolUse` with the same session ID (newer builds also send `agent_id`). Rules:

| | Main agent call | Subagent call |
|---|---|---|
| Triggers patterns | Yes | **No** |
| Receives notices | Yes | **No** (notices go to the main context only) |
| Counts as "used" ($U_i$) | Yes | **Yes.** If the main agent had a subagent find it, it was needed |
| Logged as | `agent: main` | `agent: sub`. Stats show subagent calls after a hunch separately (did the hierarchy shrink?) |

Builds without `agent_id` can't tell subagent calls apart, so all calls count as the main agent's.

- Uses the existing channel (Unix socket keyed by session ID) and `requestChannel`.
- **Latency budget:** the hook runs on every tool call. Added latency per hook: **p50 ≤ 50 ms, p95 ≤ 150 ms**. The wait for the server reply stays short as today (≤ 300 ms; on timeout, exit with no notice).
  - Node startup plus the current `dist/hook.js` measured about 20–30 ms during design review. It should fit the budget; stats keep checking it after launch. If it doesn't fit, narrow the matcher.
- Tool results are not sent in full. Only a summary: file paths, line ranges, Grep pattern, list of matching files.
- If code hunches are off in settings, the hook sends nothing and exits at once.

### 6.2 Signal extraction

Regexes and rules, no model.

| Source | Extracted |
|---|---|
| User prompt | Identifiers (camelCase, snake_case, `a.b` forms, words in backticks), file paths and names, error-message fragments |
| Main agent's answer text (transcript) | Same as above + the target of **next-step announcements** ("Let me look at X", "I'll check X first", and Korean equivalents such as "X를 확인하겠습니다") |
| Main agent's tool calls | Files and line ranges read, Grep patterns, files modified |

- Thinking blocks in the transcript are mostly empty (365 of 402 in one sample session), so they are not used. Intent is read from answer text and tool calls only.
- An extracted identifier becomes a candidate only after one `rg` check confirms it exists in the repo. This keeps ordinary English words out.

### 6.3 Need: patterns

Hunches are grouped into **patterns**. Each pattern $p$ has a usefulness $u_p$ (scoring document, section 5), and only patterns with $u_p \ge \tau$ run.

First-version patterns

| Pattern | Trigger | Prepares |
|---|---|---|
| `prompt-symbol` | The user prompt names an identifier that exists in the repo | That symbol's definition |
| `announce` | The main agent announces its next step and names a target | The target's definition and main uses. **Skips targets the tool call right after the announcement already covers** |
| `read-neighbors` | The main agent reads a file | Definitions of symbols that file imports from local modules and actually uses |
| `grep-defs` | The main agent's Grep matches span several files | Puts the matches that look like definitions (functions, classes, type declarations) first |

- **Timing of `announce`:** the announcement usually arrives in the same message as the tool call that carries it out. When the main agent says "let me look at X" and reads X right away, the hunch is late. The pattern helps when several steps are announced ("first A, then B and C"): **B and C, not yet touched**. Replay will show whether it helps; if accuracy is low, the pattern is dropped.
- Patterns are defined as data, so new ones are easy to add. The list above is a starting point: replay removes useless patterns and suggests new ones.
- A hunch on a target is not repeated within the same user message.
- Sections the main agent has already read are left out. Giving back what it already knows only takes up context.

### 6.4 Find and organize: `Retriever`

```ts
interface Retriever {
  // Definition candidates and uses for a target
  find(target: Target, opts: { root: string; limit: number; signal: AbortSignal }): Promise<Hit[]>;
}
```

First implementation, `RgRetriever`:
- Searches for identifiers with `rg`. If there is no system `rg`, it looks for the one bundled with Claude Code; if neither exists, the feature turns off.
- Finds definitions with per-language regexes (`function X`, `class X`, `def X`, `func X`, `const X =`, `export ... X`, and so on). The first version supports TypeScript/JavaScript, Python, and Go; other languages get uses only.
- Finds the end of a definition by indentation or brace balance, capped at 80 lines.
- Respects `.gitignore` and skips `node_modules`, `dist`, and build output (`rg` defaults).
- Each search has a 500 ms limit. Past that, the hunch is dropped: a late hunch is useless.

**Format** follows the same rule as web_fetch excerpts: an outline plus the relevant sections, with the original text unchanged.

### 6.5 Hunch storage and the `hunch` tool

A hunch looks like this:

```
hunch h12  (pattern: announce, target: fetchForClaude)
items:
  1. src/scheduler.ts:120-180   fetchForClaude definition
  2. src/mcpServer.ts:66-74      caller
  3. src/cache.ts:40-75          peek / get
---
[section 1 text]
[section 2 text]
[section 3 text]
```

- Size cap: 6,000 characters per hunch (same as `excerptChars`). Over the cap, the lowest-scoring items are dropped first.
- Storage: in server memory, per session, the latest 20. After the next user message, older hunches can still be pulled but gets no new notice.
- The item list (files, line ranges, symbols) is logged to the event log because scoring needs it. The section text is not logged.

**`hunch` tool** (MCP, `_meta: { 'anthropic/alwaysLoad': true }`)

| Argument | Meaning |
|---|---|
| `id` (optional) | Hunch to pull. Defaults to the most recently noticed hunch |
| `rating` (optional) | `{ id, score }`: a rating for an earlier hunch, score 0, 1, or 2 |

- The tool description states the rating scale in one line: "0 = not useful, 1 = partly helpful, 2 = used it right away".
- A call with a rating and no pull is accepted, but nothing encourages a separate call just to rate (that adds a turn).
- With nothing to pull, it returns a short "none".

### 6.6 The one-line notice

```
[hunch] h12: fetchForClaude (3 places). Call hunch to read it.
```

- Sent in the **next hook response** after the hunch is ready (PostToolUse or UserPromptSubmit). Preparation is asynchronous, so it is usually not in the hook that triggered it.
- At most one notice line per hook response. If several are waiting, only the one with the highest $u_p$ is sent and the rest are dropped.
- At most 3 notices per user message.
- A notice names only identifiers and file names confirmed in the repo, never other text from the prompt or file contents. This is the same rule as the existing hint.
- The MCP server `instructions` and the `hunch` tool description each get one line: "when you see a [hunch] notice, read it with the hunch tool".

### 6.7 Observation and scoring

Implements section 1 of the scoring document.

- **Window:** from the hunch until the next user message.
- **Match rules:** the section 1.3 table (Read line overlap, symbol in a Grep pattern, Edit/Write on the same file, path or symbol mentioned in the answer).
- **$U_i$ depends on whether the hunch was pulled:** section 1.4.
- When the window closes, $o_i$ is computed and logged as `hunch_outcome`.
- $c(r)$ is kept per model ID, read from the transcript.

**Late ratings:** the main agent rates a hunch in a later `hunch` call, **after** pulling it. That call may come after the window closes (after the next user message), or never. So $o_i$ and the rating are logged separately, and applying them to the statistics waits.

| Case | Handling |
|---|---|
| Hunch not pulled | Final as soon as the window closes. No rating can come, so $y_i = o_i$ |
| Hunch pulled | Stays **awaiting rating** after the window closes. Final when a rating arrives, after 2 more user messages, or at session end |
| Final with a rating | $y_i = (o_i + \kappa\, c(r_i))/(1 + \kappa)$ |
| Final without a rating | $y_i = o_i$ |

Only final hunches enter the decayed totals, so nothing ever has to be taken back out.

**Statistics are recomputed from events.** There is no separate stats file. At startup the server replays the `hunch_*` events in `events.jsonl` to compute $c(r)$ and $u_p$, then updates them in memory while running, the same way `Predictor.fromEvents()` works today.
- Concurrent sessions only append events, so no values are lost to racing writes. Results from other running sessions are picked up at the next server start.
- Scope: $c(r)$ is **global per model** (rating habits belong to the model). $u_p$ is **global** (patterns are defined independently of the repo). Decay age counts global hunch events too.
- Events record the project path, so per-project $u_p$ can be recomputed and compared later if needed.

**Event log** (new types in `~/.hunch/events.jsonl`)

| Type | Fields |
|---|---|
| `hunch_ready` | Hunch ID, pattern, target, item list, preparation time |
| `hunch_notice` | ID of the noticed hunch |
| `hunch_pull` | ID of the pulled hunch |
| `hunch_rating` | Hunch ID, score, model ID |
| `hunch_outcome` | Hunch ID, pulled or not, items used, $o_i$ |

### 6.8 Configuration

Added to `.hunch.json` (project) or `~/.hunch/config.json`.

| Key | Default | Meaning |
|---|---|---|
| `codeHunches` | `false` | Turns code hunches on. Off until its effect is confirmed |
| `codeHunchMaxChars` | 6000 | Size cap per hunch |
| `codeHunchNoticesPerTurn` | 3 | Max notices per user message |
| `codeHunchTau` | 0.15 | Pattern threshold $\tau$ |

The other start values ($b$, $H$, $\kappa$, $a$, $u_0$) are code constants, tuned after replay.

### 6.9 Metrics and `/hunch:stats`

The three metrics from section 6 of the scoring document are added to `/hunch:stats`.

| Metric | Calculation |
|---|---|
| Prediction accuracy | Mean $o_i$ over hunches that were not pulled |
| Steering effect | Share of notices followed by a pull |
| Perceived usefulness | Mean calibrated rating $c(r)$ |

Also shown: a $u_p$ table per pattern, and hook latency (p50, p95).

## 7. Validation plan

### 7.1 Offline: transcript replay (before building the live part)

Replay past sessions from `~/.claude/projects/*/*.jsonl` in order. At each event, compute what hunch would have prepared, compare it with what the main agent later actually read or grepped, and report prediction accuracy. Past sessions had no code hunches, so every hunch scores as "not pulled".

- One command, like `/hunch:replay` (for example `hunch replay-hunches`).
- Output: prediction accuracy, hunch count, and mean hunch size per pattern.
- **Limit:** repos have changed since those sessions. Past predictions are scored against today's code, so results are approximate. The first version accepts that.
- Transcripts are read locally only, and results contain no code text.

**Gate to the next step:** at least one pattern reaches prediction accuracy 0.3. If none does, fix patterns and signal extraction before building the live part.

### 7.2 Live: bench A/B

Extend `bench/ab.mjs` with a set of code-task prompts and compare code hunches on vs. off.

| Metric | Expected |
|---|---|
| Main agent tool calls per task (`Read`, `Grep`, `Glob`) | Down |
| Model turns per task | Down |
| End-to-end task time | Down |
| Input tokens | Not much higher |
| Answer quality (existing `bench/grade.mjs` method) | Same or better |
| Steering effect, main agent ratings | Recorded |

The code-task prompts target the hunch repo itself (for example "How does the excerpt split long sections?", "When a prefetch fails, how is the next rank chosen?"). Answers can be written down in advance, which makes grading easy.

## 8. Risks

| Risk | Mitigation |
|---|---|
| The hook slows every tool call | Latency budget (6.1), p50/p95 in stats, narrow the matcher if over |
| The main agent ignores notices | Measured by the steering-effect metric. Wording is refined by experiment, as with web_fetch steering |
| Hunches waste context | Only the notice is pushed, size cap, already-read sections left out |
| Regex definition detection is wrong | Checked by replay. If often wrong, move to structure 2 (4.3) |
| Transcript format changes | On read failure, only the answer-text signals turn off; everything else keeps working |
| `rg` is slow in large repos | 500 ms per search; past that the hunch is dropped |

## 9. Left to the builder

- Details of the signal-extraction regexes, and per-language definition regexes
- How to find the end of a definition (indentation or brace balance)
- Item order within a hunch
- Exact wording of the notice and tool description (the examples above only show direction)
- Name and output format of the replay command
- The concrete list of bench code-task prompts

## 10. Designer's calls (to be confirmed)

The user did not decide these during design; they were set while writing this document.

| Item | Value | Section |
|---|---|---|
| Hook latency budget | p50 ≤ 50 ms, p95 ≤ 150 ms | 6.1 |
| Subagent calls | No triggers or notices; counted as "used" | 6.1 |
| First four patterns | `prompt-symbol`, `announce`, `read-neighbors`, `grep-defs` | 6.3 |
| Languages with definition detection | TS/JS, Python, Go (others: uses only) | 6.4 |
| Max definition length, search time limit | 80 lines, 500 ms | 6.4 |
| Hunch size, hunches kept | 6,000 characters, latest 20 per session | 6.5 |
| Notice limits | 1 line per hook response, 3 per user message | 6.6 |
| Waiting for a rating | Final without a rating after 2 more user messages or at session end | 6.7 |
| Statistics scope | $c(r)$ global per model, $u_p$ global | 6.7 |
| Statistics storage | No separate file; recomputed from events | 6.7 |
| Code hunches default | Off | 6.8 |
| Gate to the live build | At least one pattern reaches replay accuracy 0.3 | 7.1 |
