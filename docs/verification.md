# Platform verification (hunch spike)

Date: 2026-11-28. Method: a throwaway plugin (`--plugin-dir`) with a PostToolUse hook (matcher `WebSearch`), a stdio MCP server, and a probe slash command, run with `claude -p` in temp project dirs.

## D1: PostToolUse payload shape for WebSearch

Evidence: the hook received one JSON object on stdin with keys `session_id, transcript_path, cwd, prompt_id, permission_mode, effort, hook_event_name, tool_name, tool_input, tool_response, tool_use_id, duration_ms`.

- `tool_name` is `WebSearch`; `tool_input` is `{query, mode}`.
- `tool_response` is `{query, results[], durationSeconds, searchCount}`.
- `results[]` mixes two kinds of entries: objects `{tool_use_id, content: [{title, url}, ...]}` and plain strings (the model-written summary text).

Decision: PASS. Structured URLs are at `tool_response.results[].content[].url`. The parser must skip string entries in `results`. Titles can be unhelpful (e.g. "> ## Documentation Index"), so do not rely on them. Fixture: `test/fixtures/websearch-post-tool-use.json` (sanitized).

## D2: `CLAUDE_CODE_SESSION_ID` in the MCP server env

Evidence: the spike MCP server logged `session = 26f9bbfd-...`, and the hook payload's `session_id` was the same value.

Decision: PASS. The MCP server reads `CLAUDE_CODE_SESSION_ID`, and it matches the hook's `session_id`. Use it as the primary channel key.

## D3: `CLAUDE_PID` and the MCP parent PID

Evidence: the hook env had `CLAUDE_PID=39343`, and the hook's `ppid` was also 39343. The MCP server's `ppid` was 39343. `CLAUDE_PROJECT_DIR` was set in both hook and MCP env, equal to the project cwd.

Decision: PASS. `CLAUDE_PID` (hook) equals the MCP server's `process.ppid`. Use it as the second (fallback) channel key. Note: only one session was tested, so multi-session isolation is inferred.

## D4: Expansion in command `!` blocks

Evidence: `/spike:probe` printed `root=<absolute plugin dir>` and an empty `proj=`.

Decision: `${CLAUDE_PLUGIN_ROOT}` expands. `$CLAUDE_PROJECT_DIR` does NOT expand (empty) in command `!` blocks. Commands must use `${CLAUDE_PLUGIN_ROOT}` and fall back to `$PWD` (or no project var) instead of `$CLAUDE_PROJECT_DIR`.

## D5: Deny rule for WebFetch

Evidence: with `.claude/settings.local.json` = `{"permissions":{"deny":["WebFetch"]}}`, the prompt "Use the WebFetch tool to fetch https://example.com" was not executed. The model replied that it would use `curl` instead, i.e. the tool was not available to it.

Decision: PASS. A deny rule removes WebFetch from the model's reach. Caveat: this showed "unavailable", not an explicit "denied" message.

## D6: `list_changed` without a restart

Evidence: none. Unverified (needs an interactive session).

Decision: assume a restart is required. The enable/disable messages and README say so.
