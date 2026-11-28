# End-to-end check (manual)

Date: 2026-11-28. Claude Code via `claude -p --plugin-dir <repo>`, fresh temp project dirs, `HUNCH_HOME=$(mktemp -d)`.

## Steps

1. `npm run build && npx vitest run && npm run typecheck`
2. Hook timing: `time (node dist/hook.js < test/fixtures/websearch-post-tool-use.json)` x5.
3. Enabled project:
   ```bash
   cd "$(mktemp -d)" && node <repo>/dist/cli.js enable --project .
   HUNCH_HOME="$(mktemp -d)" claude -p --plugin-dir <repo> "Search the web for 'model context protocol specification', then use web_fetch to read the top result and summarize it in one sentence."
   HUNCH_HOME=<same dir> node <repo>/dist/cli.js stats --project .
   ```
   Watch the server RSS with `ps -o rss= -p <pid>`.
4. Opt-in check: repeat 3 in a fresh project without `enable`.

## Results

- Build, 180 tests, typecheck: pass.
- Hook timing (fixture project not enabled, so it exits early): 0.02 s real on each of 5 runs, exit 0, no output. 
- Hook timing, enabled project (`enable --project <tmp>`, fixture `cwd` set to it, temp `HUNCH_HOME`, no server listening): 0.02 s real on each of 5 runs, exit 0, no output. This is the full path to a failed channel connect. With a slow server the worst case is bounded by the 300 ms channel timeout (plus the 1 s hook timeout in `hooks.json`).
- Enabled run:
  - Reply: a one-sentence summary of the MCP specification (draft page).
  - Events in `events.jsonl`: `search` (predicted ranks 1,2,3), 3x `prefetch_start`, 3x `prefetch_done` (109-357 ms, status 200), 1x `hit` (rank 1, saved 249 ms). No `join` this time.
  - Stats: all-time searches 1, fetches 1, hit 100%, saved 0.2 s, waste 0.
  - MCP server RSS: 104-117 MB (< 150 MB).
  - Session ID matched, so the channel worked with `CLAUDE_CODE_SESSION_ID`.
- Not enabled: no `mcp__hunch__*` tool was available, no events file was written (no `search` event). The model used the built-in WebFetch, which is expected because the deny rule is only added by `enable`.
- Note: `stats --project .` run from the shell shows "Session: 0" because it has no session ID; the all-time numbers are the useful ones.
